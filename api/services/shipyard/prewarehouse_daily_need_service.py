"""B194 prewarehouse daily needs, delivery masters, applications and audit trail.

This is a separate prewarehouse aggregate. It does not read, write or derive any
outbound order, legacy ticket, stock ledger or inventory row.
"""

from __future__ import annotations

from datetime import datetime, timezone
import json
from typing import Any
from uuid import UUID
from zoneinfo import ZoneInfo

from sqlalchemy import bindparam, text

from constants import (
    ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_APPROVED,
    ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_ASSIGNMENTS_UPDATED,
    ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_CREATED,
    ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_REJECTED,
    ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_SITE_STATUS_UPDATED,
    ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_SUBMITTED,
    ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_UPDATED,
    ACTION_SHIPYARD_PREWAREHOUSE_DELIVERY_RESOURCE_CREATED,
    ACTION_SHIPYARD_PREWAREHOUSE_DELIVERY_RESOURCE_UPDATED,
    ACTION_SHIPYARD_PREWAREHOUSE_DELIVERY_WORKER_CREATED,
    ACTION_SHIPYARD_PREWAREHOUSE_DELIVERY_WORKER_UPDATED,
)
from services.audit_service import write_audit_log
from services.shipyard.prewarehouse_outbound_service import (
    derive_prewarehouse_outbound_logistics_status,
)
from services.shipyard.errors import (
    PreWarehouseDailyNeedConflictError,
    PreWarehouseDailyNeedNotFoundError,
    PreWarehouseDailyNeedValidationError,
)


DAILY_NEED_APPLICATION_STATUSES = ("DRAFT", "PENDING", "APPROVED", "REJECTED")
DAILY_NEED_EDITABLE_STATUSES = ("DRAFT", "REJECTED")

_DELIVERY_MASTER_CONFIG = {
    "resource": {
        "table": "shipyard_prewarehouse_delivery_resources",
        "id_column": "resource_id",
        "entity_type": "shipyard_prewarehouse_delivery_resource",
        "created_action": ACTION_SHIPYARD_PREWAREHOUSE_DELIVERY_RESOURCE_CREATED,
        "updated_action": ACTION_SHIPYARD_PREWAREHOUSE_DELIVERY_RESOURCE_UPDATED,
    },
    "worker": {
        "table": "shipyard_prewarehouse_delivery_workers",
        "id_column": "worker_id",
        "entity_type": "shipyard_prewarehouse_delivery_worker",
        "created_action": ACTION_SHIPYARD_PREWAREHOUSE_DELIVERY_WORKER_CREATED,
        "updated_action": ACTION_SHIPYARD_PREWAREHOUSE_DELIVERY_WORKER_UPDATED,
    },
}

_DAILY_CONTENT_MAX_LENGTHS = {
    "ship_no": 255,
    "section_no": 255,
    "pallet_no": 255,
    "pallet_name": 255,
    "work_order_status": 100,
    "applicant_name": 100,
    "department": 255,
    "delivery_address": 500,
    "contact_name": 100,
    "contact_phone": 100,
    "demand_window_text": 255,
    "arrival_status": 100,
    "confirmation_status": 100,
    "confirmed_by": 100,
}
_DAILY_CONTENT_FIELDS = tuple(_DAILY_CONTENT_MAX_LENGTHS) + ("completed_at",)
_DAILY_REQUIRED_FIELDS = frozenset({"ship_no", "pallet_no"})
_DAILY_SITE_FIELDS = (
    "work_order_status",
    "arrival_status",
    "confirmation_status",
    "confirmed_by",
    "completed_at",
)
_DAILY_SEARCH_FIELDS = tuple(_DAILY_CONTENT_MAX_LENGTHS) + (
    "submitted_by",
    "decided_by",
    "decision_note",
    "rejection_reason",
    "created_by",
    "updated_by",
)
_DAILY_NEED_ENTITY_TYPE = "shipyard_prewarehouse_daily_need"
_SHANGHAI = ZoneInfo("Asia/Shanghai")

# B197 read-only link fields. The link table is keyed by need_id, so the LEFT
# JOINs keep every daily-need row and never duplicate or change its fields.
_OUTBOUND_READ_JOIN = """
    LEFT JOIN shipyard_prewarehouse_daily_need_outbound_links AS l
           ON l.need_id = n.need_id
          AND l.warehouse_id = n.warehouse_id
    LEFT JOIN shipyard_prewarehouse_outbound_orders AS o
           ON o.order_id = l.order_id
          AND o.warehouse_id = n.warehouse_id
    LEFT JOIN LATERAL (
        SELECT bool_or(lc.stage = 'SHIPPED') AS has_shipped,
               bool_or(lc.stage = 'HANDED_OVER') AS has_handed_over,
               bool_or(lc.stage = 'SIGNED') AS has_signed,
               max(lc.confirmed_at) FILTER (WHERE lc.stage = 'SIGNED') AS signed_at
          FROM shipyard_prewarehouse_outbound_logistics_confirmations AS lc
         WHERE lc.order_id = l.order_id
           AND lc.warehouse_id = l.warehouse_id
           AND lc.voided_at IS NULL
    ) AS lg ON l.order_id IS NOT NULL
    LEFT JOIN LATERAL (
        SELECT EXISTS (
            SELECT 1
              FROM shipyard_prewarehouse_outbound_loading_confirmations AS ld
             WHERE ld.order_id = l.order_id
               AND ld.warehouse_id = l.warehouse_id
               AND ld.voided_at IS NULL
        ) AS has_loading
    ) AS ld ON l.order_id IS NOT NULL
"""
_OUTBOUND_READ_COLUMNS = """
    l.order_id AS outbound_order_id,
    o.status AS outbound_order_status,
    lg.has_shipped AS outbound_has_shipped,
    lg.has_handed_over AS outbound_has_handed_over,
    lg.has_signed AS outbound_has_signed,
    lg.signed_at AS outbound_signed_at_raw,
    ld.has_loading AS outbound_has_loading
"""


def _invalid(field: str, message: str) -> PreWarehouseDailyNeedValidationError:
    return PreWarehouseDailyNeedValidationError(message, {"field": field})


def _conflict(
    reason: str, message: str, **details: Any
) -> PreWarehouseDailyNeedConflictError:
    return PreWarehouseDailyNeedConflictError(message, {"reason": reason, **details})


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.isoformat()
    return str(value)


def _shanghai_iso(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, str):
        try:
            value = datetime.fromisoformat(value)
        except ValueError:
            return value
    if not isinstance(value, datetime):
        return str(value)
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(_SHANGHAI).isoformat()


def _outbound_read_payload(row: Any) -> dict[str, Any]:
    """Derived, read-only link fields for a daily-need list/detail row."""

    order_id = row["outbound_order_id"]
    if order_id is None:
        return {
            "outbound_order_id": None,
            "outbound_order_status": None,
            "outbound_logistics_status": None,
            "outbound_signed_at": None,
        }
    stages: set[str] = set()
    if bool(row["outbound_has_shipped"]):
        stages.add("SHIPPED")
    if bool(row["outbound_has_handed_over"]):
        stages.add("HANDED_OVER")
    if bool(row["outbound_has_signed"]):
        stages.add("SIGNED")
    logistics_status = derive_prewarehouse_outbound_logistics_status(
        has_live_loading=bool(row["outbound_has_loading"]),
        live_stages=stages,
    )
    signed_at = (
        _shanghai_iso(row["outbound_signed_at_raw"])
        if bool(row["outbound_has_signed"])
        else None
    )
    return {
        "outbound_order_id": str(order_id),
        "outbound_order_status": row["outbound_order_status"],
        "outbound_logistics_status": logistics_status,
        "outbound_signed_at": signed_at,
    }


def _required_text(value: Any, *, field: str, max_length: int) -> str:
    if not isinstance(value, str):
        raise _invalid(field, f"{field} 必须是字符串")
    cleaned = value.strip()
    if not cleaned:
        raise _invalid(field, f"{field} 不能为空或纯空白")
    if len(cleaned) > max_length:
        raise _invalid(field, f"{field} 最多 {max_length} 个字符")
    if "\x00" in cleaned:
        raise _invalid(field, f"{field} 不能包含 NUL 字符")
    return cleaned


def _optional_text(value: Any, *, field: str, max_length: int) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise _invalid(field, f"{field} 必须是字符串或 null")
    cleaned = value.strip()
    if not cleaned:
        return None
    if len(cleaned) > max_length:
        raise _invalid(field, f"{field} 最多 {max_length} 个字符")
    if "\x00" in cleaned:
        raise _invalid(field, f"{field} 不能包含 NUL 字符")
    return cleaned


def _parse_timestamp(value: Any, *, field: str) -> datetime | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise _invalid(field, f"{field} 必须是带时区的 ISO-8601 时间或 null")
    raw = value.strip()
    if not raw or len(raw) > 64:
        raise _invalid(field, f"{field} 必须是带时区的 ISO-8601 时间或 null")
    normalized = raw[:-1] + "+00:00" if raw.endswith(("Z", "z")) else raw
    try:
        parsed = datetime.fromisoformat(normalized)
    except ValueError as exc:
        raise _invalid(field, f"{field} 必须是带时区的 ISO-8601 时间或 null") from exc
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        raise _invalid(field, f"{field} 必须包含时区偏移（例如 +08:00 或 Z）")
    return parsed.astimezone(timezone.utc)


def _reject_unknown_fields(
    payload: dict[str, Any],
    allowed: set[str] | frozenset[str],
    *,
    prefix: str = "",
) -> None:
    unknown = sorted(set(payload) - set(allowed))
    if unknown:
        name = f"{prefix}{unknown[0]}"
        raise _invalid(name, f"不接受的字段：{name}")


def _positive_warehouse_id(value: Any) -> int:
    if (
        isinstance(value, bool)
        or not isinstance(value, int)
        or value <= 0
        or value > 2147483647
    ):
        raise _invalid("warehouse_id", "warehouse_id 必须是正整数")
    return value


def _normalize_master_payload(
    payload: Any, *, creating: bool
) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise _invalid("body", "请求体必须是 JSON 对象")
    allowed = {"name", "remark", "is_active"}
    if creating:
        allowed.add("warehouse_id")
    _reject_unknown_fields(payload, allowed)
    normalized: dict[str, Any] = {}
    if creating:
        normalized["warehouse_id"] = _positive_warehouse_id(payload.get("warehouse_id"))
    if "name" in payload or creating:
        normalized["name"] = _required_text(
            payload.get("name"), field="name", max_length=100
        )
    if "remark" in payload or creating:
        normalized["remark"] = _optional_text(
            payload.get("remark"), field="remark", max_length=500
        )
    if "is_active" in payload:
        if not isinstance(payload["is_active"], bool):
            raise _invalid("is_active", "is_active 必须是布尔值")
        normalized["is_active"] = payload["is_active"]
    elif creating:
        normalized["is_active"] = True
    if not creating and not normalized:
        raise _invalid("body", "至少提供一个可修改字段：name、remark、is_active")
    return normalized


def _normalize_daily_content_payload(
    payload: Any, *, creating: bool
) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise _invalid("body", "请求体必须是 JSON 对象")
    allowed = set(_DAILY_CONTENT_FIELDS)
    if creating:
        allowed.add("warehouse_id")
    _reject_unknown_fields(payload, allowed)
    normalized: dict[str, Any] = {}
    if creating:
        normalized["warehouse_id"] = _positive_warehouse_id(payload.get("warehouse_id"))
    for field in _DAILY_CONTENT_FIELDS:
        if not creating and field not in payload:
            continue
        value = payload.get(field)
        if field in _DAILY_REQUIRED_FIELDS:
            normalized[field] = _required_text(
                value, field=field, max_length=_DAILY_CONTENT_MAX_LENGTHS[field]
            )
        elif field == "completed_at":
            normalized[field] = _parse_timestamp(value, field=field)
        else:
            normalized[field] = _optional_text(
                value, field=field, max_length=_DAILY_CONTENT_MAX_LENGTHS[field]
            )
    if not creating and not normalized:
        raise _invalid("body", "至少提供一个可修改的内容字段")
    return normalized


def _normalize_site_status_payload(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise _invalid("body", "请求体必须是 JSON 对象")
    _reject_unknown_fields(payload, _DAILY_SITE_FIELDS)
    if not payload:
        raise _invalid("body", "至少提供一个现场状态字段")
    normalized: dict[str, Any] = {}
    for field in _DAILY_SITE_FIELDS:
        if field not in payload:
            continue
        value = payload[field]
        if field == "completed_at":
            normalized[field] = _parse_timestamp(value, field=field)
        else:
            normalized[field] = _optional_text(
                value, field=field, max_length=_DAILY_CONTENT_MAX_LENGTHS[field]
            )
    return normalized


def _canonical_uuid(value: Any, *, field: str) -> str:
    if not isinstance(value, str):
        raise _invalid(field, f"{field} 必须是 UUID 字符串")
    try:
        return str(UUID(value))
    except (ValueError, AttributeError, TypeError) as exc:
        raise _invalid(field, f"{field} 必须是 UUID 字符串") from exc


def _normalize_assignments_payload(payload: Any) -> list[dict[str, str]]:
    if not isinstance(payload, dict):
        raise _invalid("body", "请求体必须是 JSON 对象")
    _reject_unknown_fields(payload, {"assignments"})
    raw_items = payload.get("assignments")
    if not isinstance(raw_items, list) or not raw_items:
        raise _invalid("assignments", "assignments 必须是至少一组的数组")
    normalized: list[dict[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for index, raw in enumerate(raw_items):
        prefix = f"assignments[{index}]."
        if not isinstance(raw, dict):
            raise _invalid(f"assignments[{index}]", "分配项必须是 JSON 对象")
        _reject_unknown_fields(raw, {"resource_id", "worker_id"}, prefix=prefix)
        resource_id = _canonical_uuid(
            raw.get("resource_id"), field=f"{prefix}resource_id"
        )
        worker_id = _canonical_uuid(raw.get("worker_id"), field=f"{prefix}worker_id")
        pair = (resource_id, worker_id)
        if pair in seen:
            raise _invalid(
                f"assignments[{index}]", "assignments 不允许重复的 resource_id/worker_id 组合"
            )
        seen.add(pair)
        normalized.append({"resource_id": resource_id, "worker_id": worker_id})
    return normalized


def _normalize_empty_payload(payload: Any) -> None:
    if payload is None:
        return
    if not isinstance(payload, dict):
        raise _invalid("body", "请求体必须是 JSON 对象")
    _reject_unknown_fields(payload, set())


def _normalize_approve_payload(payload: Any) -> str | None:
    if payload is None:
        return None
    if not isinstance(payload, dict):
        raise _invalid("body", "请求体必须是 JSON 对象")
    _reject_unknown_fields(payload, {"note"})
    return _optional_text(payload.get("note"), field="note", max_length=500)


def _normalize_reject_payload(payload: Any) -> str:
    if not isinstance(payload, dict):
        raise _invalid("body", "请求体必须是 JSON 对象")
    _reject_unknown_fields(payload, {"reason"})
    return _required_text(payload.get("reason"), field="reason", max_length=500)


def _change_value(value: Any) -> Any:
    if isinstance(value, datetime):
        return _iso(value)
    if isinstance(value, UUID):
        return str(value)
    return value


def _diff_changes(
    row: Any, normalized: dict[str, Any], fields: tuple[str, ...]
) -> dict[str, dict[str, Any]]:
    changes: dict[str, dict[str, Any]] = {}
    for field in fields:
        if field in normalized:
            changes[field] = {
                "from": _change_value(row[field]),
                "to": _change_value(normalized[field]),
            }
    return changes


def _master_payload(kind: str, row: Any) -> dict[str, Any]:
    cfg = _DELIVERY_MASTER_CONFIG[kind]
    return {
        "id": str(row[cfg["id_column"]]),
        "name": row["name"],
        "remark": row["remark"],
        "is_active": row["is_active"],
        "warehouse_id": row["warehouse_id"],
        "created_at": _iso(row["created_at"]),
        "updated_at": _iso(row["updated_at"]),
    }


def list_delivery_masters(
    db,
    *,
    kind: str,
    warehouse_id: int,
    include_inactive: bool = False,
) -> dict[str, Any]:
    cfg = _DELIVERY_MASTER_CONFIG[kind]
    sql = f"SELECT * FROM {cfg['table']} WHERE warehouse_id = :warehouse_id"
    if not include_inactive:
        sql += " AND is_active IS TRUE"
    sql += f" ORDER BY created_at ASC, {cfg['id_column']} ASC"
    rows = db.execute(text(sql), {"warehouse_id": warehouse_id}).mappings().all()  # noqa: S608
    items = [_master_payload(kind, row) for row in rows]
    return {"items": items, "total": len(items)}


def get_delivery_master_warehouse_id(
    db, *, kind: str, master_id: str
) -> int | None:
    cfg = _DELIVERY_MASTER_CONFIG[kind]
    row = db.execute(
        text(
            f"SELECT warehouse_id FROM {cfg['table']} "  # noqa: S608
            f"WHERE {cfg['id_column']} = :master_id"
        ),
        {"master_id": master_id},
    ).fetchone()
    return int(row[0]) if row is not None else None


def create_delivery_master(
    db, *, kind: str, payload: Any, actor: str
) -> dict[str, Any]:
    cfg = _DELIVERY_MASTER_CONFIG[kind]
    normalized = _normalize_master_payload(payload, creating=True)
    warehouse_id = normalized["warehouse_id"]
    try:
        warehouse = db.execute(
            text("SELECT 1 FROM warehouses WHERE warehouse_id = :warehouse_id"),
            {"warehouse_id": warehouse_id},
        ).fetchone()
        if warehouse is None:
            raise PreWarehouseDailyNeedNotFoundError("仓库不存在")
        row = db.execute(
            text(
                f"INSERT INTO {cfg['table']} "  # noqa: S608
                "(warehouse_id, name, remark, is_active) "
                "VALUES (:warehouse_id, :name, :remark, :is_active) RETURNING *"
            ),
            {
                "warehouse_id": warehouse_id,
                "name": normalized["name"],
                "remark": normalized["remark"],
                "is_active": normalized["is_active"],
            },
        ).mappings().one()
        result = _master_payload(kind, row)
        write_audit_log(
            db,
            action_type=cfg["created_action"],
            entity_type=cfg["entity_type"],
            entity_id=0,
            user_id=actor,
            warehouse_id=warehouse_id,
            details={"id": result["id"], "warehouse_id": warehouse_id},
        )
        db.commit()
        return result
    except Exception:
        db.rollback()
        raise


def update_delivery_master(
    db, *, kind: str, master_id: str, payload: Any, actor: str
) -> dict[str, Any]:
    cfg = _DELIVERY_MASTER_CONFIG[kind]
    normalized = _normalize_master_payload(payload, creating=False)
    try:
        row = db.execute(
            text(
                f"SELECT * FROM {cfg['table']} "  # noqa: S608
                f"WHERE {cfg['id_column']} = :master_id FOR UPDATE"
            ),
            {"master_id": master_id},
        ).mappings().one_or_none()
        if row is None:
            raise PreWarehouseDailyNeedNotFoundError("基础资料不存在")
        updated = db.execute(
            text(
                f"UPDATE {cfg['table']} "  # noqa: S608
                "SET name = :name, remark = :remark, is_active = :is_active, "
                "updated_at = clock_timestamp() "
                f"WHERE {cfg['id_column']} = :master_id RETURNING *"
            ),
            {
                "master_id": master_id,
                "name": normalized.get("name", row["name"]),
                "remark": normalized["remark"]
                if "remark" in normalized
                else row["remark"],
                "is_active": normalized.get("is_active", row["is_active"]),
            },
        ).mappings().one()
        result = _master_payload(kind, updated)
        write_audit_log(
            db,
            action_type=cfg["updated_action"],
            entity_type=cfg["entity_type"],
            entity_id=0,
            user_id=actor,
            warehouse_id=row["warehouse_id"],
            details={
                "id": result["id"],
                "warehouse_id": row["warehouse_id"],
                "is_active": result["is_active"],
            },
        )
        db.commit()
        return result
    except Exception:
        db.rollback()
        raise


def list_delivery_resources(
    db, *, warehouse_id: int, include_inactive: bool = False
) -> dict[str, Any]:
    return list_delivery_masters(
        db,
        kind="resource",
        warehouse_id=warehouse_id,
        include_inactive=include_inactive,
    )


def create_delivery_resource(db, *, payload: Any, actor: str) -> dict[str, Any]:
    return create_delivery_master(db, kind="resource", payload=payload, actor=actor)


def update_delivery_resource(
    db, *, resource_id: str, payload: Any, actor: str
) -> dict[str, Any]:
    return update_delivery_master(
        db, kind="resource", master_id=resource_id, payload=payload, actor=actor
    )


def list_delivery_workers(
    db, *, warehouse_id: int, include_inactive: bool = False
) -> dict[str, Any]:
    return list_delivery_masters(
        db,
        kind="worker",
        warehouse_id=warehouse_id,
        include_inactive=include_inactive,
    )


def create_delivery_worker(db, *, payload: Any, actor: str) -> dict[str, Any]:
    return create_delivery_master(db, kind="worker", payload=payload, actor=actor)


def update_delivery_worker(
    db, *, worker_id: str, payload: Any, actor: str
) -> dict[str, Any]:
    return update_delivery_master(
        db, kind="worker", master_id=worker_id, payload=payload, actor=actor
    )


def _daily_base_payload(row: Any) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "id": str(row["need_id"]),
        "warehouse_id": row["warehouse_id"],
        "version": row["version"],
        "application_status": row["application_status"],
        "attempt_no": row["attempt_no"],
    }
    for field in _DAILY_CONTENT_FIELDS:
        payload[field] = _change_value(row[field])
    for field in (
        "submitted_by",
        "submitted_at",
        "decided_by",
        "decided_at",
        "decision_note",
        "rejection_reason",
        "created_by",
        "updated_by",
        "created_at",
        "updated_at",
    ):
        payload[field] = _change_value(row[field])
    return payload


def _draft_assignments(db, *, need_id: str) -> list[dict[str, Any]]:
    rows = db.execute(
        text(
            """
            SELECT a.resource_id, a.worker_id, r.name AS resource_name,
                   w.name AS worker_name
              FROM shipyard_prewarehouse_daily_need_assignments a
              JOIN shipyard_prewarehouse_delivery_resources r
                ON r.resource_id = a.resource_id
              JOIN shipyard_prewarehouse_delivery_workers w
                ON w.worker_id = a.worker_id
             WHERE a.need_id = :need_id
             ORDER BY a.line_no ASC
            """
        ),
        {"need_id": need_id},
    ).mappings().all()
    return [
        {
            "resource_id": str(row["resource_id"]),
            "worker_id": str(row["worker_id"]),
            "resource_name": row["resource_name"],
            "worker_name": row["worker_name"],
        }
        for row in rows
    ]


def _snapshot_assignments(db, *, application_id: Any) -> list[dict[str, Any]]:
    rows = db.execute(
        text(
            """
            SELECT resource_id, worker_id, resource_name, worker_name
              FROM shipyard_prewarehouse_daily_need_application_assignments
             WHERE application_id = :application_id
             ORDER BY line_no ASC
            """
        ),
        {"application_id": application_id},
    ).mappings().all()
    return [
        {
            "resource_id": str(row["resource_id"]),
            "worker_id": str(row["worker_id"]),
            "resource_name": row["resource_name"],
            "worker_name": row["worker_name"],
        }
        for row in rows
    ]


def _application_payload(db, *, application: Any) -> dict[str, Any]:
    return {
        "id": str(application["application_id"]),
        "attempt_no": application["attempt_no"],
        "status": application["status"],
        "submitted_by": application["submitted_by"],
        "submitted_at": _iso(application["submitted_at"]),
        "decided_by": application["decided_by"],
        "decided_at": _iso(application["decided_at"]),
        "decision_note": application["decision_note"],
        "rejection_reason": application["rejection_reason"],
        "assignments": _snapshot_assignments(
            db, application_id=application["application_id"]
        ),
    }


def _all_applications(db, *, need_id: str) -> list[dict[str, Any]]:
    rows = db.execute(
        text(
            """
            SELECT * FROM shipyard_prewarehouse_daily_need_applications
             WHERE need_id = :need_id
             ORDER BY attempt_no ASC
            """
        ),
        {"need_id": need_id},
    ).mappings().all()
    return [_application_payload(db, application=row) for row in rows]


def get_daily_need_warehouse_id(db, *, need_id: str) -> int | None:
    row = db.execute(
        text(
            "SELECT warehouse_id FROM shipyard_prewarehouse_daily_needs "
            "WHERE need_id = :need_id"
        ),
        {"need_id": need_id},
    ).fetchone()
    return int(row[0]) if row is not None else None


def get_daily_need(db, *, need_id: str) -> dict[str, Any] | None:
    row = db.execute(
        text(
            "SELECT n.*, "
            + _OUTBOUND_READ_COLUMNS
            + " FROM shipyard_prewarehouse_daily_needs AS n "
            + _OUTBOUND_READ_JOIN
            + " WHERE n.need_id = :need_id"
        ),
        {"need_id": need_id},
    ).mappings().one_or_none()
    if row is None:
        return None
    if row["application_status"] in ("PENDING", "APPROVED"):
        application = db.execute(
            text(
                """
                SELECT * FROM shipyard_prewarehouse_daily_need_applications
                 WHERE need_id = :need_id AND attempt_no = :attempt_no
                """
            ),
            {"need_id": need_id, "attempt_no": row["attempt_no"]},
        ).mappings().one_or_none()
        assignments = (
            _snapshot_assignments(db, application_id=application["application_id"])
            if application is not None
            else []
        )
    else:
        assignments = _draft_assignments(db, need_id=need_id)
    payload = _daily_base_payload(row)
    payload.update(_outbound_read_payload(row))
    payload["assignments"] = assignments
    payload["applications"] = _all_applications(db, need_id=need_id)
    return payload


def list_daily_needs(
    db,
    *,
    warehouse_id: int,
    application_status: str | None = None,
    ship_no: str | None = None,
    pallet_no: str | None = None,
    q: str | None = None,
    limit: int = 50,
    offset: int = 0,
) -> dict[str, Any]:
    conditions = ["n.warehouse_id = :warehouse_id"]
    params: dict[str, Any] = {"warehouse_id": warehouse_id}
    if application_status is not None:
        conditions.append("n.application_status = :application_status")
        params["application_status"] = application_status
    if ship_no is not None:
        conditions.append("n.ship_no = :ship_no")
        params["ship_no"] = ship_no
    if pallet_no is not None:
        conditions.append("n.pallet_no = :pallet_no")
        params["pallet_no"] = pallet_no
    if q is not None:
        searchable = "concat_ws(chr(10), " + ", ".join(
            f"n.{field}" for field in _DAILY_SEARCH_FIELDS
        ) + ")"
        conditions.append("strpos(lower(" + searchable + "), lower(:q)) > 0")
        params["q"] = q
    where_sql = " AND ".join(conditions)
    total = db.execute(
        text(
            f"SELECT COUNT(*) FROM shipyard_prewarehouse_daily_needs AS n WHERE {where_sql}"  # noqa: S608
        ),
        params,
    ).scalar_one()
    rows = db.execute(
        text(
            "SELECT n.*, "
            + _OUTBOUND_READ_COLUMNS
            + " FROM shipyard_prewarehouse_daily_needs AS n "
            + _OUTBOUND_READ_JOIN
            + f" WHERE {where_sql} "  # noqa: S608
            + "ORDER BY n.created_at DESC, n.need_id DESC "
            + "LIMIT :limit OFFSET :offset"
        ),
        {**params, "limit": limit, "offset": offset},
    ).mappings().all()
    items: list[dict[str, Any]] = []
    for row in rows:
        payload = _daily_base_payload(row)
        payload.update(_outbound_read_payload(row))
        items.append(payload)
    return {
        "items": items,
        "total": int(total),
    }


def summarize_daily_needs(db, *, warehouse_id: int) -> dict[str, Any]:
    """Return fixed-shape counts for one warehouse from a single aggregate query.

    The live loading/logistics facts and joins are the B197 read-model joins.
    The COMPLETED branch mirrors ``derive_prewarehouse_outbound_logistics_status``:
    live SIGNED > HANDED_OVER > SHIPPED > loading > NOT_LOADED.
    """

    row = db.execute(
        text(
            """
            WITH need_progress AS (
                SELECT
                    n.application_status,
                    CASE
                        WHEN l.order_id IS NULL THEN 'UNLINKED'
                        WHEN o.status = 'PENDING' THEN 'PENDING'
                        WHEN o.status = 'PARTIAL' THEN 'PARTIAL'
                        WHEN o.status = 'COMPLETED' THEN
                            CASE
                                WHEN COALESCE(lg.has_signed, FALSE)
                                    THEN 'COMPLETED_SIGNED'
                                WHEN COALESCE(lg.has_handed_over, FALSE)
                                    THEN 'COMPLETED_HANDED_OVER'
                                WHEN COALESCE(lg.has_shipped, FALSE)
                                    THEN 'COMPLETED_SHIPPED'
                                WHEN COALESCE(ld.has_loading, FALSE)
                                    THEN 'COMPLETED_LOADED'
                                ELSE 'COMPLETED_NOT_LOADED'
                            END
                    END AS progress_bucket
                  FROM shipyard_prewarehouse_daily_needs AS n
            """
            + _OUTBOUND_READ_JOIN
            + """
                 WHERE n.warehouse_id = :warehouse_id
            )
            SELECT
                COUNT(*) AS total,
                COUNT(*) FILTER (WHERE application_status = 'DRAFT')
                    AS draft_count,
                COUNT(*) FILTER (WHERE application_status = 'PENDING')
                    AS pending_count,
                COUNT(*) FILTER (WHERE application_status = 'APPROVED')
                    AS approved_count,
                COUNT(*) FILTER (WHERE application_status = 'REJECTED')
                    AS rejected_count,
                COUNT(*) FILTER (
                    WHERE application_status = 'APPROVED'
                      AND progress_bucket = 'UNLINKED'
                ) AS unlinked_count,
                COUNT(*) FILTER (
                    WHERE application_status = 'APPROVED'
                      AND progress_bucket = 'PENDING'
                ) AS link_pending_count,
                COUNT(*) FILTER (
                    WHERE application_status = 'APPROVED'
                      AND progress_bucket = 'PARTIAL'
                ) AS link_partial_count,
                COUNT(*) FILTER (
                    WHERE application_status = 'APPROVED'
                      AND progress_bucket = 'COMPLETED_NOT_LOADED'
                ) AS not_loaded_count,
                COUNT(*) FILTER (
                    WHERE application_status = 'APPROVED'
                      AND progress_bucket = 'COMPLETED_LOADED'
                ) AS loaded_count,
                COUNT(*) FILTER (
                    WHERE application_status = 'APPROVED'
                      AND progress_bucket = 'COMPLETED_SHIPPED'
                ) AS shipped_count,
                COUNT(*) FILTER (
                    WHERE application_status = 'APPROVED'
                      AND progress_bucket = 'COMPLETED_HANDED_OVER'
                ) AS handed_over_count,
                COUNT(*) FILTER (
                    WHERE application_status = 'APPROVED'
                      AND progress_bucket = 'COMPLETED_SIGNED'
                ) AS signed_count
              FROM need_progress
            """
        ),
        {"warehouse_id": warehouse_id},
    ).mappings().one()
    return {
        "warehouse_id": int(warehouse_id),
        "total": int(row["total"]),
        "application_status": {
            "DRAFT": int(row["draft_count"]),
            "PENDING": int(row["pending_count"]),
            "APPROVED": int(row["approved_count"]),
            "REJECTED": int(row["rejected_count"]),
        },
        "approved_outbound_progress": {
            "UNLINKED": int(row["unlinked_count"]),
            "PENDING": int(row["link_pending_count"]),
            "PARTIAL": int(row["link_partial_count"]),
            "COMPLETED_NOT_LOADED": int(row["not_loaded_count"]),
            "COMPLETED_LOADED": int(row["loaded_count"]),
            "COMPLETED_SHIPPED": int(row["shipped_count"]),
            "COMPLETED_HANDED_OVER": int(row["handed_over_count"]),
            "COMPLETED_SIGNED": int(row["signed_count"]),
        },
    }


def _load_need_for_update(db, *, need_id: str):
    return db.execute(
        text(
            "SELECT * FROM shipyard_prewarehouse_daily_needs "
            "WHERE need_id = :need_id FOR UPDATE"
        ),
        {"need_id": need_id},
    ).mappings().one_or_none()


def _append_history(
    db,
    *,
    need_id: str,
    event_type: str,
    actor_id: int,
    actor_name: str,
    from_status: str | None,
    to_status: str | None,
    changes: dict[str, Any],
) -> None:
    db.execute(
        text(
            """
            INSERT INTO shipyard_prewarehouse_daily_need_history
                (need_id, type, actor_id, actor_name, from_status, to_status, changes)
            VALUES
                (:need_id, :event_type, :actor_id, :actor_name,
                 :from_status, :to_status, CAST(:changes AS jsonb))
            """
        ),
        {
            "need_id": need_id,
            "event_type": event_type,
            "actor_id": actor_id,
            "actor_name": actor_name,
            "from_status": from_status,
            "to_status": to_status,
            "changes": json.dumps(changes, ensure_ascii=False, default=str),
        },
    )


def _audit_need(
    db,
    *,
    action: str,
    need_id: str,
    warehouse_id: int,
    actor: str,
    details: dict[str, Any] | None = None,
) -> None:
    write_audit_log(
        db,
        action_type=action,
        entity_type=_DAILY_NEED_ENTITY_TYPE,
        entity_id=0,
        user_id=actor,
        warehouse_id=warehouse_id,
        details={"id": need_id, "warehouse_id": warehouse_id, **(details or {})},
    )


def _touch_need(
    db, *, need_id: str, actor: str, fields: dict[str, Any] | None = None
):
    values = dict(fields or {})
    # Keys come only from module-owned whitelists, never directly from request JSON.
    setters = [f"{column} = :{column}" for column in values]
    setters.extend(
        [
            "version = version + 1",
            "updated_by = :_actor",
            "updated_at = clock_timestamp()",
        ]
    )
    return db.execute(
        text(
            "UPDATE shipyard_prewarehouse_daily_needs SET "
            + ", ".join(setters)
            + " WHERE need_id = :_need_id RETURNING *"
        ),
        {**values, "_actor": actor, "_need_id": need_id},
    ).mappings().one()


def create_daily_need(
    db, *, payload: Any, actor_id: int, actor_name: str
) -> dict[str, Any]:
    normalized = _normalize_daily_content_payload(payload, creating=True)
    warehouse_id = normalized.pop("warehouse_id")
    try:
        warehouse = db.execute(
            text("SELECT 1 FROM warehouses WHERE warehouse_id = :warehouse_id"),
            {"warehouse_id": warehouse_id},
        ).fetchone()
        if warehouse is None:
            raise PreWarehouseDailyNeedNotFoundError("仓库不存在")
        columns = ("warehouse_id",) + _DAILY_CONTENT_FIELDS
        column_sql = ", ".join(columns)
        value_sql = ", ".join(f":{column}" for column in columns)
        row = db.execute(
            text(
                f"INSERT INTO shipyard_prewarehouse_daily_needs ({column_sql}, "  # noqa: S608
                "created_by, updated_by) VALUES ("
                f"{value_sql}, :actor, :actor) RETURNING *"
            ),
            {"warehouse_id": warehouse_id, **normalized, "actor": actor_name},
        ).mappings().one()
        need_id = str(row["need_id"])
        changes = {
            field: {"from": None, "to": _change_value(normalized[field])}
            for field in _DAILY_CONTENT_FIELDS
        }
        _append_history(
            db,
            need_id=need_id,
            event_type="CREATED",
            actor_id=actor_id,
            actor_name=actor_name,
            from_status=None,
            to_status="DRAFT",
            changes=changes,
        )
        _audit_need(
            db,
            action=ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_CREATED,
            need_id=need_id,
            warehouse_id=warehouse_id,
            actor=actor_name,
            details={"status": "DRAFT"},
        )
        detail = get_daily_need(db, need_id=need_id)
        if detail is None:
            raise RuntimeError("日需创建后无法读取详情")
        db.commit()
        return detail
    except Exception:
        db.rollback()
        raise


def update_daily_need(
    db, *, need_id: str, payload: Any, actor_id: int, actor_name: str
) -> dict[str, Any]:
    try:
        row = _load_need_for_update(db, need_id=need_id)
        if row is None:
            raise PreWarehouseDailyNeedNotFoundError("日需不存在")
        if row["application_status"] not in DAILY_NEED_EDITABLE_STATUSES:
            raise _conflict(
                "APPLICATION_LOCKED", "待审批或已批准时内容与资源选择已锁定"
            )
        normalized = _normalize_daily_content_payload(payload, creating=False)
        changes = _diff_changes(row, normalized, _DAILY_CONTENT_FIELDS)
        updated = _touch_need(db, need_id=need_id, actor=actor_name, fields=normalized)
        _append_history(
            db,
            need_id=need_id,
            event_type="UPDATED",
            actor_id=actor_id,
            actor_name=actor_name,
            from_status=updated["application_status"],
            to_status=updated["application_status"],
            changes=changes,
        )
        _audit_need(
            db,
            action=ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_UPDATED,
            need_id=need_id,
            warehouse_id=row["warehouse_id"],
            actor=actor_name,
        )
        detail = get_daily_need(db, need_id=need_id)
        if detail is None:
            raise RuntimeError("日需更新后无法读取详情")
        db.commit()
        return detail
    except Exception:
        db.rollback()
        raise


def update_daily_need_site_status(
    db, *, need_id: str, payload: Any, actor_id: int, actor_name: str
) -> dict[str, Any]:
    normalized = _normalize_site_status_payload(payload)
    try:
        row = _load_need_for_update(db, need_id=need_id)
        if row is None:
            raise PreWarehouseDailyNeedNotFoundError("日需不存在")
        changes = _diff_changes(row, normalized, _DAILY_SITE_FIELDS)
        updated = _touch_need(db, need_id=need_id, actor=actor_name, fields=normalized)
        _append_history(
            db,
            need_id=need_id,
            event_type="SITE_STATUS_UPDATED",
            actor_id=actor_id,
            actor_name=actor_name,
            from_status=updated["application_status"],
            to_status=updated["application_status"],
            changes=changes,
        )
        _audit_need(
            db,
            action=ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_SITE_STATUS_UPDATED,
            need_id=need_id,
            warehouse_id=row["warehouse_id"],
            actor=actor_name,
        )
        detail = get_daily_need(db, need_id=need_id)
        if detail is None:
            raise RuntimeError("现场状态更新后无法读取详情")
        db.commit()
        return detail
    except Exception:
        db.rollback()
        raise


def _fetch_masters_by_ids(db, *, kind: str, ids: list[str]) -> dict[str, Any]:
    cfg = _DELIVERY_MASTER_CONFIG[kind]
    statement = text(
        f"SELECT * FROM {cfg['table']} "  # noqa: S608
        f"WHERE {cfg['id_column']} IN :ids"
    ).bindparams(bindparam("ids", expanding=True))
    rows = db.execute(statement, {"ids": ids}).mappings().all()
    return {str(row[cfg["id_column"]]): row for row in rows}


def _validate_active_assignments(
    db, *, pairs: list[dict[str, str]], warehouse_id: int
) -> list[dict[str, Any]]:
    resources = _fetch_masters_by_ids(
        db, kind="resource", ids=[pair["resource_id"] for pair in pairs]
    )
    workers = _fetch_masters_by_ids(
        db, kind="worker", ids=[pair["worker_id"] for pair in pairs]
    )
    validated: list[dict[str, Any]] = []
    for index, pair in enumerate(pairs):
        resource = resources.get(pair["resource_id"])
        if resource is None:
            raise _invalid(f"assignments[{index}].resource_id", "配送资源不存在")
        if int(resource["warehouse_id"]) != warehouse_id:
            raise _invalid(f"assignments[{index}].resource_id", "配送资源不属于当前仓库")
        if not resource["is_active"]:
            raise _invalid(f"assignments[{index}].resource_id", "配送资源已停用")
        worker = workers.get(pair["worker_id"])
        if worker is None:
            raise _invalid(f"assignments[{index}].worker_id", "配送员不存在")
        if int(worker["warehouse_id"]) != warehouse_id:
            raise _invalid(f"assignments[{index}].worker_id", "配送员不属于当前仓库")
        if not worker["is_active"]:
            raise _invalid(f"assignments[{index}].worker_id", "配送员已停用")
        validated.append(
            {
                "resource_id": pair["resource_id"],
                "worker_id": pair["worker_id"],
                "resource_name": resource["name"],
                "worker_name": worker["name"],
            }
        )
    return validated


def replace_daily_need_assignments(
    db, *, need_id: str, payload: Any, actor_id: int, actor_name: str
) -> dict[str, Any]:
    try:
        row = _load_need_for_update(db, need_id=need_id)
        if row is None:
            raise PreWarehouseDailyNeedNotFoundError("日需不存在")
        if row["application_status"] not in DAILY_NEED_EDITABLE_STATUSES:
            raise _conflict(
                "APPLICATION_LOCKED", "待审批或已批准时内容与资源选择已锁定"
            )
        normalized = _normalize_assignments_payload(payload)
        before = _draft_assignments(db, need_id=need_id)
        validated = _validate_active_assignments(
            db, pairs=normalized, warehouse_id=int(row["warehouse_id"])
        )
        db.execute(
            text(
                "DELETE FROM shipyard_prewarehouse_daily_need_assignments "
                "WHERE need_id = :need_id"
            ),
            {"need_id": need_id},
        )
        for line_no, item in enumerate(validated, start=1):
            db.execute(
                text(
                    """
                    INSERT INTO shipyard_prewarehouse_daily_need_assignments
                        (need_id, line_no, resource_id, worker_id)
                    VALUES (:need_id, :line_no, :resource_id, :worker_id)
                    """
                ),
                {"need_id": need_id, "line_no": line_no, **item},
            )
        _touch_need(db, need_id=need_id, actor=actor_name)
        _append_history(
            db,
            need_id=need_id,
            event_type="ASSIGNMENTS_UPDATED",
            actor_id=actor_id,
            actor_name=actor_name,
            from_status=row["application_status"],
            to_status=row["application_status"],
            changes={"from": before, "to": validated},
        )
        _audit_need(
            db,
            action=ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_ASSIGNMENTS_UPDATED,
            need_id=need_id,
            warehouse_id=row["warehouse_id"],
            actor=actor_name,
            details={"assignments": len(validated)},
        )
        detail = get_daily_need(db, need_id=need_id)
        if detail is None:
            raise RuntimeError("日需选择更新后无法读取详情")
        db.commit()
        return detail
    except Exception:
        db.rollback()
        raise


def submit_daily_need_application(
    db, *, need_id: str, payload: Any, actor_id: int, actor_name: str
) -> dict[str, Any]:
    try:
        row = _load_need_for_update(db, need_id=need_id)
        if row is None:
            raise PreWarehouseDailyNeedNotFoundError("日需不存在")
        if row["application_status"] not in DAILY_NEED_EDITABLE_STATUSES:
            raise _conflict(
                "NOT_EDITABLE", "仅草稿或已驳回的日需可以提交申请"
            )
        _normalize_empty_payload(payload)
        current = _draft_assignments(db, need_id=need_id)
        if not current:
            raise _conflict("ASSIGNMENTS_REQUIRED", "提交前至少需要一组资源与配送员")
        pairs = [
            {"resource_id": item["resource_id"], "worker_id": item["worker_id"]}
            for item in current
        ]
        validated = _validate_active_assignments(
            db, pairs=pairs, warehouse_id=int(row["warehouse_id"])
        )
        attempt_no = int(row["attempt_no"]) + 1
        application = db.execute(
            text(
                """
                INSERT INTO shipyard_prewarehouse_daily_need_applications
                    (need_id, attempt_no, status, submitted_by)
                VALUES (:need_id, :attempt_no, 'PENDING', :actor)
                RETURNING *
                """
            ),
            {"need_id": need_id, "attempt_no": attempt_no, "actor": actor_name},
        ).mappings().one()
        for line_no, item in enumerate(validated, start=1):
            db.execute(
                text(
                    """
                    INSERT INTO shipyard_prewarehouse_daily_need_application_assignments
                        (application_id, line_no, resource_id, worker_id,
                         resource_name, worker_name)
                    VALUES
                        (:application_id, :line_no, :resource_id, :worker_id,
                         :resource_name, :worker_name)
                    """
                ),
                {
                    "application_id": application["application_id"],
                    "line_no": line_no,
                    **item,
                },
            )
        updated = _touch_need(
            db,
            need_id=need_id,
            actor=actor_name,
            fields={
                "application_status": "PENDING",
                "attempt_no": attempt_no,
                "submitted_by": actor_name,
                "submitted_at": application["submitted_at"],
                "decided_by": None,
                "decided_at": None,
                "decision_note": None,
                "rejection_reason": None,
            },
        )
        _append_history(
            db,
            need_id=need_id,
            event_type="SUBMITTED",
            actor_id=actor_id,
            actor_name=actor_name,
            from_status=row["application_status"],
            to_status=updated["application_status"],
            changes={
                "attempt_no": attempt_no,
                "submitted_by": actor_name,
                "submitted_at": _iso(application["submitted_at"]),
                "assignments": validated,
            },
        )
        _audit_need(
            db,
            action=ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_SUBMITTED,
            need_id=need_id,
            warehouse_id=row["warehouse_id"],
            actor=actor_name,
            details={"attempt_no": attempt_no, "assignments": len(validated)},
        )
        detail = get_daily_need(db, need_id=need_id)
        if detail is None:
            raise RuntimeError("日需提交后无法读取详情")
        db.commit()
        return detail
    except Exception:
        db.rollback()
        raise


def _lock_pending_application(db, *, need_id: str, attempt_no: int):
    return db.execute(
        text(
            """
            SELECT * FROM shipyard_prewarehouse_daily_need_applications
             WHERE need_id = :need_id AND attempt_no = :attempt_no FOR UPDATE
            """
        ),
        {"need_id": need_id, "attempt_no": attempt_no},
    ).mappings().one_or_none()


def approve_daily_need_application(
    db, *, need_id: str, payload: Any, actor_id: int, actor_name: str
) -> dict[str, Any]:
    try:
        row = _load_need_for_update(db, need_id=need_id)
        if row is None:
            raise PreWarehouseDailyNeedNotFoundError("日需不存在")
        if row["application_status"] != "PENDING":
            raise _conflict("NOT_PENDING", "仅待审批的申请可以同意或驳回")
        note = _normalize_approve_payload(payload)
        application = _lock_pending_application(
            db, need_id=need_id, attempt_no=int(row["attempt_no"])
        )
        if application is None or application["status"] != "PENDING":
            raise _conflict("NOT_PENDING", "仅待审批的申请可以同意或驳回")
        decided = db.execute(
            text(
                """
                UPDATE shipyard_prewarehouse_daily_need_applications
                   SET status = 'APPROVED', decided_by = :actor,
                       decided_at = clock_timestamp(), decision_note = :note,
                       rejection_reason = NULL
                 WHERE application_id = :application_id
                 RETURNING decided_at
                """
            ),
            {
                "actor": actor_name,
                "note": note,
                "application_id": application["application_id"],
            },
        ).mappings().one()
        updated = _touch_need(
            db,
            need_id=need_id,
            actor=actor_name,
            fields={
                "application_status": "APPROVED",
                "decided_by": actor_name,
                "decided_at": decided["decided_at"],
                "decision_note": note,
                "rejection_reason": None,
            },
        )
        _append_history(
            db,
            need_id=need_id,
            event_type="APPROVED",
            actor_id=actor_id,
            actor_name=actor_name,
            from_status=row["application_status"],
            to_status=updated["application_status"],
            changes={
                "attempt_no": row["attempt_no"],
                "decided_by": actor_name,
                "decided_at": _iso(decided["decided_at"]),
                "note": note,
            },
        )
        _audit_need(
            db,
            action=ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_APPROVED,
            need_id=need_id,
            warehouse_id=row["warehouse_id"],
            actor=actor_name,
            details={"attempt_no": row["attempt_no"]},
        )
        detail = get_daily_need(db, need_id=need_id)
        if detail is None:
            raise RuntimeError("日需审批后无法读取详情")
        db.commit()
        return detail
    except Exception:
        db.rollback()
        raise


def reject_daily_need_application(
    db, *, need_id: str, payload: Any, actor_id: int, actor_name: str
) -> dict[str, Any]:
    try:
        row = _load_need_for_update(db, need_id=need_id)
        if row is None:
            raise PreWarehouseDailyNeedNotFoundError("日需不存在")
        if row["application_status"] != "PENDING":
            raise _conflict("NOT_PENDING", "仅待审批的申请可以同意或驳回")
        reason = _normalize_reject_payload(payload)
        application = _lock_pending_application(
            db, need_id=need_id, attempt_no=int(row["attempt_no"])
        )
        if application is None or application["status"] != "PENDING":
            raise _conflict("NOT_PENDING", "仅待审批的申请可以同意或驳回")
        decided = db.execute(
            text(
                """
                UPDATE shipyard_prewarehouse_daily_need_applications
                   SET status = 'REJECTED', decided_by = :actor,
                       decided_at = clock_timestamp(), decision_note = NULL,
                       rejection_reason = :reason
                 WHERE application_id = :application_id
                 RETURNING decided_at
                """
            ),
            {
                "actor": actor_name,
                "reason": reason,
                "application_id": application["application_id"],
            },
        ).mappings().one()
        updated = _touch_need(
            db,
            need_id=need_id,
            actor=actor_name,
            fields={
                "application_status": "REJECTED",
                "decided_by": actor_name,
                "decided_at": decided["decided_at"],
                "decision_note": None,
                "rejection_reason": reason,
            },
        )
        _append_history(
            db,
            need_id=need_id,
            event_type="REJECTED",
            actor_id=actor_id,
            actor_name=actor_name,
            from_status=row["application_status"],
            to_status=updated["application_status"],
            changes={
                "attempt_no": row["attempt_no"],
                "decided_by": actor_name,
                "decided_at": _iso(decided["decided_at"]),
                "reason": reason,
            },
        )
        _audit_need(
            db,
            action=ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_REJECTED,
            need_id=need_id,
            warehouse_id=row["warehouse_id"],
            actor=actor_name,
            details={"attempt_no": row["attempt_no"]},
        )
        detail = get_daily_need(db, need_id=need_id)
        if detail is None:
            raise RuntimeError("日需审批后无法读取详情")
        db.commit()
        return detail
    except Exception:
        db.rollback()
        raise


def list_daily_need_history(db, *, need_id: str) -> dict[str, Any]:
    rows = db.execute(
        text(
            """
            SELECT history_id, type, actor_id, actor_name, at,
                   from_status, to_status, changes
              FROM shipyard_prewarehouse_daily_need_history
             WHERE need_id = :need_id
             ORDER BY at ASC, history_id ASC
            """
        ),
        {"need_id": need_id},
    ).mappings().all()
    items: list[dict[str, Any]] = []
    for row in rows:
        changes = row["changes"]
        if isinstance(changes, str):
            changes = json.loads(changes)
        items.append(
            {
                "id": row["history_id"],
                "type": row["type"],
                "actor_id": row["actor_id"],
                "actor_name": row["actor_name"],
                "at": _iso(row["at"]),
                "from_status": row["from_status"],
                "to_status": row["to_status"],
                "changes": changes,
            }
        )
    return {"items": items, "total": len(items)}

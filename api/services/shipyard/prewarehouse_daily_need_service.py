"""B194 prewarehouse daily needs, delivery masters, applications and audit trail.

This is a separate prewarehouse aggregate. It does not read, write or derive any
outbound order, legacy ticket, stock ledger or inventory row.
"""

from __future__ import annotations

from datetime import date, datetime, time as dt_time, timezone
from decimal import Decimal
from io import BytesIO
import json
import math
import re
from typing import Any
from uuid import UUID
from zoneinfo import ZoneInfo

from openpyxl import load_workbook
from sqlalchemy import bindparam, text

from constants import (
    ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_APPROVED,
    ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_ASSIGNMENTS_UPDATED,
    ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_CREATED,
    ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_IMPORTED,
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
    PreWarehouseDailyNeedImportValidationError,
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
_DAILY_IMPORT_TEXT_HEADERS = {
    "工程号": "ship_no",
    "分段号": "section_no",
    "托盘号": "pallet_no",
    "托盘名称": "pallet_name",
    "工单状态": "work_order_status",
    "申请人": "applicant_name",
    "部门": "department",
    "配送地址": "delivery_address",
    "联系人": "contact_name",
    "手机号": "contact_phone",
    "需求时间": "demand_window_text",
    "确认人": "confirmed_by",
    "完成时间": "completed_at",
    "确认状态": "confirmation_status",
}
_DAILY_IMPORT_ARRIVAL_HEADERS = frozenset({"现场状态", "到货状态"})
_DAILY_IMPORT_ASSIGNMENT_RE = re.compile(r"^配送(资源|员)([1-9]\d*)$")
_DAILY_IMPORT_LOCKED_CONTENT_FIELDS = tuple(
    field for field in _DAILY_CONTENT_FIELDS if field not in _DAILY_SITE_FIELDS
)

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


def _effective_assignments_for_row(db, row: Any) -> list[dict[str, Any]]:
    if row["application_status"] in ("PENDING", "APPROVED"):
        application = db.execute(
            text(
                """
                SELECT * FROM shipyard_prewarehouse_daily_need_applications
                 WHERE need_id = :need_id AND attempt_no = :attempt_no
                """
            ),
            {"need_id": row["need_id"], "attempt_no": row["attempt_no"]},
        ).mappings().one_or_none()
        return (
            _snapshot_assignments(db, application_id=application["application_id"])
            if application is not None
            else []
        )
    return _draft_assignments(db, need_id=str(row["need_id"]))


def _assignments_by_need_ids(
    db, rows: list[Any] | tuple[Any, ...]
) -> dict[str, list[dict[str, Any]]]:
    """Batch-load the effective assignments for one list page (no N+1)."""

    editable_ids: list[str] = []
    locked_ids: list[str] = []
    for row in rows:
        need_id = str(row["need_id"])
        if row["application_status"] in ("PENDING", "APPROVED"):
            locked_ids.append(need_id)
        else:
            editable_ids.append(need_id)
    by_need: dict[str, list[dict[str, Any]]] = {}
    if editable_ids:
        statement = text(
            """
            SELECT a.need_id, a.resource_id, a.worker_id, r.name AS resource_name,
                   w.name AS worker_name
              FROM shipyard_prewarehouse_daily_need_assignments a
              JOIN shipyard_prewarehouse_delivery_resources r
                ON r.resource_id = a.resource_id
              JOIN shipyard_prewarehouse_delivery_workers w
                ON w.worker_id = a.worker_id
             WHERE a.need_id IN :ids
             ORDER BY a.need_id ASC, a.line_no ASC
            """
        ).bindparams(bindparam("ids", expanding=True))
        for item in db.execute(statement, {"ids": editable_ids}).mappings().all():
            by_need.setdefault(str(item["need_id"]), []).append(
                {
                    "resource_id": str(item["resource_id"]),
                    "worker_id": str(item["worker_id"]),
                    "resource_name": item["resource_name"],
                    "worker_name": item["worker_name"],
                }
            )
    if locked_ids:
        statement = text(
            """
            SELECT n.need_id, aa.resource_id, aa.worker_id,
                   aa.resource_name, aa.worker_name
              FROM shipyard_prewarehouse_daily_needs n
              JOIN shipyard_prewarehouse_daily_need_applications ap
                ON ap.need_id = n.need_id
               AND ap.attempt_no = n.attempt_no
              JOIN shipyard_prewarehouse_daily_need_application_assignments aa
                ON aa.application_id = ap.application_id
             WHERE n.need_id IN :ids
             ORDER BY n.need_id ASC, aa.line_no ASC
            """
        ).bindparams(bindparam("ids", expanding=True))
        for item in db.execute(statement, {"ids": locked_ids}).mappings().all():
            by_need.setdefault(str(item["need_id"]), []).append(
                {
                    "resource_id": str(item["resource_id"]),
                    "worker_id": str(item["worker_id"]),
                    "resource_name": item["resource_name"],
                    "worker_name": item["worker_name"],
                }
            )
    return by_need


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


def _daily_filter_values(value: Any) -> tuple[str, ...]:
    if value is None:
        return ()
    if isinstance(value, str):
        cleaned = value.strip()
        return (cleaned,) if cleaned else ()
    cleaned_values: list[str] = []
    for item in value:
        if not isinstance(item, str):
            continue
        cleaned = item.strip()
        if cleaned and cleaned not in cleaned_values:
            cleaned_values.append(cleaned)
    return tuple(cleaned_values)


def list_daily_needs(
    db,
    *,
    warehouse_id: int,
    application_status: str | tuple[str, ...] | None = None,
    ship_no: str | tuple[str, ...] | None = None,
    pallet_no: str | tuple[str, ...] | None = None,
    q: str | None = None,
    limit: int = 50,
    offset: int = 0,
) -> dict[str, Any]:
    conditions = ["n.warehouse_id = :warehouse_id"]
    params: dict[str, Any] = {"warehouse_id": warehouse_id}
    statuses = _daily_filter_values(application_status)
    ship_nos = _daily_filter_values(ship_no)
    pallet_nos = _daily_filter_values(pallet_no)
    if statuses:
        conditions.append("n.application_status IN :application_statuses")
        params["application_statuses"] = list(statuses)
    if ship_nos:
        conditions.append("n.ship_no IN :ship_nos")
        params["ship_nos"] = list(ship_nos)
    if pallet_nos:
        conditions.append("n.pallet_no IN :pallet_nos")
        params["pallet_nos"] = list(pallet_nos)
    if q is not None:
        searchable = "concat_ws(chr(10), " + ", ".join(
            f"n.{field}" for field in _DAILY_SEARCH_FIELDS
        ) + ")"
        conditions.append("strpos(lower(" + searchable + "), lower(:q)) > 0")
        params["q"] = q
    where_sql = " AND ".join(conditions)

    def _statement(sql: str):
        statement = text(sql)
        for name in (
            "application_statuses",
            "ship_nos",
            "pallet_nos",
        ):
            if name in params:
                statement = statement.bindparams(
                    bindparam(name, expanding=True)
                )
        return statement

    total = db.execute(
        _statement(
            f"SELECT COUNT(*) FROM shipyard_prewarehouse_daily_needs AS n WHERE {where_sql}"  # noqa: S608
        ),
        params,
    ).scalar_one()
    rows = db.execute(
        _statement(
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
    assignments_by_need = _assignments_by_need_ids(db, rows)
    items: list[dict[str, Any]] = []
    for row in rows:
        payload = _daily_base_payload(row)
        payload.update(_outbound_read_payload(row))
        payload["assignments"] = assignments_by_need.get(payload["id"], [])
        items.append(payload)
    return {
        "items": items,
        "total": int(total),
    }


def get_daily_need_filter_options(db, *, warehouse_id: int) -> dict[str, Any]:
    rows = db.execute(
        text(
            """
            SELECT ship_no, pallet_no
              FROM shipyard_prewarehouse_daily_needs
             WHERE warehouse_id = :warehouse_id
            """
        ),
        {"warehouse_id": warehouse_id},
    ).mappings().all()
    ship_nos = sorted(
        {
            row["ship_no"].strip()
            for row in rows
            if isinstance(row["ship_no"], str) and row["ship_no"].strip()
        }
    )
    pallet_nos = sorted(
        {
            row["pallet_no"].strip()
            for row in rows
            if isinstance(row["pallet_no"], str) and row["pallet_no"].strip()
        }
    )
    return {
        "warehouse_id": int(warehouse_id),
        "application_status": list(DAILY_NEED_APPLICATION_STATUSES),
        "ship_no": ship_nos,
        "pallet_no": pallet_nos,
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


# ---------------------------------------------------------------------------
# B226: daily-needs xlsx import (parse -> merge -> upsert, one transaction).
# ---------------------------------------------------------------------------


def _import_error(message: str, **details: Any):
    return PreWarehouseDailyNeedImportValidationError(message, {"details": details})


def _import_warning(
    sheet: str, row: int, field: str, code: str, message: str
) -> dict[str, Any]:
    return {
        "sheet": sheet,
        "row": row,
        "field": field,
        "code": code,
        "message": message,
    }


def _import_cell_is_nonempty(value: Any) -> bool:
    if value is None:
        return False
    if isinstance(value, str):
        return bool(value.strip())
    return True


def _import_header_value(value: Any, *, sheet: str, row: int) -> str | None:
    if value is None:
        return None
    if isinstance(value, str):
        if "\x00" in value:
            raise _import_error(
                "表头不能包含 NUL 字符",
                sheet=sheet,
                row=row,
                field="header",
                code="nul",
            )
        cleaned = value.strip()
        return cleaned or None
    if isinstance(value, bool):
        cleaned = "TRUE" if value else "FALSE"
    elif isinstance(value, (int, float, Decimal, date, datetime, dt_time)):
        cleaned = str(value).strip()
    else:
        cleaned = str(value).strip()
    return cleaned or None


def _import_cell_text(
    value: Any,
    *,
    sheet: str,
    row: int,
    field: str,
    max_length: int | None = None,
) -> str | None:
    if value is None:
        return None
    try:
        if isinstance(value, str):
            converted = value
        elif isinstance(value, bool):
            converted = "TRUE" if value else "FALSE"
        elif isinstance(value, int):
            converted = str(value)
        elif isinstance(value, float):
            if not math.isfinite(value):
                raise ValueError("non-finite number")
            converted = str(int(value)) if value.is_integer() else repr(value)
        elif isinstance(value, Decimal):
            converted = format(value, "f")
        elif isinstance(value, datetime):
            converted = value.isoformat()
        elif isinstance(value, date):
            converted = value.isoformat()
        elif isinstance(value, dt_time):
            converted = value.isoformat()
        else:
            converted = str(value)
    except Exception as exc:
        raise _import_error(
            "单元格无法转换为文本",
            sheet=sheet,
            row=row,
            field=field,
            code="type_invalid",
        ) from exc
    if "\x00" in converted:
        raise _import_error(
            "单元格不能包含 NUL 字符",
            sheet=sheet,
            row=row,
            field=field,
            code="nul",
        )
    cleaned = converted.strip()
    if not cleaned:
        return None
    if max_length is not None and len(cleaned) > max_length:
        raise _import_error(
            f"{field} 最多 {max_length} 个字符",
            sheet=sheet,
            row=row,
            field=field,
            code="too_long",
            max_length=max_length,
        )
    return cleaned


_IMPORT_TIMESTAMP_TEXT_FORMATS = (
    "%Y/%m/%d %H:%M:%S",
    "%Y/%m/%d %H:%M",
    "%Y/%m/%d",
    "%Y-%m-%d %H:%M:%S",
    "%Y-%m-%d %H:%M",
)


def _import_completed_at(value: Any, *, sheet: str, row: int) -> datetime | None:
    if value is None:
        return None
    if isinstance(value, str):
        raw = value.strip()
        if not raw:
            return None
        if len(raw) > 64:
            raise _import_error(
                "完成时间必须是可解析的日期时间",
                sheet=sheet,
                row=row,
                field="completed_at",
                code="invalid_timestamp",
            )
        normalized = raw[:-1] + "+00:00" if raw.endswith(("Z", "z")) else raw
        try:
            parsed = datetime.fromisoformat(normalized)
        except ValueError:
            parsed = None
            for fmt in _IMPORT_TIMESTAMP_TEXT_FORMATS:
                try:
                    parsed = datetime.strptime(raw, fmt)
                    break
                except ValueError:
                    continue
            if parsed is None:
                raise _import_error(
                    "完成时间必须是可解析的日期时间",
                    sheet=sheet,
                    row=row,
                    field="completed_at",
                    code="invalid_timestamp",
                ) from None
        if parsed.tzinfo is None or parsed.utcoffset() is None:
            parsed = parsed.replace(tzinfo=_SHANGHAI)
        return parsed.astimezone(timezone.utc)
    if isinstance(value, datetime):
        parsed = value
        if parsed.tzinfo is None or parsed.utcoffset() is None:
            parsed = parsed.replace(tzinfo=_SHANGHAI)
        return parsed.astimezone(timezone.utc)
    if isinstance(value, date):
        return datetime(
            value.year, value.month, value.day, tzinfo=_SHANGHAI
        ).astimezone(timezone.utc)
    if isinstance(value, dt_time):
        today = datetime.now(_SHANGHAI).date()
        return datetime.combine(today, value, tzinfo=_SHANGHAI).astimezone(
            timezone.utc
        )
    raise _import_error(
        "完成时间必须是可解析的日期时间",
        sheet=sheet,
        row=row,
        field="completed_at",
        code="invalid_timestamp",
    )


def _parse_import_sheet(ws: Any, sheet_name: str) -> dict[str, Any] | None:
    raw_rows = [tuple(row) for row in ws.iter_rows(values_only=True)]
    header_index = None
    for index, raw in enumerate(raw_rows):
        if any(_import_cell_is_nonempty(value) for value in raw):
            header_index = index
            break
    if header_index is None:
        return None
    header_row_number = header_index + 1
    width = 0
    for raw in raw_rows[header_index:]:
        for col_index, value in enumerate(raw, start=1):
            if _import_cell_is_nonempty(value):
                width = max(width, col_index)
    if width == 0:
        return None
    header_raw = list(raw_rows[header_index][:width])
    header_raw.extend([None] * (width - len(header_raw)))
    headers = [
        _import_header_value(value, sheet=sheet_name, row=header_row_number)
        for value in header_raw
    ]
    if "工程号" not in headers or "托盘号" not in headers:
        raise _import_error(
            "表头行必须包含 工程号 和 托盘号",
            sheet=sheet_name,
            row=header_row_number,
            field="header",
            code="header_invalid",
        )

    mapped: dict[str, int] = {}
    headerless_cols: list[int] = []
    pair_columns: dict[int, dict[str, int]] = {}
    for col_index, header in enumerate(headers, start=1):
        if header is None:
            headerless_cols.append(col_index)
            continue
        if header in _DAILY_IMPORT_TEXT_HEADERS:
            field = _DAILY_IMPORT_TEXT_HEADERS[header]
            if field in mapped:
                raise _import_error(
                    "表头存在重复字段",
                    sheet=sheet_name,
                    row=header_row_number,
                    field=field,
                    code="duplicate_column",
                )
            mapped[field] = col_index
            continue
        if header in _DAILY_IMPORT_ARRIVAL_HEADERS:
            if "arrival_status" in mapped:
                raise _import_error(
                    "表头存在重复字段",
                    sheet=sheet_name,
                    row=header_row_number,
                    field="arrival_status",
                    code="duplicate_column",
                )
            mapped["arrival_status"] = col_index
            continue
        match = _DAILY_IMPORT_ASSIGNMENT_RE.match(header)
        if match is not None:
            kind = "resource" if match.group(1) == "资源" else "worker"
            number = int(match.group(2))
            cols = pair_columns.setdefault(number, {})
            if kind in cols:
                field = f"配送资源{number}" if kind == "resource" else f"配送员{number}"
                raise _import_error(
                    "表头存在重复字段",
                    sheet=sheet_name,
                    row=header_row_number,
                    field=field,
                    code="duplicate_column",
                )
            cols[kind] = col_index
            continue
        raise _import_error(
            "存在未知表头列",
            sheet=sheet_name,
            row=header_row_number,
            field=f"column_{col_index}",
            code="unknown_column",
            column=col_index,
        )

    work_status_col = mapped.get("work_order_status")
    applicant_col = mapped.get("applicant_name")
    arrival_headerless: list[int] = []
    if work_status_col is not None and applicant_col is not None:
        arrival_headerless = [
            col
            for col in headerless_cols
            if work_status_col < col < applicant_col
        ]
    if len(arrival_headerless) > 1:
        raise _import_error(
            "工单状态与申请人之间存在多个无表头列，无法确定现场状态列",
            sheet=sheet_name,
            row=header_row_number,
            field="arrival_status",
            code="ambiguous_arrival_status",
        )
    if arrival_headerless:
        if "arrival_status" in mapped:
            raise _import_error(
                "表头存在重复字段",
                sheet=sheet_name,
                row=header_row_number,
                field="arrival_status",
                code="duplicate_column",
            )
        mapped["arrival_status"] = arrival_headerless[0]
    for col_index in headerless_cols:
        if arrival_headerless and col_index == arrival_headerless[0]:
            continue
        if any(
            len(raw) >= col_index
            and _import_cell_is_nonempty(raw[col_index - 1])
            for raw in raw_rows[header_index + 1 :]
        ):
            raise _import_error(
                "无表头列包含数据且不属于现场状态列",
                sheet=sheet_name,
                row=header_row_number,
                field=f"column_{col_index}",
                code="empty_header_with_data",
                column=col_index,
            )

    pair_order = sorted(
        pair_columns, key=lambda number: min(pair_columns[number].values())
    )
    records: list[dict[str, Any]] = []
    rows_read = 0
    for row_offset, raw in enumerate(raw_rows[header_index + 1 :], start=1):
        if not any(_import_cell_is_nonempty(value) for value in raw):
            continue
        row_number = header_row_number + row_offset
        rows_read += 1
        values: dict[str, Any] = {field: None for field in _DAILY_CONTENT_FIELDS}
        for field, col_index in mapped.items():
            raw_value = raw[col_index - 1] if col_index <= len(raw) else None
            if field == "completed_at":
                values[field] = _import_completed_at(
                    raw_value, sheet=sheet_name, row=row_number
                )
            else:
                values[field] = _import_cell_text(
                    raw_value,
                    sheet=sheet_name,
                    row=row_number,
                    field=field,
                    max_length=_DAILY_CONTENT_MAX_LENGTHS[field],
                )
        for required_field in ("ship_no", "pallet_no"):
            if not values.get(required_field):
                raise _import_error(
                    f"{required_field} 不能为空",
                    sheet=sheet_name,
                    row=row_number,
                    field=required_field,
                    code="required",
                )
        pairs: dict[int, dict[str, str | None]] = {}
        for number in pair_order:
            cols = pair_columns[number]
            res_col = cols.get("resource")
            worker_col = cols.get("worker")
            res_raw = (
                raw[res_col - 1]
                if res_col is not None and res_col <= len(raw)
                else None
            )
            worker_raw = (
                raw[worker_col - 1]
                if worker_col is not None and worker_col <= len(raw)
                else None
            )
            res_value = _import_cell_text(
                res_raw,
                sheet=sheet_name,
                row=row_number,
                field=f"配送资源{number}",
            )
            worker_value = _import_cell_text(
                worker_raw,
                sheet=sheet_name,
                row=row_number,
                field=f"配送员{number}",
            )
            if res_value is not None or worker_value is not None:
                pairs[number] = {"resource": res_value, "worker": worker_value}
        records.append(
            {
                "sheet": sheet_name,
                "row": row_number,
                "values": values,
                "pairs": pairs,
                "pair_order": list(pair_order),
            }
        )
    return {"rows_read": rows_read, "records": records}


def _parse_daily_need_import_workbook(
    content: bytes, *, sheet_names: list[str] | None = None
) -> dict[str, Any]:
    try:
        workbook = load_workbook(BytesIO(content), read_only=True, data_only=True)
    except Exception as exc:
        raise _import_error("xlsx 文件无法解析", code="xlsx_invalid") from exc
    try:
        all_names = list(workbook.sheetnames)
        if sheet_names is not None:
            missing = [name for name in sheet_names if name not in all_names]
            if missing:
                raise _import_error(
                    "指定的 sheet 不存在",
                    sheet=missing[0],
                    code="sheet_not_found",
                )
            selected = set(sheet_names)
            names = [name for name in all_names if name in selected]
        else:
            # Default import only reads visible sheets. Hidden/veryHidden
            # sheets (for example the real workbook's legacy Sheet1) are only
            # read when the caller explicitly names them in sheet_names.
            names = [
                name
                for name in all_names
                if workbook[name].sheet_state == "visible"
            ]
        sheets_processed: list[str] = []
        rows_read = 0
        merged: dict[tuple[Any, ...], dict[str, Any]] = {}
        for name in names:
            parsed_sheet = _parse_import_sheet(workbook[name], name)
            if parsed_sheet is None:
                continue
            sheets_processed.append(name)
            rows_read += int(parsed_sheet["rows_read"])
            for record in parsed_sheet["records"]:
                values = record["values"]
                key = (
                    values.get("ship_no"),
                    values.get("pallet_no"),
                    values.get("demand_window_text"),
                )
                existing = merged.get(key)
                if existing is None:
                    merged[key] = {
                        **record,
                        "pair_order": list(record["pair_order"]),
                    }
                    continue
                for field in _DAILY_CONTENT_FIELDS:
                    new_value = values.get(field)
                    if new_value is None:
                        continue
                    old_value = existing["values"].get(field)
                    if old_value is None:
                        existing["values"][field] = new_value
                    elif old_value != new_value:
                        raise _import_error(
                            "同一行键在多个 sheet 中字段值冲突",
                            code="conflict",
                            sheet=record["sheet"],
                            row=record["row"],
                            field=field,
                            conflict_with={
                                "sheet": existing["sheet"],
                                "row": existing["row"],
                            },
                        )
                for number in record["pair_order"]:
                    if number not in existing["pair_order"]:
                        existing["pair_order"].append(number)
                for number, new_pair in record["pairs"].items():
                    old_pair = existing["pairs"].setdefault(
                        number, {"resource": None, "worker": None}
                    )
                    for side in ("resource", "worker"):
                        new_value = new_pair.get(side)
                        if new_value is None:
                            continue
                        old_value = old_pair.get(side)
                        if old_value is None:
                            old_pair[side] = new_value
                        elif old_value != new_value:
                            field_name = (
                                "配送资源" if side == "resource" else "配送员"
                            ) + str(number)
                            raise _import_error(
                                "同一行键在多个 sheet 中资源/配送员值冲突",
                                code="conflict",
                                sheet=record["sheet"],
                                row=record["row"],
                                field=field_name,
                                conflict_with={
                                    "sheet": existing["sheet"],
                                    "row": existing["row"],
                                },
                            )
        if not sheets_processed or rows_read == 0:
            raise _import_error(
                "工作簿没有可导入的数据行", code="no_data"
            )
        return {
            "sheets_processed": sheets_processed,
            "rows_read": rows_read,
            "merged": list(merged.values()),
        }
    finally:
        workbook.close()


def _load_import_master_maps(
    db, *, warehouse_id: int
) -> dict[str, tuple[dict[str, list[dict[str, str]]], set[str]]]:
    result: dict[str, tuple[dict[str, list[dict[str, str]]], set[str]]] = {}
    for kind, cfg in _DELIVERY_MASTER_CONFIG.items():
        rows = db.execute(
            text(
                f"SELECT * FROM {cfg['table']} "  # noqa: S608
                "WHERE warehouse_id = :warehouse_id "
                f"ORDER BY created_at ASC, {cfg['id_column']} ASC"
            ),
            {"warehouse_id": warehouse_id},
        ).mappings().all()
        active: dict[str, list[dict[str, str]]] = {}
        inactive_names: set[str] = set()
        for row in rows:
            name = row["name"]
            if row["is_active"]:
                active.setdefault(name, []).append(
                    {"id": str(row[cfg["id_column"]]), "name": name}
                )
            else:
                inactive_names.add(name)
        result[kind] = (active, inactive_names)
    return result


def _resolve_import_assignments(
    record: dict[str, Any],
    *,
    resource_map: tuple[dict[str, list[dict[str, str]]], set[str]],
    worker_map: tuple[dict[str, list[dict[str, str]]], set[str]],
    warnings: list[dict[str, Any]],
) -> tuple[list[dict[str, str]], bool]:
    active_resources, inactive_resources = resource_map
    active_workers, inactive_workers = worker_map
    sheet = record["sheet"]
    row = record["row"]
    resolved: list[dict[str, str]] = []
    seen_pairs: set[tuple[str, str]] = set()
    given = False
    for number in record["pair_order"]:
        pair = record["pairs"].get(number)
        if pair is None:
            continue
        resource_name = pair.get("resource")
        worker_name = pair.get("worker")
        if resource_name is None and worker_name is None:
            continue
        given = True
        pair_field = f"配送资源{number}/配送员{number}"
        if resource_name is None or worker_name is None:
            warnings.append(
                _import_warning(
                    sheet,
                    row,
                    pair_field,
                    "assignment_incomplete",
                    f"第{number}组配送资源/配送员只填写了一方，未解析",
                )
            )
            continue
        resource_matches = active_resources.get(resource_name, [])
        if len(resource_matches) == 0:
            if resource_name in inactive_resources:
                warnings.append(
                    _import_warning(
                        sheet,
                        row,
                        f"配送资源{number}",
                        "assignment_inactive",
                        f"第{number}组配送资源匹配到停用资料，未解析",
                    )
                )
            else:
                warnings.append(
                    _import_warning(
                        sheet,
                        row,
                        f"配送资源{number}",
                        "assignment_unknown",
                        f"第{number}组配送资源名称未匹配当前仓库启用资料",
                    )
                )
            continue
        if len(resource_matches) > 1:
            warnings.append(
                _import_warning(
                    sheet,
                    row,
                    f"配送资源{number}",
                    "assignment_ambiguous",
                    f"第{number}组配送资源名称在当前仓库命中多个启用资料，未猜测",
                )
            )
            continue
        worker_matches = active_workers.get(worker_name, [])
        if len(worker_matches) == 0:
            if worker_name in inactive_workers:
                warnings.append(
                    _import_warning(
                        sheet,
                        row,
                        f"配送员{number}",
                        "assignment_inactive",
                        f"第{number}组配送员匹配到停用资料，未解析",
                    )
                )
            else:
                warnings.append(
                    _import_warning(
                        sheet,
                        row,
                        f"配送员{number}",
                        "assignment_unknown",
                        f"第{number}组配送员名称未匹配当前仓库启用资料",
                    )
                )
            continue
        if len(worker_matches) > 1:
            warnings.append(
                _import_warning(
                    sheet,
                    row,
                    f"配送员{number}",
                    "assignment_ambiguous",
                    f"第{number}组配送员名称在当前仓库命中多个启用资料，未猜测",
                )
            )
            continue
        resource = resource_matches[0]
        worker = worker_matches[0]
        pair_key = (resource["id"], worker["id"])
        if pair_key in seen_pairs:
            warnings.append(
                _import_warning(
                    sheet,
                    row,
                    pair_field,
                    "assignment_duplicate",
                    f"第{number}组配送资源/配送员与前序组重复，已忽略",
                )
            )
            continue
        seen_pairs.add(pair_key)
        resolved.append(
            {
                "resource_id": resource["id"],
                "worker_id": worker["id"],
                "resource_name": resource["name"],
                "worker_name": worker["name"],
            }
        )
    if given and not resolved:
        warnings.append(
            _import_warning(
                sheet,
                row,
                "assignments",
                "assignments_preserved",
                "导入的资源/配送员未解析出有效组合，未替换现有选择",
            )
        )
    return resolved, given


def _assignment_pairs(assignments: list[dict[str, Any]]) -> list[tuple[str, str]]:
    return [
        (str(item["resource_id"]), str(item["worker_id"]))
        for item in assignments
    ]


def _assignment_history_items(
    assignments: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    return [
        {
            "resource_id": str(item["resource_id"]),
            "worker_id": str(item["worker_id"]),
            "resource_name": item["resource_name"],
            "worker_name": item["worker_name"],
        }
        for item in assignments
    ]


def _import_changed_fields(
    row: Any, values: dict[str, Any], fields: tuple[str, ...]
) -> dict[str, dict[str, Any]]:
    changes: dict[str, dict[str, Any]] = {}
    for field in fields:
        new_value = values.get(field)
        if new_value is None:
            continue
        old_value = row[field]
        if old_value != new_value:
            changes[field] = {
                "from": _change_value(old_value),
                "to": _change_value(new_value),
            }
    return changes


def _load_import_existing_need(
    db,
    *,
    warehouse_id: int,
    ship_no: str,
    pallet_no: str,
    demand_window_text: str | None,
):
    rows = db.execute(
        text(
            """
            SELECT * FROM shipyard_prewarehouse_daily_needs
             WHERE warehouse_id = :warehouse_id
               AND ship_no = :ship_no
               AND pallet_no = :pallet_no
               AND demand_window_text IS NOT DISTINCT FROM :demand_window_text
             ORDER BY created_at ASC, need_id ASC
             FOR UPDATE
            """
        ),
        {
            "warehouse_id": warehouse_id,
            "ship_no": ship_no,
            "pallet_no": pallet_no,
            "demand_window_text": demand_window_text,
        },
    ).mappings().all()
    return rows[0] if rows else None


def _insert_import_assignments(
    db, *, need_id: str, assignments: list[dict[str, Any]]
) -> None:
    for line_no, item in enumerate(assignments, start=1):
        db.execute(
            text(
                """
                INSERT INTO shipyard_prewarehouse_daily_need_assignments
                    (need_id, line_no, resource_id, worker_id)
                VALUES (:need_id, :line_no, :resource_id, :worker_id)
                """
            ),
            {
                "need_id": need_id,
                "line_no": line_no,
                "resource_id": item["resource_id"],
                "worker_id": item["worker_id"],
            },
        )


def import_daily_needs(
    db,
    *,
    warehouse_id: int,
    file_name: str,
    content: bytes,
    sheet_names: list[str] | None,
    actor_id: int,
    actor_name: str,
) -> dict[str, Any]:
    try:
        parsed = _parse_daily_need_import_workbook(
            content, sheet_names=sheet_names
        )
        warehouse = db.execute(
            text(
                "SELECT 1 FROM warehouses WHERE warehouse_id = :warehouse_id "
                "FOR UPDATE"
            ),
            {"warehouse_id": warehouse_id},
        ).fetchone()
        if warehouse is None:
            raise PreWarehouseDailyNeedNotFoundError("仓库不存在")
        master_maps = _load_import_master_maps(db, warehouse_id=warehouse_id)
        resource_map = master_maps["resource"]
        worker_map = master_maps["worker"]
        warnings: list[dict[str, Any]] = []
        created = 0
        updated = 0
        unchanged = 0
        locked_preserved = 0
        assignments_updated = 0
        for record in parsed["merged"]:
            values = record["values"]
            existing = _load_import_existing_need(
                db,
                warehouse_id=warehouse_id,
                ship_no=values["ship_no"],
                pallet_no=values["pallet_no"],
                demand_window_text=values.get("demand_window_text"),
            )
            if existing is None:
                resolved, _given = _resolve_import_assignments(
                    record,
                    resource_map=resource_map,
                    worker_map=worker_map,
                    warnings=warnings,
                )
                columns = ("warehouse_id",) + _DAILY_CONTENT_FIELDS
                column_sql = ", ".join(columns)
                value_sql = ", ".join(f":{column}" for column in columns)
                inserted = db.execute(
                    text(
                        f"INSERT INTO shipyard_prewarehouse_daily_needs ({column_sql}, "  # noqa: S608
                        "created_by, updated_by) VALUES ("
                        f"{value_sql}, :actor, :actor) RETURNING *"
                    ),
                    {
                        "warehouse_id": warehouse_id,
                        **{
                            field: values.get(field)
                            for field in _DAILY_CONTENT_FIELDS
                        },
                        "actor": actor_name,
                    },
                ).mappings().one()
                need_id = str(inserted["need_id"])
                if resolved:
                    _insert_import_assignments(
                        db, need_id=need_id, assignments=resolved
                    )
                    assignments_updated += 1
                created += 1
                history_changes: dict[str, Any] = {
                    field: {
                        "from": None,
                        "to": _change_value(values.get(field)),
                    }
                    for field in _DAILY_CONTENT_FIELDS
                }
                history_changes["source"] = "import"
                if resolved:
                    history_changes["assignments"] = {
                        "from": [],
                        "to": _assignment_history_items(resolved),
                    }
                _append_history(
                    db,
                    need_id=need_id,
                    event_type="CREATED",
                    actor_id=actor_id,
                    actor_name=actor_name,
                    from_status=None,
                    to_status="DRAFT",
                    changes=history_changes,
                )
                continue

            need_id = str(existing["need_id"])
            status = existing["application_status"]
            if status in DAILY_NEED_EDITABLE_STATUSES:
                current_assignments = _draft_assignments(
                    db, need_id=need_id
                )
                resolved, given = _resolve_import_assignments(
                    record,
                    resource_map=resource_map,
                    worker_map=worker_map,
                    warnings=warnings,
                )
                new_assignments = resolved if (given and resolved) else None
                assignment_changed = (
                    new_assignments is not None
                    and _assignment_pairs(new_assignments)
                    != _assignment_pairs(current_assignments)
                )
                content_changes = _import_changed_fields(
                    existing, values, _DAILY_CONTENT_FIELDS
                )
                if content_changes or assignment_changed:
                    updated += 1
                    fields_to_set = {
                        field: values.get(field)
                        for field in content_changes
                    }
                    _touch_need(
                        db,
                        need_id=need_id,
                        actor=actor_name,
                        fields=fields_to_set,
                    )
                    if content_changes:
                        _append_history(
                            db,
                            need_id=need_id,
                            event_type="UPDATED",
                            actor_id=actor_id,
                            actor_name=actor_name,
                            from_status=status,
                            to_status=status,
                            changes={**content_changes, "source": "import"},
                        )
                    if assignment_changed:
                        db.execute(
                            text(
                                "DELETE FROM shipyard_prewarehouse_daily_need_assignments "
                                "WHERE need_id = :need_id"
                            ),
                            {"need_id": need_id},
                        )
                        _insert_import_assignments(
                            db, need_id=need_id, assignments=new_assignments
                        )
                        assignments_updated += 1
                        _append_history(
                            db,
                            need_id=need_id,
                            event_type="ASSIGNMENTS_UPDATED",
                            actor_id=actor_id,
                            actor_name=actor_name,
                            from_status=status,
                            to_status=status,
                            changes={
                                "from": _assignment_history_items(
                                    current_assignments
                                ),
                                "to": _assignment_history_items(
                                    new_assignments
                                ),
                                "source": "import",
                            },
                        )
                else:
                    unchanged += 1
                continue

            current_assignments = _effective_assignments_for_row(db, existing)
            site_changes = _import_changed_fields(
                existing, values, _DAILY_SITE_FIELDS
            )
            locked_diffs: list[str] = []
            for field in _DAILY_IMPORT_LOCKED_CONTENT_FIELDS:
                new_value = values.get(field)
                if new_value is not None and existing[field] != new_value:
                    locked_diffs.append(field)
            imported_pair_names = [
                (
                    record["pairs"][number].get("resource"),
                    record["pairs"][number].get("worker"),
                )
                for number in record["pair_order"]
                if number in record["pairs"]
            ]
            if imported_pair_names:
                current_pair_names = [
                    (item["resource_name"], item["worker_name"])
                    for item in current_assignments
                ]
                if imported_pair_names != current_pair_names:
                    locked_diffs.append("assignments")
            if locked_diffs:
                locked_preserved += 1
                for field in locked_diffs:
                    warnings.append(
                        _import_warning(
                            record["sheet"],
                            record["row"],
                            field,
                            "locked_preserved",
                            "待审批或已批准的日需已锁定，导入差异未覆盖原值",
                        )
                    )
            if site_changes:
                updated += 1
                fields_to_set = {
                    field: values.get(field) for field in site_changes
                }
                _touch_need(
                    db,
                    need_id=need_id,
                    actor=actor_name,
                    fields=fields_to_set,
                )
                _append_history(
                    db,
                    need_id=need_id,
                    event_type="UPDATED",
                    actor_id=actor_id,
                    actor_name=actor_name,
                    from_status=status,
                    to_status=status,
                    changes={**site_changes, "source": "import"},
                )
            elif not locked_diffs:
                unchanged += 1

        write_audit_log(
            db,
            action_type=ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_IMPORTED,
            entity_type=_DAILY_NEED_ENTITY_TYPE,
            entity_id=0,
            user_id=actor_name,
            warehouse_id=warehouse_id,
            details={
                "warehouse_id": warehouse_id,
                "warehouse": warehouse_id,
                "file_name": file_name,
                "sheets": parsed["sheets_processed"],
                "rows_read": parsed["rows_read"],
                "created": created,
                "updated": updated,
                "unchanged": unchanged,
                "locked_preserved": locked_preserved,
                "assignments_updated": assignments_updated,
                "warnings": len(warnings),
            },
        )
        db.commit()
        return {
            "warehouse_id": warehouse_id,
            "file_name": file_name,
            "sheets_processed": parsed["sheets_processed"],
            "rows_read": parsed["rows_read"],
            "merged_rows": len(parsed["merged"]),
            "created": created,
            "updated": updated,
            "unchanged": unchanged,
            "locked_preserved": locked_preserved,
            "assignments_updated": assignments_updated,
            "warnings": warnings,
        }
    except Exception:
        db.rollback()
        raise

"""B221 company-wide prewarehouse manufacturer master data.

Manufacturers are a company-wide directory (no warehouse scope, no foreign
keys). This module only reads and writes ``shipyard_manufacturers`` and the
audit log; it never touches import supplier text, project bindings, OCR,
legacy vendors or any inventory/outbound table.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

from constants import (
    ACTION_SHIPYARD_PREWAREHOUSE_MANUFACTURER_CREATED,
    ACTION_SHIPYARD_PREWAREHOUSE_MANUFACTURER_UPDATED,
)
from services.audit_service import write_audit_log
from services.shipyard.errors import (
    PreWarehouseManufacturerConflictError,
    PreWarehouseManufacturerNotFoundError,
    PreWarehouseManufacturerValidationError,
)

ENTITY_TYPE = "shipyard_prewarehouse_manufacturer"
TABLE = "shipyard_manufacturers"
NAME_UNIQUE_INDEX = "uq_shipyard_manufacturers_name_lower"

_FIELD_MAX_LENGTHS = {
    "name": 255,
    "contact_name": 100,
    "phone": 50,
    "address": 500,
}
_OPTIONAL_FIELDS = ("contact_name", "phone", "address")
_ALLOWED_FIELDS = frozenset(
    {"name", "contact_name", "phone", "address", "is_active"}
)
_COLUMNS = (
    "manufacturer_id, name, contact_name, phone, address, is_active, "
    "created_at, updated_at"
)


def _invalid(
    field: str, message: str
) -> PreWarehouseManufacturerValidationError:
    return PreWarehouseManufacturerValidationError(message, {"field": field})


def _name_exists() -> PreWarehouseManufacturerConflictError:
    return PreWarehouseManufacturerConflictError(
        "厂家名称已存在（大小写不敏感，含已停用记录）",
        {"reason": "NAME_EXISTS"},
    )


def _not_found() -> PreWarehouseManufacturerNotFoundError:
    return PreWarehouseManufacturerNotFoundError("厂家档案不存在")


def _constraint_name(exc: IntegrityError) -> str | None:
    diagnostic = getattr(getattr(exc, "orig", None), "diag", None)
    return getattr(diagnostic, "constraint_name", None) if diagnostic else None


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.isoformat()
    return str(value)


def _payload(row: Any) -> dict[str, Any]:
    return {
        "manufacturer_id": str(row["manufacturer_id"]),
        "name": row["name"],
        "contact_name": row["contact_name"],
        "phone": row["phone"],
        "address": row["address"],
        "is_active": bool(row["is_active"]),
        "created_at": _iso(row["created_at"]),
        "updated_at": _iso(row["updated_at"]),
    }


def _required_text(value: Any, *, field: str, max_length: int) -> str:
    if not isinstance(value, str):
        raise _invalid(field, f"{field} 必须是字符串")
    if "\x00" in value:
        raise _invalid(field, f"{field} 不能包含 NUL 字符")
    cleaned = value.strip()
    if not cleaned:
        raise _invalid(field, f"{field} 不能为空或纯空白")
    if len(cleaned) > max_length:
        raise _invalid(field, f"{field} 最多 {max_length} 个字符")
    return cleaned


def _optional_text(value: Any, *, field: str, max_length: int) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise _invalid(field, f"{field} 必须是字符串或 null")
    if "\x00" in value:
        raise _invalid(field, f"{field} 不能包含 NUL 字符")
    cleaned = value.strip()
    if not cleaned:
        return None
    if len(cleaned) > max_length:
        raise _invalid(field, f"{field} 最多 {max_length} 个字符")
    return cleaned


def _reject_unknown_fields(payload: dict[str, Any]) -> None:
    unknown = sorted(set(payload) - _ALLOWED_FIELDS)
    if unknown:
        # Do not echo caller supplied text (or a potentially huge key) back.
        raise _invalid(unknown[0][:100], "请求体包含不接受的字段")


def normalize_payload(payload: Any, *, creating: bool) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise _invalid("body", "请求体必须是 JSON 对象")
    _reject_unknown_fields(payload)
    normalized: dict[str, Any] = {}
    if "name" in payload or creating:
        normalized["name"] = _required_text(
            payload.get("name"), field="name", max_length=_FIELD_MAX_LENGTHS["name"]
        )
    for field in _OPTIONAL_FIELDS:
        if field in payload or creating:
            normalized[field] = _optional_text(
                payload.get(field),
                field=field,
                max_length=_FIELD_MAX_LENGTHS[field],
            )
    if "is_active" in payload:
        if not isinstance(payload["is_active"], bool):
            raise _invalid("is_active", "is_active 必须是布尔值")
        normalized["is_active"] = payload["is_active"]
    elif creating:
        normalized["is_active"] = True
    if not creating and not normalized:
        raise _invalid(
            "body",
            "至少提供一个可修改字段：name、contact_name、phone、address、is_active",
        )
    return normalized


def normalize_include_inactive(raw: Any) -> bool:
    if raw is None:
        return False
    if not isinstance(raw, str):
        raise _invalid("include_inactive", "include_inactive 只接受 0/1/true/false")
    cleaned = raw.strip().lower()
    if cleaned in ("", "0", "false"):
        return False
    if cleaned in ("1", "true"):
        return True
    raise _invalid("include_inactive", "include_inactive 只接受 0/1/true/false")


def normalize_q(raw: Any) -> str | None:
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise _invalid("q", "q 必须是字符串")
    if "\x00" in raw:
        raise _invalid("q", "q 不能包含 NUL 字符")
    cleaned = raw.strip()
    if not cleaned:
        return None
    if len(cleaned) > 200:
        raise _invalid("q", "q 最多 200 个字符")
    return cleaned


def list_manufacturers(
    db,
    *,
    include_inactive_raw: Any = None,
    q_raw: Any = None,
) -> dict[str, Any]:
    include_inactive = normalize_include_inactive(include_inactive_raw)
    q = normalize_q(q_raw)
    sql = f"SELECT {_COLUMNS} FROM {TABLE}"  # noqa: S608 - fixed identifiers
    params: dict[str, Any] = {}
    where: list[str] = []
    if not include_inactive:
        where.append("is_active IS TRUE")
    if q is not None:
        params["q"] = q
        where.append(
            "("
            "STRPOS(LOWER(name), LOWER(:q)) > 0"
            " OR STRPOS(LOWER(COALESCE(contact_name, '')), LOWER(:q)) > 0"
            " OR STRPOS(LOWER(COALESCE(phone, '')), LOWER(:q)) > 0"
            " OR STRPOS(LOWER(COALESCE(address, '')), LOWER(:q)) > 0"
            ")"
        )
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY is_active DESC, lower(name) ASC, manufacturer_id ASC"
    rows = db.execute(text(sql), params).mappings().all()
    items = [_payload(row) for row in rows]
    return {"items": items, "total": len(items)}


def _rollback_quietly(db) -> None:
    try:
        db.rollback()
    except Exception:  # pragma: no cover - best effort cleanup, re-raise original
        pass


def create_manufacturer(db, *, payload: Any, actor: str) -> dict[str, Any]:
    normalized = normalize_payload(payload, creating=True)
    try:
        existing = db.execute(
            text(
                f"SELECT 1 FROM {TABLE} "  # noqa: S608 - fixed identifier
                "WHERE lower(name) = lower(:name)"
            ),
            {"name": normalized["name"]},
        ).fetchone()
        if existing is not None:
            raise _name_exists()
        row = db.execute(
            text(
                "INSERT INTO shipyard_manufacturers "
                "(name, contact_name, phone, address, is_active) "
                "VALUES (:name, :contact_name, :phone, :address, :is_active) "
                f"RETURNING {_COLUMNS}"  # noqa: S608 - fixed identifier
            ),
            normalized,
        ).mappings().one()
        result = _payload(row)
        write_audit_log(
            db,
            action_type=ACTION_SHIPYARD_PREWAREHOUSE_MANUFACTURER_CREATED,
            entity_type=ENTITY_TYPE,
            entity_id=0,
            user_id=actor,
            warehouse_id=None,
            details={
                "manufacturer_id": result["manufacturer_id"],
                "id": result["manufacturer_id"],
                "name": result["name"],
                "is_active": result["is_active"],
            },
        )
        db.commit()
        return result
    except PreWarehouseManufacturerConflictError:
        _rollback_quietly(db)
        raise
    except IntegrityError as exc:
        _rollback_quietly(db)
        if _constraint_name(exc) == NAME_UNIQUE_INDEX:
            raise _name_exists() from exc
        raise
    except Exception:
        _rollback_quietly(db)
        raise


def update_manufacturer(
    db, *, manufacturer_id: str, payload: Any, actor: str
) -> dict[str, Any]:
    try:
        row = db.execute(
            text(
                f"SELECT {_COLUMNS} FROM {TABLE} "  # noqa: S608 - fixed identifier
                "WHERE manufacturer_id = :manufacturer_id FOR UPDATE"
            ),
            {"manufacturer_id": manufacturer_id},
        ).mappings().one_or_none()
        if row is None:
            raise _not_found()
        normalized = normalize_payload(payload, creating=False)
        if "name" in normalized:
            duplicate = db.execute(
                text(
                    f"SELECT 1 FROM {TABLE} "  # noqa: S608 - fixed identifier
                    "WHERE lower(name) = lower(:name) "
                    "AND manufacturer_id <> :manufacturer_id"
                ),
                {
                    "name": normalized["name"],
                    "manufacturer_id": manufacturer_id,
                },
            ).fetchone()
            if duplicate is not None:
                raise _name_exists()
        params: dict[str, Any] = {"manufacturer_id": manufacturer_id}
        assignments: list[str] = []
        for field in ("name", *_OPTIONAL_FIELDS, "is_active"):
            if field in normalized:
                assignments.append(f"{field} = :{field}")
                params[field] = normalized[field]
        updated = db.execute(
            text(
                f"UPDATE {TABLE} SET "  # noqa: S608 - fixed identifiers
                + ", ".join(assignments)
                + ", updated_at = clock_timestamp() "
                "WHERE manufacturer_id = :manufacturer_id "
                f"RETURNING {_COLUMNS}"
            ),
            params,
        ).mappings().one()
        result = _payload(updated)
        write_audit_log(
            db,
            action_type=ACTION_SHIPYARD_PREWAREHOUSE_MANUFACTURER_UPDATED,
            entity_type=ENTITY_TYPE,
            entity_id=0,
            user_id=actor,
            warehouse_id=None,
            details={
                "manufacturer_id": result["manufacturer_id"],
                "id": result["manufacturer_id"],
                "name": result["name"],
                "is_active": result["is_active"],
            },
        )
        db.commit()
        return result
    except (
        PreWarehouseManufacturerNotFoundError,
        PreWarehouseManufacturerConflictError,
    ):
        _rollback_quietly(db)
        raise
    except IntegrityError as exc:
        _rollback_quietly(db)
        if _constraint_name(exc) == NAME_UNIQUE_INDEX:
            raise _name_exists() from exc
        raise
    except Exception:
        _rollback_quietly(db)
        raise

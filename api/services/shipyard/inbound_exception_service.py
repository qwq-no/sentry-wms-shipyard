"""New-flow inbound exception reads and non-inventory processing (B110)."""

from __future__ import annotations

from decimal import Decimal
from typing import Any

from sqlalchemy import text

from constants import (
    ACTION_SHIPYARD_INBOUND_EXCEPTION_PROCESSED,
    SHIPYARD_INBOUND_EXCEPTION_NO_TICKET,
    SHIPYARD_INBOUND_EXCEPTION_OPEN,
    SHIPYARD_INBOUND_EXCEPTION_OVER,
    SHIPYARD_INBOUND_EXCEPTION_PROCESSED,
    SHIPYARD_INBOUND_EXCEPTION_SHORTAGE,
    SHIPYARD_INBOUND_EXCEPTION_UNQUALIFIED,
    SHIPYARD_INBOUND_HANDLING_CLOSE,
    SHIPYARD_INBOUND_HANDLING_QUARANTINE,
    SHIPYARD_INBOUND_HANDLING_RETURN,
    SHIPYARD_INBOUND_HANDLING_SCRAP,
)
from services.audit_service import write_audit_log
from services.shipyard.errors import (
    InboundExceptionNotFoundError,
    InboundExceptionStateError,
    InvalidWarehouseError,
    ShipyardValidationError,
)

_DEFAULT_LIMIT = 50
_MAX_LIMIT = 200
_QUANTUM = Decimal("0.001")

EXCEPTION_STATUSES = (
    SHIPYARD_INBOUND_EXCEPTION_OPEN,
    SHIPYARD_INBOUND_EXCEPTION_PROCESSED,
)
EXCEPTION_TYPES = (
    SHIPYARD_INBOUND_EXCEPTION_SHORTAGE,
    SHIPYARD_INBOUND_EXCEPTION_OVER,
    SHIPYARD_INBOUND_EXCEPTION_UNQUALIFIED,
    SHIPYARD_INBOUND_EXCEPTION_NO_TICKET,
)

HANDLING_METHODS_BY_TYPE = {
    SHIPYARD_INBOUND_EXCEPTION_UNQUALIFIED: (
        SHIPYARD_INBOUND_HANDLING_QUARANTINE,
        SHIPYARD_INBOUND_HANDLING_RETURN,
        SHIPYARD_INBOUND_HANDLING_SCRAP,
    ),
    SHIPYARD_INBOUND_EXCEPTION_OVER: (
        SHIPYARD_INBOUND_HANDLING_RETURN,
        SHIPYARD_INBOUND_HANDLING_SCRAP,
    ),
    SHIPYARD_INBOUND_EXCEPTION_NO_TICKET: (
        SHIPYARD_INBOUND_HANDLING_RETURN,
        SHIPYARD_INBOUND_HANDLING_SCRAP,
    ),
    SHIPYARD_INBOUND_EXCEPTION_SHORTAGE: (
        SHIPYARD_INBOUND_HANDLING_CLOSE,
    ),
}

_EXCEPTION_SELECT = """
    SELECT e.exception_id, e.batch_id, e.warehouse_id, e.exception_type,
           e.ticket_id, e.scan_pallet_id, e.no_ticket_group_id,
           e.tag_suffix, e.actual_quantity, e.quantity, e.quality_status,
           e.location_bin_id, e.location_path_snapshot,
           e.status, e.handling_method, e.note, e.created_by, e.created_at,
           e.processed_by, e.processed_at, e.updated_at, e.audit_log_id,
           b.source AS batch_source, b.delivery_note_no, b.arrival_date,
           s.status AS scan_status,
           ph.photo_id, ph.file_name AS photo_file_name,
           ph.content_type AS photo_content_type,
           ph.file_size AS photo_file_size,
           t.ticket_no, t.expected_tag_suffixes,
           l.ship_no, l.engineering_no, l.production_drawing_no,
           l.manufacturer_name, l.material_code, l.item_name, l.item_spec,
           m.manifest_id, m.manifest_no
      FROM shipyard_inbound_exceptions e
      JOIN shipyard_receipt_batches b ON b.batch_id = e.batch_id
      LEFT JOIN shipyard_inbound_scan_pallets s
        ON s.scan_id = e.scan_pallet_id
      LEFT JOIN shipyard_photos ph ON ph.photo_id = s.photo_id
      LEFT JOIN shipyard_cargo_tickets t ON t.ticket_id = e.ticket_id
      LEFT JOIN shipyard_inbound_lines l ON l.line_id = t.inbound_line_id
      LEFT JOIN shipyard_inbound_manifests m
        ON m.manifest_id = l.manifest_id
"""


def _decimal_text(value: Any) -> str:
    if value is None:
        return "0.000"
    return format(Decimal(str(value)).quantize(_QUANTUM), ".3f")


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    return value.isoformat() if hasattr(value, "isoformat") else str(value)


def _warehouse_exists(db, warehouse_id: int) -> bool:
    row = db.execute(
        text(
            """
            SELECT 1
              FROM warehouses
             WHERE warehouse_id = :warehouse_id
               AND is_active = TRUE
            """
        ),
        {"warehouse_id": warehouse_id},
    ).fetchone()
    return row is not None


def _payload(row) -> dict[str, Any]:
    values = dict(row._mapping)
    photo_id = values["photo_id"]
    return {
        "exception_id": str(values["exception_id"]),
        "batch_id": str(values["batch_id"]),
        "warehouse_id": values["warehouse_id"],
        "exception_type": values["exception_type"],
        "status": values["status"],
        "ticket_id": (
            str(values["ticket_id"]) if values["ticket_id"] else None
        ),
        "ticket_no": values["ticket_no"],
        "manifest_id": (
            str(values["manifest_id"]) if values["manifest_id"] else None
        ),
        "manifest_no": values["manifest_no"],
        "ship_no": values["ship_no"],
        "engineering_no": values["engineering_no"],
        "production_drawing_no": values["production_drawing_no"],
        "manufacturer_name": values["manufacturer_name"],
        "material_code": values["material_code"],
        "item_name": values["item_name"],
        "item_spec": values["item_spec"],
        "expected_tag_suffixes": list(values["expected_tag_suffixes"] or []),
        "batch_source": values["batch_source"],
        "delivery_note_no": values["delivery_note_no"],
        "arrival_date": _iso(values["arrival_date"]),
        "scan_pallet_id": (
            str(values["scan_pallet_id"]) if values["scan_pallet_id"] else None
        ),
        "scan_status": values["scan_status"],
        "no_ticket_group_id": (
            str(values["no_ticket_group_id"])
            if values["no_ticket_group_id"]
            else None
        ),
        "tag_suffix": values["tag_suffix"],
        "actual_quantity": values["actual_quantity"],
        "quantity": _decimal_text(values["quantity"]),
        "quality_status": values["quality_status"],
        "location_bin_id": values["location_bin_id"],
        "location_path": values["location_path_snapshot"],
        "handling_method": values["handling_method"],
        "allowed_handling_methods": list(
            HANDLING_METHODS_BY_TYPE.get(values["exception_type"], ())
        ),
        "note": values["note"],
        "created_by": values["created_by"],
        "created_at": _iso(values["created_at"]),
        "processed_by": values["processed_by"],
        "processed_at": _iso(values["processed_at"]),
        "updated_at": _iso(values["updated_at"]),
        "audit_log_id": values["audit_log_id"],
        "photo_id": str(photo_id) if photo_id else None,
        "photo_url": f"/api/shipyard/photos/{photo_id}" if photo_id else None,
        "photo_file_name": values["photo_file_name"],
        "photo_content_type": values["photo_content_type"],
        "photo_file_size": (
            int(values["photo_file_size"])
            if values["photo_file_size"] is not None
            else None
        ),
    }


def _load_row(db, *, exception_id: str, for_update: bool = False):
    lock = " FOR UPDATE OF e" if for_update else ""
    return db.execute(
        text(
            _EXCEPTION_SELECT
            + " WHERE e.exception_id = :exception_id"
            + lock
        ),
        {"exception_id": exception_id},
    ).fetchone()


def list_inbound_exceptions(
    db,
    *,
    warehouse_id: int,
    status: str | None = None,
    exception_type: str | None = None,
    limit: int = _DEFAULT_LIMIT,
    offset: int = 0,
) -> dict[str, Any]:
    """List new-flow inbound exceptions for one warehouse (read-only)."""

    if not _warehouse_exists(db, warehouse_id):
        raise InvalidWarehouseError(
            "仓库不存在或已停用",
            {"warehouse_id": warehouse_id},
        )
    clauses = ["e.warehouse_id = :warehouse_id"]
    params: dict[str, Any] = {"warehouse_id": warehouse_id}
    if status is not None:
        clauses.append("e.status = :status")
        params["status"] = status
    if exception_type is not None:
        clauses.append("e.exception_type = :exception_type")
        params["exception_type"] = exception_type
    where_sql = " AND ".join(clauses)
    total = db.execute(
        text(
            "SELECT COUNT(*)::int AS total"
            " FROM shipyard_inbound_exceptions e"
            f" WHERE {where_sql}"  # nosec B608 - clauses are fixed strings
        ),
        params,
    ).scalar_one()
    rows = db.execute(
        text(
            _EXCEPTION_SELECT
            + f" WHERE {where_sql}"  # nosec B608 - clauses are fixed strings
            + " ORDER BY e.created_at DESC, e.exception_id DESC"
            " LIMIT :limit OFFSET :offset"
        ),
        {**params, "limit": limit, "offset": offset},
    ).fetchall()
    return {
        "items": [_payload(row) for row in rows],
        "total": int(total),
        "limit": limit,
        "offset": offset,
    }


def get_inbound_exception(db, *, exception_id: str) -> dict[str, Any]:
    row = _load_row(db, exception_id=exception_id)
    if row is None:
        raise InboundExceptionNotFoundError("入库异常不存在")
    return _payload(row)


def process_inbound_exception(
    db,
    *,
    exception_id: str,
    handling_method: str,
    note: str,
    actor: str,
) -> dict[str, Any]:
    """Mark an OPEN exception PROCESSED without touching inventory or tickets."""

    cleaned_note = (note or "").strip()
    if not cleaned_note or len(cleaned_note) > 500:
        raise ShipyardValidationError(
            "备注必填且不超过 500 个字符",
            {"field": "note"},
        )
    row = _load_row(db, exception_id=exception_id, for_update=True)
    if row is None:
        raise InboundExceptionNotFoundError("入库异常不存在")
    current = dict(row._mapping)
    if current["status"] != SHIPYARD_INBOUND_EXCEPTION_OPEN:
        raise InboundExceptionStateError(
            "异常已处理，不能重复处置",
            {"exception_id": exception_id},
        )
    allowed = HANDLING_METHODS_BY_TYPE.get(current["exception_type"], ())
    if handling_method not in allowed:
        raise ShipyardValidationError(
            "处置方式不适用于该异常类型",
            {
                "exception_id": exception_id,
                "exception_type": current["exception_type"],
                "handling_method": handling_method,
                "allowed_handling_methods": list(allowed),
            },
        )
    db.execute(
        text(
            """
            UPDATE shipyard_inbound_exceptions
               SET status = :status,
                   handling_method = :handling_method,
                   note = :note,
                   processed_by = :processed_by,
                   processed_at = NOW(),
                   updated_at = NOW()
             WHERE exception_id = :exception_id
               AND status = :open_status
            """
        ),
        {
            "status": SHIPYARD_INBOUND_EXCEPTION_PROCESSED,
            "handling_method": handling_method,
            "note": cleaned_note,
            "processed_by": actor,
            "exception_id": exception_id,
            "open_status": SHIPYARD_INBOUND_EXCEPTION_OPEN,
        },
    )
    write_audit_log(
        db,
        action_type=ACTION_SHIPYARD_INBOUND_EXCEPTION_PROCESSED,
        entity_type="shipyard_inbound_exception",
        entity_id=0,
        user_id=actor,
        warehouse_id=int(current["warehouse_id"]),
        details={
            "exception_id": exception_id,
            "exception_type": current["exception_type"],
            "status_before": current["status"],
            "status_after": SHIPYARD_INBOUND_EXCEPTION_PROCESSED,
            "handling_method": handling_method,
            "note": cleaned_note,
            "batch_id": str(current["batch_id"]),
            "ticket_id": (
                str(current["ticket_id"]) if current["ticket_id"] else None
            ),
            "scan_pallet_id": (
                str(current["scan_pallet_id"])
                if current["scan_pallet_id"]
                else None
            ),
            "no_ticket_group_id": (
                str(current["no_ticket_group_id"])
                if current["no_ticket_group_id"]
                else None
            ),
        },
    )
    db.commit()
    return get_inbound_exception(db, exception_id=exception_id)

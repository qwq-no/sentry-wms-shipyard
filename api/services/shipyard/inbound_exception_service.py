"""New-flow inbound exception reads and non-inventory processing (B110)."""

from __future__ import annotations

import json
from decimal import Decimal
from typing import Any

from psycopg2.extras import Json
from sqlalchemy import text

from constants import (
    ACTION_SHIPYARD_INBOUND_EXCEPTION_PROCESSED,
    ACTION_SHIPYARD_INBOUND_EXCEPTION_UPDATED,
    SHIPYARD_INBOUND_ALLOCATION_NO_TICKET,
    SHIPYARD_INBOUND_ALLOCATION_NORMAL,
    SHIPYARD_INBOUND_EXCEPTION_NO_TICKET,
    SHIPYARD_INBOUND_EXCEPTION_OPEN,
    SHIPYARD_INBOUND_EXCEPTION_OVER,
    SHIPYARD_INBOUND_EXCEPTION_PROCESSED,
    SHIPYARD_INBOUND_EXCEPTION_SHORTAGE,
    SHIPYARD_INBOUND_EXCEPTION_UNQUALIFIED,
    SHIPYARD_INBOUND_HANDLING_ACCEPT_OVER,
    SHIPYARD_INBOUND_HANDLING_CLAIM_NO_TICKET,
    SHIPYARD_INBOUND_HANDLING_CLOSE,
    SHIPYARD_INBOUND_HANDLING_QUARANTINE,
    SHIPYARD_INBOUND_HANDLING_RECHECK_QUALIFIED,
    SHIPYARD_INBOUND_HANDLING_REPLENISHED,
    SHIPYARD_INBOUND_HANDLING_RETURN,
    SHIPYARD_INBOUND_HANDLING_SCRAP,
    SHIPYARD_INBOUND_SCAN_QUALIFIED,
    SHIPYARD_INBOUND_SCAN_SCANNED,
    SHIPYARD_INBOUND_SCAN_UNQUALIFIED,
    SHIPYARD_LEDGER_RECEIPT,
    SHIPYARD_MANIFEST_VOID,
    SHIPYARD_OUTBOUND_TASK_EXCEPTION,
    SHIPYARD_OUTBOUND_TASK_OUTBOUND,
    SHIPYARD_OUTBOUND_TASK_PENDING,
    SHIPYARD_PALLET_STORED,
    SHIPYARD_TICKET_IN_STOCK,
    SHIPYARD_TICKET_PARTIAL,
)
from services.audit_service import write_audit_log
from services.shipyard.errors import (
    InboundExceptionNotFoundError,
    InboundExceptionStateError,
    InboundScanStateError,
    InvalidWarehouseError,
    ShipyardValidationError,
    TicketNotFoundError,
    TicketStateError,
)
from services.shipyard.inbound_finalization_service import (
    _active_bin,
    _decimal,
    _ensure_ticket_assignable,
    _insert_exception,
    _load_batch,
    _load_ticket,
    _shortage_status_after_receipt,
)
from services.shipyard.inbound_registration_service import _location_path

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
        SHIPYARD_INBOUND_HANDLING_RECHECK_QUALIFIED,
    ),
    SHIPYARD_INBOUND_EXCEPTION_OVER: (
        SHIPYARD_INBOUND_HANDLING_RETURN,
        SHIPYARD_INBOUND_HANDLING_SCRAP,
        SHIPYARD_INBOUND_HANDLING_ACCEPT_OVER,
    ),
    SHIPYARD_INBOUND_EXCEPTION_NO_TICKET: (
        SHIPYARD_INBOUND_HANDLING_RETURN,
        SHIPYARD_INBOUND_HANDLING_SCRAP,
        SHIPYARD_INBOUND_HANDLING_CLAIM_NO_TICKET,
    ),
    SHIPYARD_INBOUND_EXCEPTION_SHORTAGE: (
        SHIPYARD_INBOUND_HANDLING_CLOSE,
    ),
}

STOCK_HANDLING_METHODS = {
    SHIPYARD_INBOUND_HANDLING_RECHECK_QUALIFIED,
    SHIPYARD_INBOUND_HANDLING_ACCEPT_OVER,
    SHIPYARD_INBOUND_HANDLING_CLAIM_NO_TICKET,
}
_ACTIVE_OUTBOUND_TASK_STATUSES = [
    SHIPYARD_OUTBOUND_TASK_PENDING,
    SHIPYARD_OUTBOUND_TASK_OUTBOUND,
    SHIPYARD_OUTBOUND_TASK_EXCEPTION,
]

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


def list_claim_targets(db, *, exception_id: str) -> dict[str, Any]:
    """Return same-warehouse/same-bin tickets that can accept a no-ticket scan."""

    row = _load_row(db, exception_id=exception_id)
    if row is None:
        raise InboundExceptionNotFoundError("入库异常不存在")
    current = dict(row._mapping)
    if current["exception_type"] != SHIPYARD_INBOUND_EXCEPTION_NO_TICKET:
        raise ShipyardValidationError(
            "只有无票异常可以查询认领候选票货",
            {
                "exception_id": exception_id,
                "exception_type": current["exception_type"],
            },
        )
    if current["scan_pallet_id"] is None:
        raise ShipyardValidationError(
            "异常未关联扫描托盘",
            {"exception_id": exception_id},
        )
    scan = _load_scan_for_action(
        db, scan_id=str(current["scan_pallet_id"]), for_update=False
    )
    if scan is None:
        raise ShipyardValidationError(
            "异常扫描托盘不存在",
            {"exception_id": exception_id},
        )
    result = {
        "exception_id": exception_id,
        "warehouse_id": int(current["warehouse_id"]),
        "bin_id": scan["physical_bin_id"],
        "tag_suffix": scan["tag_suffix"],
        "items": [],
        "total": 0,
    }
    if scan["physical_bin_id"] is None:
        return result
    rows = db.execute(
        text(
            """
            SELECT t.ticket_id, t.ticket_no, t.declared_quantity,
                   t.received_quantity, t.on_hand_quantity,
                   GREATEST(t.declared_quantity - t.received_quantity, 0)
                       AS shortage_quantity,
                   t.expected_tag_suffixes, t.status, t.shortage_status,
                   t.assigned_bin_id,
                   l.ship_no, l.engineering_no, l.production_drawing_no,
                   l.manufacturer_name, l.material_code, l.item_name,
                   l.item_spec, m.manifest_id, m.manifest_no,
                   b.bin_code, z.zone_code,
                   ARRAY(
                       SELECT p.tag_suffix
                         FROM shipyard_pallet_units p
                        WHERE p.ticket_id = t.ticket_id
                          AND p.tag_suffix IS NOT NULL
                        ORDER BY p.tag_suffix
                   ) AS existing_tag_suffixes
              FROM shipyard_cargo_tickets t
              JOIN shipyard_inbound_lines l ON l.line_id = t.inbound_line_id
              JOIN shipyard_inbound_manifests m
                ON m.manifest_id = l.manifest_id
              JOIN bins b ON b.bin_id = t.assigned_bin_id
              JOIN zones z ON z.zone_id = b.zone_id
             WHERE m.warehouse_id = :warehouse_id
               AND m.status <> :void_status
               AND t.assigned_bin_id = :bin_id
               AND t.status NOT IN (
                   'CANCELLED', 'QUARANTINED', 'ALLOCATED', 'OUTBOUND'
               )
               AND t.split_from_ticket_id IS NULL
               AND NOT EXISTS (
                   SELECT 1
                     FROM shipyard_outbound_tasks ot
                    WHERE ot.ticket_id = t.ticket_id
                      AND ot.status IN ('PENDING', 'OUTBOUND', 'EXCEPTION')
               )
               AND NOT EXISTS (
                   SELECT 1
                     FROM shipyard_pallet_units p
                    WHERE p.ticket_id = t.ticket_id
                      AND COALESCE(p.tag_suffix, '')
                          = COALESCE(:tag_suffix, '')
               )
             ORDER BY t.created_at DESC, t.ticket_no, t.ticket_id
            """
        ),
        {
            "warehouse_id": int(current["warehouse_id"]),
            "void_status": SHIPYARD_MANIFEST_VOID,
            "bin_id": int(scan["physical_bin_id"]),
            "tag_suffix": scan["tag_suffix"],
        },
    ).fetchall()
    items = []
    for item in rows:
        values = dict(item._mapping)
        items.append(
            {
                "ticket_id": str(values["ticket_id"]),
                "ticket_no": values["ticket_no"],
                "manifest_id": str(values["manifest_id"]),
                "manifest_no": values["manifest_no"],
                "warehouse_id": int(current["warehouse_id"]),
                "manufacturer_name": values["manufacturer_name"],
                "ship_no": values["ship_no"],
                "engineering_no": values["engineering_no"],
                "production_drawing_no": values["production_drawing_no"],
                "material_code": values["material_code"],
                "item_name": values["item_name"],
                "item_spec": values["item_spec"],
                "declared_quantity": _decimal_text(
                    values["declared_quantity"]
                ),
                "received_quantity": _decimal_text(
                    values["received_quantity"]
                ),
                "on_hand_quantity": _decimal_text(values["on_hand_quantity"]),
                "shortage_quantity": _decimal_text(
                    values["shortage_quantity"]
                ),
                "status": values["status"],
                "shortage_status": values["shortage_status"],
                "assigned_bin_id": values["assigned_bin_id"],
                "zone_code": values["zone_code"],
                "bin_code": values["bin_code"],
                "location_path": _location_path(
                    values["zone_code"], values["bin_code"]
                ),
                "expected_tag_suffixes": list(
                    values["expected_tag_suffixes"] or []
                ),
                "existing_tag_suffixes": list(
                    values["existing_tag_suffixes"] or []
                ),
            }
        )
    result["items"] = items
    result["total"] = len(items)
    return result


def _load_scan_for_action(
    db, *, scan_id: str, for_update: bool = True
):
    lock = " FOR UPDATE OF s" if for_update else ""
    row = db.execute(
        text(
            """
            SELECT s.scan_id, s.batch_id, s.warehouse_id, s.ticket_id,
                   s.allocation_type, s.tag_suffix, s.actual_quantity,
                   s.quality_status, s.quality_reason, s.photo_id,
                   s.recognition_id, s.status, s.physical_bin_id,
                   r.fields AS recognition_fields
              FROM shipyard_inbound_scan_pallets s
              JOIN shipyard_label_recognitions r
                ON r.recognition_id = s.recognition_id
             WHERE s.scan_id = :scan_id
            """
            + lock
        ),
        {"scan_id": scan_id},
    ).fetchone()
    return dict(row._mapping) if row is not None else None


def _scan_has_formal_pallet(db, *, scan_id: str) -> bool:
    row = db.execute(
        text(
            """
            SELECT 1
              FROM shipyard_pallet_units
             WHERE scan_pallet_id = :scan_id
             LIMIT 1
            """
        ),
        {"scan_id": scan_id},
    ).fetchone()
    return row is not None


def _active_outbound_task(db, *, ticket_id: str):
    return db.execute(
        text(
            """
            SELECT task_id, status
              FROM shipyard_outbound_tasks
             WHERE ticket_id = :ticket_id
               AND status = ANY(:statuses)
             LIMIT 1
            """
        ),
        {"ticket_id": ticket_id, "statuses": _ACTIVE_OUTBOUND_TASK_STATUSES},
    ).fetchone()


def _ensure_ticket_receivable(
    db,
    *,
    ticket: dict[str, Any],
    scan: dict[str, Any],
    exception: dict[str, Any],
):
    if int(ticket["warehouse_id"]) != int(exception["warehouse_id"]):
        raise ShipyardValidationError(
            "目标票货不属于当前仓库",
            {"ticket_id": str(ticket["ticket_id"])},
        )
    manifest_status = db.execute(
        text(
            """
            SELECT status
              FROM shipyard_inbound_manifests
             WHERE manifest_id = :manifest_id
            """
        ),
        {"manifest_id": str(ticket["manifest_id"])},
    ).scalar_one_or_none()
    if manifest_status == SHIPYARD_MANIFEST_VOID:
        raise ShipyardValidationError(
            "目标票货所属入库清单已作废",
            {"ticket_id": str(ticket["ticket_id"])},
        )
    _ensure_ticket_assignable(ticket)
    active_task = _active_outbound_task(db, ticket_id=str(ticket["ticket_id"]))
    if active_task is not None:
        raise TicketStateError(
            "目标票货存在活跃出库任务，不能入库",
            {
                "ticket_id": str(ticket["ticket_id"]),
                "task_id": str(active_task.task_id),
                "task_status": active_task.status,
            },
        )
    if scan["physical_bin_id"] is None:
        raise ShipyardValidationError(
            "异常扫描缺少实际库位，不能入库",
            {
                "scan_pallet_id": str(scan["scan_id"]),
                "ticket_id": str(ticket["ticket_id"]),
            },
        )
    if ticket["assigned_bin_id"] is None:
        raise ShipyardValidationError(
            "目标票货未分配库位，不能入库",
            {"ticket_id": str(ticket["ticket_id"])},
        )
    if int(ticket["assigned_bin_id"]) != int(scan["physical_bin_id"]):
        raise ShipyardValidationError(
            "异常扫描库位与目标票货库位不一致",
            {
                "ticket_id": str(ticket["ticket_id"]),
                "assigned_bin_id": int(ticket["assigned_bin_id"]),
                "physical_bin_id": int(scan["physical_bin_id"]),
            },
        )
    return _active_bin(
        db,
        warehouse_id=int(exception["warehouse_id"]),
        bin_id=int(scan["physical_bin_id"]),
    )


def _scan_suffix_conflict(
    db, *, ticket_id: str, tag_suffix: str | None
) -> bool:
    row = db.execute(
        text(
            """
            SELECT 1
              FROM shipyard_pallet_units
             WHERE ticket_id = :ticket_id
               AND COALESCE(tag_suffix, '') = COALESCE(:tag_suffix, '')
             LIMIT 1
            """
        ),
        {"ticket_id": ticket_id, "tag_suffix": tag_suffix},
    ).fetchone()
    return row is not None


def _align_shortage_after_stock(
    db,
    *,
    batch,
    ticket_id: str,
    shortage_quantity: Decimal,
    warehouse_id: int,
    bin_id: int,
    location_path: str,
    actor: str,
) -> None:
    if shortage_quantity > 0:
        existing = db.execute(
            text(
                """
                SELECT exception_id, quantity
                  FROM shipyard_inbound_exceptions
                 WHERE ticket_id = :ticket_id
                   AND exception_type = :exception_type
                   AND status = :status
                 ORDER BY created_at, exception_id
                 LIMIT 1
                 FOR UPDATE
                """
            ),
            {
                "ticket_id": ticket_id,
                "exception_type": SHIPYARD_INBOUND_EXCEPTION_SHORTAGE,
                "status": SHIPYARD_INBOUND_EXCEPTION_OPEN,
            },
        ).fetchone()
        if existing is not None:
            old_quantity = _decimal(existing.quantity)
            db.execute(
                text(
                    """
                    UPDATE shipyard_inbound_exceptions
                       SET quantity = :quantity,
                           location_bin_id = :location_bin_id,
                           location_path_snapshot = :location_path_snapshot,
                           updated_at = NOW()
                     WHERE exception_id = :exception_id
                    """
                ),
                {
                    "quantity": shortage_quantity,
                    "location_bin_id": bin_id,
                    "location_path_snapshot": location_path,
                    "exception_id": str(existing.exception_id),
                },
            )
            write_audit_log(
                db,
                action_type=ACTION_SHIPYARD_INBOUND_EXCEPTION_UPDATED,
                entity_type="shipyard_inbound_exception",
                entity_id=0,
                user_id=actor,
                warehouse_id=warehouse_id,
                details={
                    "exception_id": str(existing.exception_id),
                    "batch_id": str(batch.batch_id),
                    "ticket_id": ticket_id,
                    "exception_type": SHIPYARD_INBOUND_EXCEPTION_SHORTAGE,
                    "quantity_before": _decimal_text(old_quantity),
                    "quantity_after": _decimal_text(shortage_quantity),
                    "status": SHIPYARD_INBOUND_EXCEPTION_OPEN,
                },
            )
        else:
            _insert_exception(
                db,
                batch=batch,
                scan=None,
                exception_type=SHIPYARD_INBOUND_EXCEPTION_SHORTAGE,
                ticket_id=ticket_id,
                quantity=shortage_quantity,
                actual_quantity=None,
                quality_status=None,
                bin_id=bin_id,
                location_path=location_path,
                no_ticket_group_id=None,
                handling_method=None,
                note=None,
                actor=actor,
            )
        return

    open_shortages = db.execute(
        text(
            """
            SELECT exception_id
              FROM shipyard_inbound_exceptions
             WHERE ticket_id = :ticket_id
               AND exception_type = :exception_type
               AND status = :status
             ORDER BY created_at, exception_id
             FOR UPDATE
            """
        ),
        {
            "ticket_id": ticket_id,
            "exception_type": SHIPYARD_INBOUND_EXCEPTION_SHORTAGE,
            "status": SHIPYARD_INBOUND_EXCEPTION_OPEN,
        },
    ).fetchall()
    for row in open_shortages:
        db.execute(
            text(
                """
                UPDATE shipyard_inbound_exceptions
                   SET status = :processed,
                       handling_method = :handling_method,
                       processed_by = :processed_by,
                       processed_at = NOW(),
                       updated_at = NOW(),
                       note = COALESCE(note, '后续补收已关闭缺件')
                 WHERE exception_id = :exception_id
                """
            ),
            {
                "processed": SHIPYARD_INBOUND_EXCEPTION_PROCESSED,
                "handling_method": SHIPYARD_INBOUND_HANDLING_REPLENISHED,
                "processed_by": actor,
                "exception_id": str(row.exception_id),
            },
        )
        write_audit_log(
            db,
            action_type=ACTION_SHIPYARD_INBOUND_EXCEPTION_UPDATED,
            entity_type="shipyard_inbound_exception",
            entity_id=0,
            user_id=actor,
            warehouse_id=warehouse_id,
            details={
                "exception_id": str(row.exception_id),
                "batch_id": str(batch.batch_id),
                "ticket_id": ticket_id,
                "exception_type": SHIPYARD_INBOUND_EXCEPTION_SHORTAGE,
                "status_before": SHIPYARD_INBOUND_EXCEPTION_OPEN,
                "status_after": SHIPYARD_INBOUND_EXCEPTION_PROCESSED,
                "handling_method": SHIPYARD_INBOUND_HANDLING_REPLENISHED,
            },
        )


def _process_stock_action(
    db,
    *,
    current: dict[str, Any],
    handling_method: str,
    note: str,
    actor: str,
    target_ticket_id: str | None,
) -> dict[str, Any]:
    exception_id = str(current["exception_id"])
    warehouse_id = int(current["warehouse_id"])
    if handling_method == SHIPYARD_INBOUND_HANDLING_CLAIM_NO_TICKET:
        if not target_ticket_id:
            raise ShipyardValidationError(
                "无票认领必须指定目标票货 ticket_id",
                {"exception_id": exception_id},
            )
        resolved_ticket_id = str(target_ticket_id)
    else:
        if target_ticket_id is not None:
            raise ShipyardValidationError(
                "只有无票认领可以指定目标票货 ticket_id",
                {"exception_id": exception_id},
            )
        if current["ticket_id"] is None:
            raise ShipyardValidationError(
                "异常未关联票货，不能执行库存接收",
                {"exception_id": exception_id},
            )
        resolved_ticket_id = str(current["ticket_id"])

    if current["scan_pallet_id"] is None:
        raise ShipyardValidationError(
            "异常未关联扫描托盘，不能执行库存接收",
            {"exception_id": exception_id},
        )
    scan = _load_scan_for_action(
        db, scan_id=str(current["scan_pallet_id"])
    )
    if scan is None:
        raise ShipyardValidationError(
            "异常扫描托盘不存在",
            {"exception_id": exception_id},
        )
    if scan["status"] != SHIPYARD_INBOUND_SCAN_SCANNED:
        raise InboundScanStateError(
            "扫描托盘已作废，不能执行库存接收",
            {
                "exception_id": exception_id,
                "scan_pallet_id": str(scan["scan_id"]),
                "status": scan["status"],
            },
        )
    if int(scan["warehouse_id"]) != warehouse_id:
        raise ShipyardValidationError(
            "异常扫描托盘不属于当前仓库",
            {
                "exception_id": exception_id,
                "scan_pallet_id": str(scan["scan_id"]),
            },
        )
    if _scan_has_formal_pallet(db, scan_id=str(scan["scan_id"])):
        raise InboundScanStateError(
            "扫描托盘已关联正式托盘，不能重复入库",
            {
                "exception_id": exception_id,
                "scan_pallet_id": str(scan["scan_id"]),
            },
        )

    if handling_method == SHIPYARD_INBOUND_HANDLING_RECHECK_QUALIFIED:
        if scan["quality_status"] != SHIPYARD_INBOUND_SCAN_UNQUALIFIED:
            raise ShipyardValidationError(
                "复检转合格要求扫描当前为 UNQUALIFIED",
                {
                    "scan_pallet_id": str(scan["scan_id"]),
                    "quality_status": scan["quality_status"],
                },
            )
    elif handling_method == SHIPYARD_INBOUND_HANDLING_ACCEPT_OVER:
        if scan["quality_status"] != SHIPYARD_INBOUND_SCAN_QUALIFIED:
            raise ShipyardValidationError(
                "超收入库要求扫描质量为 QUALIFIED",
                {
                    "scan_pallet_id": str(scan["scan_id"]),
                    "quality_status": scan["quality_status"],
                },
            )
    else:
        if scan["quality_status"] != SHIPYARD_INBOUND_SCAN_QUALIFIED:
            raise ShipyardValidationError(
                "无票认领要求扫描质量为 QUALIFIED",
                {
                    "scan_pallet_id": str(scan["scan_id"]),
                    "quality_status": scan["quality_status"],
                },
            )
        if (
            scan["allocation_type"] != SHIPYARD_INBOUND_ALLOCATION_NO_TICKET
            or scan["ticket_id"] is not None
        ):
            raise ShipyardValidationError(
                "无票认领要求扫描为 NO_TICKET 且未关联票货",
                {
                    "scan_pallet_id": str(scan["scan_id"]),
                    "allocation_type": scan["allocation_type"],
                },
            )

    if handling_method != SHIPYARD_INBOUND_HANDLING_CLAIM_NO_TICKET:
        scan_ticket_id = (
            str(scan["ticket_id"]) if scan["ticket_id"] is not None else None
        )
        if scan_ticket_id != resolved_ticket_id:
            raise ShipyardValidationError(
                "异常扫描与目标票货不一致",
                {
                    "scan_pallet_id": str(scan["scan_id"]),
                    "scan_ticket_id": scan_ticket_id,
                    "ticket_id": resolved_ticket_id,
                },
            )

    ticket = _load_ticket(
        db, ticket_id=resolved_ticket_id, for_update=True
    )
    if ticket is None:
        raise TicketNotFoundError("目标票货不存在")
    bin_row = _ensure_ticket_receivable(
        db,
        ticket=ticket,
        scan=scan,
        exception=current,
    )
    tag_suffix = scan["tag_suffix"]
    if _scan_suffix_conflict(
        db, ticket_id=resolved_ticket_id, tag_suffix=tag_suffix
    ):
        raise ShipyardValidationError(
            "正式托盘后缀与目标票货已有托盘冲突",
            {
                "ticket_id": resolved_ticket_id,
                "tag_suffixes": [tag_suffix],
            },
        )

    batch = _load_batch(db, batch_id=str(current["batch_id"]))
    quantity = Decimal(int(scan["actual_quantity"]))
    previous_received = _decimal(ticket["received_quantity"])
    previous_on_hand = _decimal(ticket["on_hand_quantity"])
    declared = _decimal(ticket["declared_quantity"])
    new_received = previous_received + quantity
    new_on_hand = previous_on_hand + quantity
    shortage_quantity = max(declared - new_received, Decimal("0"))
    ticket_status = (
        SHIPYARD_TICKET_IN_STOCK
        if new_received >= declared
        else SHIPYARD_TICKET_PARTIAL
    )
    shortage_status = _shortage_status_after_receipt(
        current_status=ticket["shortage_status"],
        previous_received=previous_received,
        new_received=new_received,
        declared_quantity=declared,
    )
    bin_id = int(scan["physical_bin_id"])
    location_path = _location_path(bin_row.zone_code, bin_row.bin_code)
    scan_quality_before = scan["quality_status"]
    scan_quality_after = scan_quality_before
    scan_ticket_before = (
        str(scan["ticket_id"]) if scan["ticket_id"] is not None else None
    )
    scan_ticket_after = scan_ticket_before
    scan_allocation_before = scan["allocation_type"]
    scan_allocation_after = scan_allocation_before

    if handling_method == SHIPYARD_INBOUND_HANDLING_RECHECK_QUALIFIED:
        scan_quality_after = SHIPYARD_INBOUND_SCAN_QUALIFIED
        db.execute(
            text(
                """
                UPDATE shipyard_inbound_scan_pallets
                   SET quality_status = :quality_status
                 WHERE scan_id = :scan_id
                """
            ),
            {
                "quality_status": scan_quality_after,
                "scan_id": str(scan["scan_id"]),
            },
        )
    elif handling_method == SHIPYARD_INBOUND_HANDLING_CLAIM_NO_TICKET:
        scan_ticket_after = resolved_ticket_id
        scan_allocation_after = SHIPYARD_INBOUND_ALLOCATION_NORMAL
        db.execute(
            text(
                """
                UPDATE shipyard_inbound_scan_pallets
                   SET ticket_id = :ticket_id,
                       allocation_type = :allocation_type
                 WHERE scan_id = :scan_id
                """
            ),
            {
                "ticket_id": resolved_ticket_id,
                "allocation_type": scan_allocation_after,
                "scan_id": str(scan["scan_id"]),
            },
        )

    receipt_id = str(
        db.execute(
            text(
                """
                INSERT INTO shipyard_receipts
                    (ticket_id, idempotency_key,
                     previous_received_quantity, received_quantity,
                     balance_after, resulting_ticket_status,
                     bin_id, location_path_snapshot,
                     client_device_id, received_by)
                VALUES
                    (:ticket_id, :idempotency_key,
                     :previous_received_quantity, :received_quantity,
                     :balance_after, :resulting_ticket_status,
                     :bin_id, :location_path_snapshot,
                     :client_device_id, :received_by)
                RETURNING receipt_id
                """
            ),
            {
                "ticket_id": resolved_ticket_id,
                "idempotency_key": f"inbound-exception:{exception_id}",
                "previous_received_quantity": previous_received,
                "received_quantity": quantity,
                "balance_after": new_on_hand,
                "resulting_ticket_status": ticket_status,
                "bin_id": bin_id,
                "location_path_snapshot": location_path,
                "client_device_id": "INBOUND-EXCEPTION",
                "received_by": actor,
            },
        ).fetchone().receipt_id
    )
    ledger_id = db.execute(
        text(
            """
            INSERT INTO shipyard_stock_ledger
                (ticket_id, source_type, source_id, quantity_delta,
                 balance_after, warehouse_id, bin_id,
                 location_path_snapshot, actor)
            VALUES
                (:ticket_id, :source_type, :source_id, :quantity_delta,
                 :balance_after, :warehouse_id, :bin_id,
                 :location_path_snapshot, :actor)
            RETURNING ledger_id
            """
        ),
        {
            "ticket_id": resolved_ticket_id,
            "source_type": SHIPYARD_LEDGER_RECEIPT,
            "source_id": receipt_id,
            "quantity_delta": quantity,
            "balance_after": new_on_hand,
            "warehouse_id": warehouse_id,
            "bin_id": bin_id,
            "location_path_snapshot": location_path,
            "actor": actor,
        },
    ).scalar_one()
    raw_fields = scan.get("recognition_fields")
    if isinstance(raw_fields, str):
        label_fields = json.loads(raw_fields or "{}")
    else:
        label_fields = dict(raw_fields or {})
    pallet_id = str(
        db.execute(
            text(
                """
                INSERT INTO shipyard_pallet_units
                    (ticket_id, tag_suffix, factory_pallet_no,
                     installation_pallet_no, batch_no, label_fields,
                     status, received_by, received_at,
                     actual_quantity, scan_pallet_id)
                VALUES
                    (:ticket_id, :tag_suffix, :factory_pallet_no,
                     :installation_pallet_no, :batch_no,
                     :label_fields, :status, :received_by, NOW(),
                     :actual_quantity, :scan_pallet_id)
                RETURNING pallet_id
                """
            ),
            {
                "ticket_id": resolved_ticket_id,
                "tag_suffix": tag_suffix,
                "factory_pallet_no": label_fields.get("factory_pallet_no"),
                "installation_pallet_no": label_fields.get(
                    "installation_pallet_no"
                ),
                "batch_no": label_fields.get("batch_no"),
                "label_fields": Json(label_fields),
                "status": SHIPYARD_PALLET_STORED,
                "received_by": actor,
                "actual_quantity": int(scan["actual_quantity"]),
                "scan_pallet_id": str(scan["scan_id"]),
            },
        ).fetchone().pallet_id
    )
    db.execute(
        text(
            """
            INSERT INTO shipyard_receipt_pallets
                (receipt_id, pallet_id, tag_suffix)
            VALUES
                (:receipt_id, :pallet_id, :tag_suffix)
            """
        ),
        {
            "receipt_id": receipt_id,
            "pallet_id": pallet_id,
            "tag_suffix": tag_suffix,
        },
    )
    db.execute(
        text(
            """
            UPDATE shipyard_photos
               SET receipt_id = :receipt_id,
                   pallet_id = :pallet_id
             WHERE photo_id = :photo_id
            """
        ),
        {
            "receipt_id": receipt_id,
            "pallet_id": pallet_id,
            "photo_id": str(scan["photo_id"]),
        },
    )
    db.execute(
        text(
            """
            UPDATE shipyard_cargo_tickets
               SET received_quantity = :received_quantity,
                   on_hand_quantity = :on_hand_quantity,
                   status = :status,
                   shortage_status = :shortage_status,
                   assigned_bin_id = :assigned_bin_id,
                   location_path_snapshot = :location_path_snapshot,
                   updated_at = NOW()
             WHERE ticket_id = :ticket_id
            """
        ),
        {
            "ticket_id": resolved_ticket_id,
            "received_quantity": new_received,
            "on_hand_quantity": new_on_hand,
            "status": ticket_status,
            "shortage_status": shortage_status,
            "assigned_bin_id": bin_id,
            "location_path_snapshot": location_path,
        },
    )
    _align_shortage_after_stock(
        db,
        batch=batch,
        ticket_id=resolved_ticket_id,
        shortage_quantity=shortage_quantity,
        warehouse_id=warehouse_id,
        bin_id=bin_id,
        location_path=location_path,
        actor=actor,
    )
    updated_exception = db.execute(
        text(
            """
            UPDATE shipyard_inbound_exceptions
               SET status = :status,
                   handling_method = :handling_method,
                   note = :note,
                   ticket_id = :ticket_id,
                   processed_by = :processed_by,
                   processed_at = NOW(),
                   updated_at = NOW()
             WHERE exception_id = :exception_id
               AND status = :open_status
             RETURNING exception_id
            """
        ),
        {
            "status": SHIPYARD_INBOUND_EXCEPTION_PROCESSED,
            "handling_method": handling_method,
            "note": note,
            "ticket_id": resolved_ticket_id,
            "processed_by": actor,
            "exception_id": exception_id,
            "open_status": SHIPYARD_INBOUND_EXCEPTION_OPEN,
        },
    ).fetchone()
    if updated_exception is None:
        raise InboundExceptionStateError(
            "异常已处理，不能重复处置",
            {"exception_id": exception_id},
        )
    write_audit_log(
        db,
        action_type=ACTION_SHIPYARD_INBOUND_EXCEPTION_PROCESSED,
        entity_type="shipyard_inbound_exception",
        entity_id=0,
        user_id=actor,
        warehouse_id=warehouse_id,
        details={
            "exception_id": exception_id,
            "exception_type": current["exception_type"],
            "status_before": current["status"],
            "status_after": SHIPYARD_INBOUND_EXCEPTION_PROCESSED,
            "handling_method": handling_method,
            "note": note,
            "batch_id": str(current["batch_id"]),
            "ticket_id": resolved_ticket_id,
            "ticket_id_before": (
                str(current["ticket_id"])
                if current["ticket_id"] is not None
                else None
            ),
            "scan_pallet_id": str(scan["scan_id"]),
            "no_ticket_group_id": (
                str(current["no_ticket_group_id"])
                if current["no_ticket_group_id"] is not None
                else None
            ),
            "receipt_id": receipt_id,
            "pallet_id": pallet_id,
            "ledger_id": int(ledger_id),
            "quantity": _decimal_text(quantity),
            "ticket_received_before": _decimal_text(previous_received),
            "ticket_received_after": _decimal_text(new_received),
            "ticket_on_hand_before": _decimal_text(previous_on_hand),
            "ticket_on_hand_after": _decimal_text(new_on_hand),
            "ticket_status_before": ticket["status"],
            "ticket_status_after": ticket_status,
            "shortage_status_before": ticket["shortage_status"],
            "shortage_status_after": shortage_status,
            "scan_quality_before": scan_quality_before,
            "scan_quality_after": scan_quality_after,
            "scan_ticket_id_before": scan_ticket_before,
            "scan_ticket_id_after": scan_ticket_after,
            "scan_allocation_type_before": scan_allocation_before,
            "scan_allocation_type_after": scan_allocation_after,
        },
    )
    db.commit()
    return get_inbound_exception(db, exception_id=exception_id)


def process_inbound_exception(
    db,
    *,
    exception_id: str,
    handling_method: str,
    note: str,
    actor: str,
    target_ticket_id: str | None = None,
) -> dict[str, Any]:
    """Process an OPEN exception, optionally creating inbound stock."""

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
    if handling_method in STOCK_HANDLING_METHODS:
        return _process_stock_action(
            db,
            current=current,
            handling_method=handling_method,
            note=cleaned_note,
            actor=actor,
            target_ticket_id=target_ticket_id,
        )
    if target_ticket_id is not None:
        raise ShipyardValidationError(
            "只有无票认领可以指定目标票货 ticket_id",
            {"exception_id": exception_id},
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

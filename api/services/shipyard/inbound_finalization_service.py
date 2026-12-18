"""Inbound stage 2: allocation, exceptions and batch finalization (B103)."""

from __future__ import annotations

import json
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any

from psycopg2.extras import Json
from sqlalchemy import text

from constants import (
    ACTION_SHIPYARD_INBOUND_ASSIGNMENT_UPDATED,
    ACTION_SHIPYARD_INBOUND_BATCH_FINALIZED,
    ACTION_SHIPYARD_INBOUND_EXCEPTION_CREATED,
    ACTION_SHIPYARD_INBOUND_EXCEPTION_UPDATED,
    SHIPYARD_INBOUND_ALLOCATION_NO_TICKET,
    SHIPYARD_INBOUND_ALLOCATION_NORMAL,
    SHIPYARD_INBOUND_ALLOCATION_OVER,
    SHIPYARD_INBOUND_EXCEPTION_NO_TICKET,
    SHIPYARD_INBOUND_EXCEPTION_OPEN,
    SHIPYARD_INBOUND_EXCEPTION_OVER,
    SHIPYARD_INBOUND_EXCEPTION_PROCESSED,
    SHIPYARD_INBOUND_EXCEPTION_SHORTAGE,
    SHIPYARD_INBOUND_EXCEPTION_UNQUALIFIED,
    SHIPYARD_INBOUND_HANDLING_REPLENISHED,
    SHIPYARD_INBOUND_SCAN_QUALIFIED,
    SHIPYARD_INBOUND_SCAN_SCANNED,
    SHIPYARD_INBOUND_SCAN_UNQUALIFIED,
    SHIPYARD_INBOUND_SCAN_VOID,
    SHIPYARD_LEDGER_RECEIPT,
    SHIPYARD_PALLET_STORED,
    SHIPYARD_RECEIPT_BATCH_FINALIZED,
    SHIPYARD_RECEIPT_BATCH_OPEN,
    SHIPYARD_RECEIPT_BATCH_VOID,
    SHIPYARD_SHORTAGE_IN_TRANSIT,
    SHIPYARD_SHORTAGE_NONE,
    SHIPYARD_SHORTAGE_PARTIAL_REPLENISHMENT,
    SHIPYARD_SHORTAGE_PENDING_REPORT,
    SHIPYARD_SHORTAGE_REPLENISHED,
    SHIPYARD_SHORTAGE_REPORTED,
    SHIPYARD_TICKET_ALLOCATED,
    SHIPYARD_TICKET_CANCELLED,
    SHIPYARD_TICKET_EXCEPTION,
    SHIPYARD_TICKET_EXPECTED,
    SHIPYARD_TICKET_IN_STOCK,
    SHIPYARD_TICKET_OUTBOUND,
    SHIPYARD_TICKET_PARTIAL,
    SHIPYARD_TICKET_QUARANTINED,
)
from services.audit_service import write_audit_log
from services.shipyard.errors import (
    InboundBatchFinalizedError,
    InboundScanNotFoundError,
    InboundScanStateError,
    ReceiptBatchNotFoundError,
    ShipyardValidationError,
    TicketNotFoundError,
    TicketStateError,
)
from services.shipyard.inbound_registration_service import (
    _location_path,
    load_scan_payload,
)

_ALLOCATION_TYPES = {
    SHIPYARD_INBOUND_ALLOCATION_NORMAL,
    SHIPYARD_INBOUND_ALLOCATION_OVER,
    SHIPYARD_INBOUND_ALLOCATION_NO_TICKET,
}
_QUALITY_STATUSES = {
    SHIPYARD_INBOUND_SCAN_QUALIFIED,
    SHIPYARD_INBOUND_SCAN_UNQUALIFIED,
}
_BLOCKED_TICKET_STATUSES = {
    SHIPYARD_TICKET_ALLOCATED,
    SHIPYARD_TICKET_OUTBOUND,
    SHIPYARD_TICKET_CANCELLED,
    SHIPYARD_TICKET_QUARANTINED,
}
_EDITABLE_ASSIGNMENT_FIELDS = {
    "ticket_id", "allocation_type", "quality_status", "quality_reason",
    "actual_quantity", "physical_bin_id", "note", "change_reason",
}
_CANDIDATE_FIELDS = (
    "manufacturer_name", "ship_no", "engineering_no",
    "production_drawing_no", "material_code", "item_name", "item_spec",
)
_QUANTUM = Decimal("0.001")

_BATCH_SELECT = """
    SELECT b.batch_id, b.warehouse_id, b.manifest_id, b.source, b.status,
           b.delivery_note_no, b.arrival_date, b.created_by, b.created_at,
           b.finalized_at, b.finalized_by, b.finalization_result,
           m.manifest_no
      FROM shipyard_receipt_batches b
      LEFT JOIN shipyard_inbound_manifests m
        ON m.manifest_id = b.manifest_id
     WHERE b.batch_id = :batch_id
"""

_SCAN_SELECT = """
    SELECT s.scan_id, s.batch_id, s.warehouse_id, s.ticket_id,
           s.allocation_type, s.tag_suffix, s.actual_quantity,
           s.quality_status, s.quality_reason, s.quality_source,
           s.photo_id, s.recognition_id, s.status, s.note,
           s.scanned_by, s.scanned_at, s.physical_bin_id,
           r.fields AS recognition_fields,
           b.bin_code, z.zone_code, z.zone_name
      FROM shipyard_inbound_scan_pallets s
      JOIN shipyard_label_recognitions r
        ON r.recognition_id = s.recognition_id
      LEFT JOIN bins b ON b.bin_id = s.physical_bin_id
      LEFT JOIN zones z ON z.zone_id = b.zone_id
"""

_TICKET_SELECT = """
    SELECT t.ticket_id, t.ticket_no, t.inbound_line_id, t.declared_quantity,
           t.received_quantity, t.on_hand_quantity, t.expected_tag_suffixes,
           t.expected_pallet_count, t.assigned_bin_id,
           t.location_path_snapshot, t.status, t.shortage_status,
           t.split_from_ticket_id, t.part_index,
           l.ship_no, l.engineering_no, l.production_drawing_no,
           l.manufacturer_name, l.material_code, l.item_name, l.item_spec,
           m.manifest_id, m.warehouse_id
      FROM shipyard_cargo_tickets t
      JOIN shipyard_inbound_lines l ON l.line_id = t.inbound_line_id
      JOIN shipyard_inbound_manifests m ON m.manifest_id = l.manifest_id
     WHERE t.ticket_id = :ticket_id
"""


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.isoformat()
    return str(value)


def _decimal(value: Any) -> Decimal:
    if value is None:
        return Decimal("0")
    return Decimal(str(value))


def _decimal_text(value: Any) -> str:
    if value is None:
        return "0.000"
    return format(_decimal(value).quantize(_QUANTUM), ".3f")


def _load_batch(db, *, batch_id: str, for_update: bool = False):
    lock = " FOR UPDATE OF b" if for_update else ""
    row = db.execute(text(_BATCH_SELECT + lock), {"batch_id": batch_id}).fetchone()
    if row is None:
        raise ReceiptBatchNotFoundError("收货批次不存在")
    return row


def _load_scan(db, *, batch_id: str, scan_id: str, for_update: bool = False):
    lock = " FOR UPDATE OF s" if for_update else ""
    row = db.execute(
        text(
            _SCAN_SELECT
            + " WHERE s.scan_id = :scan_id AND s.batch_id = :batch_id"
            + lock
        ),
        {"scan_id": scan_id, "batch_id": batch_id},
    ).fetchone()
    return dict(row._mapping) if row is not None else None


def _load_scan_rows(db, *, batch_id: str, for_update: bool = False) -> list[dict[str, Any]]:
    lock = " FOR UPDATE OF s" if for_update else ""
    rows = db.execute(
        text(
            _SCAN_SELECT
            + " WHERE s.batch_id = :batch_id ORDER BY s.scanned_at, s.scan_id"
            + lock
        ),
        {"batch_id": batch_id},
    ).fetchall()
    return [dict(row._mapping) for row in rows]


def _load_ticket(db, *, ticket_id: str, for_update: bool = False):
    lock = " FOR UPDATE OF t" if for_update else ""
    row = db.execute(
        text(_TICKET_SELECT + lock),
        {"ticket_id": ticket_id},
    ).fetchone()
    return dict(row._mapping) if row is not None else None


def _validate_ticket_for_batch(batch, ticket: dict[str, Any]) -> None:
    if batch.manifest_id is None:
        raise ShipyardValidationError(
            "无票批次不能关联票货",
            {"ticket_id": str(ticket["ticket_id"])},
        )
    if str(ticket["manifest_id"]) != str(batch.manifest_id):
        raise ShipyardValidationError(
            "票货不属于当前批次的入库清单",
            {
                "ticket_id": str(ticket["ticket_id"]),
                "manifest_id": str(batch.manifest_id),
            },
        )
    if int(ticket["warehouse_id"]) != int(batch.warehouse_id):
        raise ShipyardValidationError(
            "票货不属于当前仓库",
            {"ticket_id": str(ticket["ticket_id"])},
        )


def _ensure_ticket_assignable(ticket: dict[str, Any]) -> None:
    if (
        ticket["status"] in _BLOCKED_TICKET_STATUSES
        or ticket["split_from_ticket_id"] is not None
    ):
        raise TicketStateError(
            "票货当前状态不允许入库分配/最终入账",
            {
                "ticket_id": str(ticket["ticket_id"]),
                "status": ticket["status"],
            },
        )


def _validate_ticket_reference(db, *, batch, ticket_id: str | None) -> dict[str, Any] | None:
    if ticket_id is None:
        return None
    ticket = _load_ticket(db, ticket_id=ticket_id)
    if ticket is None:
        raise TicketNotFoundError("票货不存在")
    _validate_ticket_for_batch(batch, ticket)
    _ensure_ticket_assignable(ticket)
    return ticket


def _active_bin(db, *, warehouse_id: int, bin_id: int | None):
    if bin_id is None:
        return None
    row = db.execute(
        text(
            """
            SELECT b.bin_id, b.bin_code, b.warehouse_id,
                   z.zone_code, z.zone_name
              FROM bins b
              JOIN zones z ON z.zone_id = b.zone_id
             WHERE b.bin_id = :bin_id
               AND b.warehouse_id = :warehouse_id
               AND COALESCE(b.is_active, TRUE) = TRUE
               AND COALESCE(z.is_active, TRUE) = TRUE
            """
        ),
        {"bin_id": bin_id, "warehouse_id": warehouse_id},
    ).fetchone()
    if row is None:
        raise ShipyardValidationError(
            "physical_bin_id 必须是当前仓库启用的库位",
            {"physical_bin_id": bin_id, "warehouse_id": warehouse_id},
        )
    return row


def _require_positive_int(value: Any, field: str) -> int:
    try:
        quantity = int(value)
    except (TypeError, ValueError):
        raise ShipyardValidationError(
            f"{field} 必须是正整数", {field: value}
        ) from None
    if quantity <= 0:
        raise ShipyardValidationError(
            f"{field} 必须是正整数", {field: value}
        )
    return quantity


def _normalize_quality(value: str | None) -> str:
    status = (value or "").strip().upper()
    if status not in _QUALITY_STATUSES:
        raise ShipyardValidationError(
            "quality_status 必须是 QUALIFIED 或 UNQUALIFIED",
            {"quality_status": value},
        )
    return status


def list_candidates(db, *, batch_id: str, scan_id: str | None = None) -> dict[str, Any]:
    """Return manifest tickets ranked by feature matches, never auto-picked."""

    batch = _load_batch(db, batch_id=batch_id)
    scan = None
    if scan_id is not None:
        scan = _load_scan(db, batch_id=batch_id, scan_id=scan_id)
        if scan is None:
            raise InboundScanNotFoundError("扫描记录不存在")
    if batch.manifest_id is None:
        return {
            "batch_id": str(batch.batch_id),
            "scan_id": str(scan["scan_id"]) if scan else None,
            "candidates": [],
            "total": 0,
        }

    rows = db.execute(
        text(
            """
            SELECT t.ticket_id, t.ticket_no, t.declared_quantity,
                   t.received_quantity, t.on_hand_quantity,
                   GREATEST(t.declared_quantity - t.received_quantity, 0)
                       AS shortage_quantity,
                   t.expected_tag_suffixes, t.status, t.shortage_status,
                   l.ship_no, l.engineering_no, l.production_drawing_no,
                   l.manufacturer_name, l.material_code,
                   l.item_name, l.item_spec
              FROM shipyard_cargo_tickets t
              JOIN shipyard_inbound_lines l ON l.line_id = t.inbound_line_id
              JOIN shipyard_inbound_manifests m
                ON m.manifest_id = l.manifest_id
             WHERE m.manifest_id = :manifest_id
               AND m.warehouse_id = :warehouse_id
             ORDER BY t.ticket_no, t.ticket_id
            """
        ),
        {
            "manifest_id": str(batch.manifest_id),
            "warehouse_id": int(batch.warehouse_id),
        },
    ).fetchall()
    scan_fields = dict(scan.get("recognition_fields") or {}) if scan else {}
    candidates: list[dict[str, Any]] = []
    for row in rows:
        matched: list[str] = []
        for field in _CANDIDATE_FIELDS:
            scan_value = str(scan_fields.get(field) or "").strip().casefold()
            ticket_value = str(row._mapping[field] or "").strip().casefold()
            if scan_value and ticket_value and scan_value == ticket_value:
                matched.append(field)
        candidates.append(
            {
                "ticket_id": str(row.ticket_id),
                "ticket_no": row.ticket_no,
                "ship_no": row.ship_no,
                "engineering_no": row.engineering_no,
                "production_drawing_no": row.production_drawing_no,
                "manufacturer_name": row.manufacturer_name,
                "material_code": row.material_code,
                "item_name": row.item_name,
                "item_spec": row.item_spec,
                "declared_quantity": _decimal_text(row.declared_quantity),
                "received_quantity": _decimal_text(row.received_quantity),
                "on_hand_quantity": _decimal_text(row.on_hand_quantity),
                "shortage_quantity": _decimal_text(row.shortage_quantity),
                "expected_tag_suffixes": list(row.expected_tag_suffixes or []),
                "status": row.status,
                "shortage_status": row.shortage_status,
                "match_fields": matched,
                "match_score": len(matched),
                "is_match": bool(matched),
            }
        )
    candidates.sort(
        key=lambda item: (
            -int(item["match_score"]),
            str(item["ticket_no"]),
            str(item["ticket_id"]),
        )
    )
    return {
        "batch_id": str(batch.batch_id),
        "scan_id": str(scan["scan_id"]) if scan else None,
        "candidates": candidates,
        "total": len(candidates),
    }


def assign_scan_pallet(
    db,
    *,
    batch_id: str,
    scan_id: str,
    changes: dict[str, Any],
    actor: str,
) -> dict[str, Any]:
    """Apply a stage 2 allocation/reclassification and audit old/new values."""

    batch = _load_batch(db, batch_id=batch_id, for_update=True)
    if batch.status == SHIPYARD_RECEIPT_BATCH_FINALIZED:
        raise InboundBatchFinalizedError(
            "收货批次已最终入账，不能修改分配",
            {"batch_id": batch_id, "status": batch.status},
        )
    if batch.status != SHIPYARD_RECEIPT_BATCH_OPEN:
        raise InboundScanStateError(
            "收货批次已作废，不能修改分配",
            {"batch_id": batch_id, "status": batch.status},
        )
    scan = _load_scan(db, batch_id=batch_id, scan_id=scan_id, for_update=True)
    if scan is None:
        raise InboundScanNotFoundError("扫描记录不存在")
    if scan["status"] != SHIPYARD_INBOUND_SCAN_SCANNED:
        raise InboundScanStateError(
            "扫描记录已作废，不能修改分配",
            {"scan_id": scan_id, "status": scan["status"]},
        )
    provided = {key for key in changes if key in _EDITABLE_ASSIGNMENT_FIELDS}
    if not provided:
        raise ShipyardValidationError("至少提供一个要修改的字段")

    old = {
        "ticket_id": str(scan["ticket_id"]) if scan["ticket_id"] else None,
        "allocation_type": scan["allocation_type"],
        "quality_status": scan["quality_status"],
        "quality_reason": scan["quality_reason"],
        "actual_quantity": int(scan["actual_quantity"]),
        "physical_bin_id": scan["physical_bin_id"],
        "note": scan["note"],
    }
    new = dict(old)
    if "allocation_type" in provided:
        allocation_type = changes["allocation_type"]
        if allocation_type not in _ALLOCATION_TYPES:
            raise ShipyardValidationError(
                "allocation_type 必须是 NORMAL、OVER 或 NO_TICKET",
                {"allocation_type": allocation_type},
            )
        new["allocation_type"] = allocation_type
    if "ticket_id" in provided:
        raw_ticket_id = changes["ticket_id"]
        new["ticket_id"] = str(raw_ticket_id) if raw_ticket_id else None

    if new["allocation_type"] == SHIPYARD_INBOUND_ALLOCATION_NO_TICKET:
        if "ticket_id" in provided and changes["ticket_id"] is not None:
            raise ShipyardValidationError(
                "NO_TICKET 分类不能指定票货",
                {"ticket_id": str(changes["ticket_id"])},
            )
        new["ticket_id"] = None
    elif new["allocation_type"] in (
        SHIPYARD_INBOUND_ALLOCATION_NORMAL,
        SHIPYARD_INBOUND_ALLOCATION_OVER,
    ):
        if new["ticket_id"] is None:
            raise ShipyardValidationError(
                "NORMAL/OVER 分类必须指定票货",
                {"allocation_type": new["allocation_type"]},
            )
    if new["ticket_id"] is not None:
        _validate_ticket_reference(db, batch=batch, ticket_id=new["ticket_id"])
    if "quality_status" in provided:
        new["quality_status"] = _normalize_quality(changes["quality_status"])
    if "quality_reason" in provided:
        reason = (changes["quality_reason"] or "").strip() or None
        if len(reason or "") > 500:
            raise ShipyardValidationError("quality_reason 不能超过 500 个字符")
        new["quality_reason"] = reason
    if "actual_quantity" in provided:
        new["actual_quantity"] = _require_positive_int(
            changes["actual_quantity"], "actual_quantity"
        )
    if "physical_bin_id" in provided:
        raw_bin = changes["physical_bin_id"]
        if raw_bin is not None:
            _active_bin(
                db,
                warehouse_id=int(batch.warehouse_id),
                bin_id=int(raw_bin),
            )
        new["physical_bin_id"] = raw_bin
    if "note" in provided:
        note = (changes["note"] or "").strip() or None
        if len(note or "") > 500:
            raise ShipyardValidationError("note 不能超过 500 个字符")
        new["note"] = note
    change_reason = None
    if "change_reason" in provided:
        change_reason = (changes["change_reason"] or "").strip() or None
        if len(change_reason or "") > 500:
            raise ShipyardValidationError("change_reason 不能超过 500 个字符")

    db.execute(
        text(
            """
            UPDATE shipyard_inbound_scan_pallets
               SET ticket_id = :ticket_id,
                   allocation_type = :allocation_type,
                   quality_status = :quality_status,
                   quality_reason = :quality_reason,
                   actual_quantity = :actual_quantity,
                   physical_bin_id = :physical_bin_id,
                   note = :note
             WHERE scan_id = :scan_id
               AND batch_id = :batch_id
            """
        ),
        {**new, "scan_id": scan_id, "batch_id": batch_id},
    )
    changed_fields = [key for key in old if old.get(key) != new.get(key)]
    write_audit_log(
        db,
        action_type=ACTION_SHIPYARD_INBOUND_ASSIGNMENT_UPDATED,
        entity_type="shipyard_inbound_scan_pallet",
        entity_id=0,
        user_id=actor,
        warehouse_id=int(batch.warehouse_id),
        details={
            "scan_id": scan_id,
            "batch_id": batch_id,
            "allocation_type_before": old["allocation_type"],
            "allocation_type_after": new["allocation_type"],
            "ticket_id_before": old["ticket_id"],
            "ticket_id_after": new["ticket_id"],
            "actual_quantity_before": old["actual_quantity"],
            "actual_quantity_after": new["actual_quantity"],
            "quality_status_before": old["quality_status"],
            "quality_status_after": new["quality_status"],
            "quality_reason_before": old["quality_reason"],
            "quality_reason_after": new["quality_reason"],
            "physical_bin_id_before": old["physical_bin_id"],
            "physical_bin_id_after": new["physical_bin_id"],
            "note_before": old["note"],
            "note_after": new["note"],
            "change_reason": change_reason,
            "changed_fields": changed_fields,
        },
    )
    db.commit()
    return {"scan_pallet": load_scan_payload(db, scan_id=scan_id)}


def _scan_outcome(scan: dict[str, Any]) -> str:
    allocation = scan["allocation_type"]
    if allocation == SHIPYARD_INBOUND_ALLOCATION_NO_TICKET:
        return SHIPYARD_INBOUND_EXCEPTION_NO_TICKET
    if scan["quality_status"] == SHIPYARD_INBOUND_SCAN_UNQUALIFIED:
        return SHIPYARD_INBOUND_EXCEPTION_UNQUALIFIED
    if allocation == SHIPYARD_INBOUND_ALLOCATION_OVER:
        return SHIPYARD_INBOUND_EXCEPTION_OVER
    return SHIPYARD_INBOUND_ALLOCATION_NORMAL


def _shortage_status_after_receipt(
    *,
    current_status: str,
    previous_received: Decimal,
    new_received: Decimal,
    declared_quantity: Decimal,
) -> str:
    if new_received >= declared_quantity:
        if previous_received == 0:
            return SHIPYARD_SHORTAGE_NONE
        return SHIPYARD_SHORTAGE_REPLENISHED
    if current_status in (
        SHIPYARD_SHORTAGE_REPORTED,
        SHIPYARD_SHORTAGE_IN_TRANSIT,
    ):
        return SHIPYARD_SHORTAGE_PARTIAL_REPLENISHMENT
    if current_status == SHIPYARD_SHORTAGE_PARTIAL_REPLENISHMENT:
        return current_status
    return SHIPYARD_SHORTAGE_PENDING_REPORT


def _insert_exception(
    db,
    *,
    batch,
    scan: dict[str, Any] | None,
    exception_type: str,
    ticket_id: str | None,
    quantity: Any,
    actual_quantity: int | None,
    quality_status: str | None,
    bin_id: int | None,
    location_path: str | None,
    no_ticket_group_id: str | None,
    handling_method: str | None,
    note: str | None,
    actor: str,
) -> str:
    row = db.execute(
        text(
            """
            INSERT INTO shipyard_inbound_exceptions
                (batch_id, warehouse_id, exception_type, ticket_id,
                 scan_pallet_id, no_ticket_group_id, tag_suffix,
                 actual_quantity, quantity, quality_status,
                 location_bin_id, location_path_snapshot, status,
                 handling_method, note, created_by)
            VALUES
                (:batch_id, :warehouse_id, :exception_type, :ticket_id,
                 :scan_pallet_id, :no_ticket_group_id, :tag_suffix,
                 :actual_quantity, :quantity, :quality_status,
                 :location_bin_id, :location_path_snapshot, :status,
                 :handling_method, :note, :created_by)
            RETURNING exception_id
            """
        ),
        {
            "batch_id": str(batch.batch_id),
            "warehouse_id": int(batch.warehouse_id),
            "exception_type": exception_type,
            "ticket_id": ticket_id,
            "scan_pallet_id": str(scan["scan_id"]) if scan else None,
            "no_ticket_group_id": no_ticket_group_id,
            "tag_suffix": scan["tag_suffix"] if scan else None,
            "actual_quantity": actual_quantity,
            "quantity": quantity,
            "quality_status": quality_status,
            "location_bin_id": bin_id,
            "location_path_snapshot": location_path,
            "status": SHIPYARD_INBOUND_EXCEPTION_OPEN,
            "handling_method": handling_method,
            "note": note,
            "created_by": actor,
        },
    ).fetchone()
    exception_id = str(row.exception_id)
    audit_id = write_audit_log(
        db,
        action_type=ACTION_SHIPYARD_INBOUND_EXCEPTION_CREATED,
        entity_type="shipyard_inbound_exception",
        entity_id=0,
        user_id=actor,
        warehouse_id=int(batch.warehouse_id),
        details={
            "exception_id": exception_id,
            "batch_id": str(batch.batch_id),
            "exception_type": exception_type,
            "ticket_id": ticket_id,
            "scan_pallet_id": str(scan["scan_id"]) if scan else None,
            "quantity": _decimal_text(quantity),
            "no_ticket_group_id": no_ticket_group_id,
        },
    )
    db.execute(
        text(
            """
            UPDATE shipyard_inbound_exceptions
               SET audit_log_id = :audit_log_id
             WHERE exception_id = :exception_id
            """
        ),
        {"audit_log_id": audit_id, "exception_id": exception_id},
    )
    return exception_id


def _exception_payload(row) -> dict[str, Any]:
    return {
        "exception_id": str(row.exception_id),
        "batch_id": str(row.batch_id),
        "warehouse_id": row.warehouse_id,
        "exception_type": row.exception_type,
        "status": row.status,
        "ticket_id": str(row.ticket_id) if row.ticket_id else None,
        "scan_pallet_id": (
            str(row.scan_pallet_id) if row.scan_pallet_id else None
        ),
        "no_ticket_group_id": (
            str(row.no_ticket_group_id) if row.no_ticket_group_id else None
        ),
        "tag_suffix": row.tag_suffix,
        "actual_quantity": row.actual_quantity,
        "quantity": _decimal_text(row.quantity),
        "quality_status": row.quality_status,
        "location_bin_id": row.location_bin_id,
        "location_path": row.location_path_snapshot,
        "handling_method": row.handling_method,
        "note": row.note,
        "created_by": row.created_by,
        "created_at": _iso(row.created_at),
        "processed_by": row.processed_by,
        "processed_at": _iso(row.processed_at),
        "audit_log_id": row.audit_log_id,
    }


def _load_exception(db, exception_id: str) -> dict[str, Any]:
    row = db.execute(
        text(
            """
            SELECT exception_id, batch_id, warehouse_id, exception_type,
                   status, ticket_id, scan_pallet_id, no_ticket_group_id,
                   tag_suffix, actual_quantity, quantity, quality_status,
                   location_bin_id, location_path_snapshot,
                   handling_method, note, created_by, created_at,
                   processed_by, processed_at, audit_log_id
              FROM shipyard_inbound_exceptions
             WHERE exception_id = :exception_id
            """
        ),
        {"exception_id": exception_id},
    ).fetchone()
    return _exception_payload(row)


def _load_ticket_result(db, ticket_id: str) -> dict[str, Any]:
    row = db.execute(
        text(
            """
            SELECT ticket_id, ticket_no, declared_quantity,
                   received_quantity, on_hand_quantity,
                   GREATEST(declared_quantity - received_quantity, 0)
                       AS shortage_quantity,
                   status, shortage_status, assigned_bin_id,
                   location_path_snapshot
              FROM shipyard_cargo_tickets
             WHERE ticket_id = :ticket_id
            """
        ),
        {"ticket_id": ticket_id},
    ).fetchone()
    return {
        "ticket_id": str(row.ticket_id),
        "ticket_no": row.ticket_no,
        "declared_quantity": _decimal_text(row.declared_quantity),
        "received_quantity": _decimal_text(row.received_quantity),
        "on_hand_quantity": _decimal_text(row.on_hand_quantity),
        "shortage_quantity": _decimal_text(row.shortage_quantity),
        "status": row.status,
        "shortage_status": row.shortage_status,
        "assigned_bin_id": row.assigned_bin_id,
        "location_path": row.location_path_snapshot,
    }


def _load_pallet_result(db, pallet_id: str) -> dict[str, Any]:
    row = db.execute(
        text(
            """
            SELECT p.pallet_id, p.ticket_id, p.tag_suffix,
                   p.actual_quantity, p.scan_pallet_id, p.status,
                   p.received_at, p.label_fields, rp.receipt_id
              FROM shipyard_pallet_units p
              LEFT JOIN shipyard_receipt_pallets rp
                ON rp.pallet_id = p.pallet_id
             WHERE p.pallet_id = :pallet_id
            """
        ),
        {"pallet_id": pallet_id},
    ).fetchone()
    return {
        "pallet_id": str(row.pallet_id),
        "ticket_id": str(row.ticket_id),
        "tag_suffix": row.tag_suffix,
        "actual_quantity": row.actual_quantity,
        "scan_pallet_id": (
            str(row.scan_pallet_id) if row.scan_pallet_id else None
        ),
        "status": row.status,
        "receipt_id": str(row.receipt_id) if row.receipt_id else None,
        "received_at": _iso(row.received_at),
        "label_fields": dict(row.label_fields or {}),
    }


def _load_receipt_result(db, receipt_id: str) -> dict[str, Any]:
    row = db.execute(
        text(
            """
            SELECT receipt_id, ticket_id, idempotency_key,
                   previous_received_quantity, received_quantity,
                   balance_after, resulting_ticket_status,
                   bin_id, location_path_snapshot, received_by,
                   received_at
              FROM shipyard_receipts
             WHERE receipt_id = :receipt_id
            """
        ),
        {"receipt_id": receipt_id},
    ).fetchone()
    return {
        "receipt_id": str(row.receipt_id),
        "ticket_id": str(row.ticket_id),
        "idempotency_key": row.idempotency_key,
        "previous_received_quantity": _decimal_text(
            row.previous_received_quantity
        ),
        "received_quantity": _decimal_text(row.received_quantity),
        "balance_after": _decimal_text(row.balance_after),
        "resulting_ticket_status": row.resulting_ticket_status,
        "bin_id": row.bin_id,
        "location_path": row.location_path_snapshot,
        "received_by": row.received_by,
        "received_at": _iso(row.received_at),
    }


def _batch_result_payload(batch, *, scan_count: int, finalized_at: str, actor: str) -> dict[str, Any]:
    return {
        "batch_id": str(batch.batch_id),
        "warehouse_id": int(batch.warehouse_id),
        "manifest_id": str(batch.manifest_id) if batch.manifest_id else None,
        "manifest_no": batch.manifest_no,
        "source": batch.source,
        "status": SHIPYARD_RECEIPT_BATCH_FINALIZED,
        "delivery_note_no": batch.delivery_note_no,
        "arrival_date": (
            batch.arrival_date.isoformat() if batch.arrival_date else None
        ),
        "created_by": batch.created_by,
        "created_at": _iso(batch.created_at),
        "scan_pallet_count": scan_count,
        "finalized": True,
        "finalized_at": finalized_at,
        "finalized_by": actor,
    }


def finalize_receipt_batch(db, *, batch_id: str, actor: str) -> dict[str, Any]:
    """Finalize a whole batch exactly once; repeated calls return the snapshot."""

    batch = _load_batch(db, batch_id=batch_id, for_update=True)
    if batch.status == SHIPYARD_RECEIPT_BATCH_FINALIZED:
        stored = batch.finalization_result
        if isinstance(stored, str):
            stored = json.loads(stored)
        if stored is not None:
            return stored
        raise InboundBatchFinalizedError(
            "收货批次已最终入账",
            {"batch_id": batch_id, "status": batch.status},
        )
    if batch.status == SHIPYARD_RECEIPT_BATCH_VOID:
        raise InboundScanStateError(
            "收货批次已作废，不能最终入账",
            {"batch_id": batch_id, "status": batch.status},
        )
    if batch.status != SHIPYARD_RECEIPT_BATCH_OPEN:
        raise InboundScanStateError(
            "收货批次状态不允许最终入账",
            {"batch_id": batch_id, "status": batch.status},
        )

    active_scans = [
        scan
        for scan in _load_scan_rows(db, batch_id=batch_id, for_update=True)
        if scan["status"] != SHIPYARD_INBOUND_SCAN_VOID
    ]
    if not active_scans:
        raise ShipyardValidationError(
            "批次没有可入账的扫描托盘",
            {"batch_id": batch_id},
        )
    unassigned = [
        str(scan["scan_id"])
        for scan in active_scans
        if scan["allocation_type"] is None
    ]
    if unassigned:
        raise ShipyardValidationError(
            "存在未分类/未归属的扫描托盘，不能最终入账",
            {"batch_id": batch_id, "scan_ids": unassigned},
        )

    ticket_ids: list[str] = []
    for scan in active_scans:
        allocation = scan["allocation_type"]
        if allocation not in _ALLOCATION_TYPES:
            raise ShipyardValidationError(
                "扫描托盘分类无效",
                {"scan_id": str(scan["scan_id"]), "allocation_type": allocation},
            )
        if allocation == SHIPYARD_INBOUND_ALLOCATION_NO_TICKET:
            if scan["ticket_id"] is not None:
                raise ShipyardValidationError(
                    "无票分类不能关联票货",
                    {"scan_id": str(scan["scan_id"])},
                )
        else:
            if scan["ticket_id"] is None:
                raise ShipyardValidationError(
                    "NORMAL/OVER 分类必须指定票货",
                    {"scan_id": str(scan["scan_id"])},
                )
            ticket_ids.append(str(scan["ticket_id"]))

    unique_ticket_ids = sorted(set(ticket_ids))
    tickets: dict[str, dict[str, Any]] = {}
    for ticket_id in unique_ticket_ids:
        ticket = _load_ticket(db, ticket_id=ticket_id, for_update=True)
        if ticket is None:
            raise TicketNotFoundError("票货不存在")
        _validate_ticket_for_batch(batch, ticket)
        _ensure_ticket_assignable(ticket)
        tickets[ticket_id] = ticket

    for scan in active_scans:
        scan["outcome"] = _scan_outcome(scan)

    scans_by_ticket: dict[str, list[dict[str, Any]]] = {
        ticket_id: [] for ticket_id in unique_ticket_ids
    }
    no_ticket_scans: list[dict[str, Any]] = []
    for scan in active_scans:
        if scan["outcome"] == SHIPYARD_INBOUND_EXCEPTION_NO_TICKET:
            no_ticket_scans.append(scan)
            continue
        scans_by_ticket[str(scan["ticket_id"])].append(scan)

    plans: dict[str, dict[str, Any]] = {}
    for ticket_id, ticket in tickets.items():
        ticket_scans = scans_by_ticket[ticket_id]
        normal_scans = [
            scan
            for scan in ticket_scans
            if scan["outcome"] == SHIPYARD_INBOUND_ALLOCATION_NORMAL
        ]
        exception_scans = [
            scan
            for scan in ticket_scans
            if scan["outcome"] != SHIPYARD_INBOUND_ALLOCATION_NORMAL
        ]
        normal_quantity = sum(int(scan["actual_quantity"]) for scan in normal_scans)
        declared = _decimal(ticket["declared_quantity"])
        previous_received = _decimal(ticket["received_quantity"])
        previous_on_hand = _decimal(ticket["on_hand_quantity"])
        remaining = declared - previous_received
        if Decimal(normal_quantity) > remaining:
            raise ShipyardValidationError(
                "合格实收超过票货剩余数量，整托不可拆；请标记超收",
                {
                    "ticket_id": ticket_id,
                    "ticket_no": ticket["ticket_no"],
                    "declared_quantity": _decimal_text(declared),
                    "received_quantity": _decimal_text(previous_received),
                    "remaining_quantity": _decimal_text(remaining),
                    "qualified_quantity": normal_quantity,
                },
            )

        normal_bin_id: int | None = None
        normal_location: str | None = None
        if normal_scans:
            suffix_keys = [scan["tag_suffix"] or "" for scan in normal_scans]
            if len(set(suffix_keys)) != len(suffix_keys):
                raise ShipyardValidationError(
                    "同一票货的合格托盘后缀不能重复",
                    {"ticket_id": ticket_id, "tag_suffixes": sorted(set(suffix_keys))},
                )
            existing_suffixes = {
                row.tag_suffix or ""
                for row in db.execute(
                    text(
                        "SELECT tag_suffix FROM shipyard_pallet_units"
                        " WHERE ticket_id = :ticket_id"
                    ),
                    {"ticket_id": ticket_id},
                ).fetchall()
            }
            conflicts = sorted(set(suffix_keys) & existing_suffixes)
            if conflicts:
                raise ShipyardValidationError(
                    "正式托盘后缀与票货已有托盘冲突",
                    {"ticket_id": ticket_id, "tag_suffixes": conflicts},
                )
            bins = {
                int(scan["physical_bin_id"])
                if scan["physical_bin_id"] is not None
                else int(ticket["assigned_bin_id"])
                for scan in normal_scans
            }
            if len(bins) > 1:
                raise ShipyardValidationError(
                    "同一票货的合格托盘必须使用同一实际库位",
                    {"ticket_id": ticket_id, "bin_ids": sorted(bins)},
                )
            normal_bin_id = next(iter(bins))
            bin_row = _active_bin(
                db,
                warehouse_id=int(batch.warehouse_id),
                bin_id=normal_bin_id,
            )
            normal_location = _location_path(bin_row.zone_code, bin_row.bin_code)
            if previous_on_hand > 0 and normal_bin_id != int(ticket["assigned_bin_id"]):
                raise ShipyardValidationError(
                    "已有库存的票货，合格托盘库位必须与票货当前库位一致",
                    {
                        "ticket_id": ticket_id,
                        "assigned_bin_id": int(ticket["assigned_bin_id"]),
                        "physical_bin_id": normal_bin_id,
                    },
                )

        new_received = previous_received + Decimal(normal_quantity)
        new_on_hand = previous_on_hand + Decimal(normal_quantity)
        shortage_quantity = max(declared - new_received, Decimal("0"))
        if normal_scans:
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
        else:
            ticket_status = ticket["status"]
            if exception_scans and ticket_status == SHIPYARD_TICKET_EXPECTED:
                ticket_status = SHIPYARD_TICKET_EXCEPTION
            shortage_status = ticket["shortage_status"]
            if shortage_quantity > 0 and shortage_status in (
                SHIPYARD_SHORTAGE_NONE,
                SHIPYARD_SHORTAGE_REPLENISHED,
            ):
                shortage_status = SHIPYARD_SHORTAGE_PENDING_REPORT

        plans[ticket_id] = {
            "ticket": ticket,
            "normal_scans": normal_scans,
            "exception_scans": exception_scans,
            "normal_quantity": normal_quantity,
            "declared": declared,
            "previous_received": previous_received,
            "previous_on_hand": previous_on_hand,
            "new_received": new_received,
            "new_on_hand": new_on_hand,
            "shortage_quantity": shortage_quantity,
            "normal_bin_id": normal_bin_id,
            "normal_location": normal_location,
            "ticket_status": ticket_status,
            "shortage_status": shortage_status,
        }

    exception_ids: list[str] = []
    pallet_ids: list[str] = []
    receipt_ids: list[str] = []
    finalized_at = datetime.now(timezone.utc).isoformat()
    idempotency_key = f"inbound-batch:{batch_id}"

    for ticket_id in sorted(
        unique_ticket_ids,
        key=lambda value: (str(tickets[value]["ticket_no"]), value),
    ):
        plan = plans[ticket_id]
        ticket = plan["ticket"]
        normal_scans = plan["normal_scans"]
        exception_scans = plan["exception_scans"]
        normal_quantity = plan["normal_quantity"]
        receipt_id: str | None = None
        if normal_quantity > 0:
            receipt_row = db.execute(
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
                    "ticket_id": ticket_id,
                    "idempotency_key": idempotency_key,
                    "previous_received_quantity": plan["previous_received"],
                    "received_quantity": normal_quantity,
                    "balance_after": plan["new_on_hand"],
                    "resulting_ticket_status": plan["ticket_status"],
                    "bin_id": plan["normal_bin_id"],
                    "location_path_snapshot": plan["normal_location"],
                    "client_device_id": "INBOUND-BATCH",
                    "received_by": actor,
                },
            ).fetchone()
            receipt_id = str(receipt_row.receipt_id)
            receipt_ids.append(receipt_id)
            db.execute(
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
                    """
                ),
                {
                    "ticket_id": ticket_id,
                    "source_type": SHIPYARD_LEDGER_RECEIPT,
                    "source_id": receipt_id,
                    "quantity_delta": normal_quantity,
                    "balance_after": plan["new_on_hand"],
                    "warehouse_id": int(batch.warehouse_id),
                    "bin_id": plan["normal_bin_id"],
                    "location_path_snapshot": plan["normal_location"],
                    "actor": actor,
                },
            )
            for scan in normal_scans:
                label_fields = dict(scan.get("recognition_fields") or {})
                pallet = db.execute(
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
                        "ticket_id": ticket_id,
                        "tag_suffix": scan["tag_suffix"],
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
                ).fetchone()
                pallet_id = str(pallet.pallet_id)
                pallet_ids.append(pallet_id)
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
                        "tag_suffix": scan["tag_suffix"],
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

        assigned_bin_id = int(ticket["assigned_bin_id"])
        assigned_location = ticket["location_path_snapshot"]
        if normal_quantity > 0 and plan["previous_on_hand"] == 0:
            assigned_bin_id = int(plan["normal_bin_id"])
            assigned_location = plan["normal_location"]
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
                "ticket_id": ticket_id,
                "received_quantity": plan["new_received"],
                "on_hand_quantity": plan["new_on_hand"],
                "status": plan["ticket_status"],
                "shortage_status": plan["shortage_status"],
                "assigned_bin_id": assigned_bin_id,
                "location_path_snapshot": assigned_location,
            },
        )

        for scan in exception_scans:
            scan_bin_id = (
                int(scan["physical_bin_id"])
                if scan["physical_bin_id"] is not None
                else assigned_bin_id
            )
            scan_bin = _active_bin(
                db,
                warehouse_id=int(batch.warehouse_id),
                bin_id=scan_bin_id,
            )
            exception_ids.append(
                _insert_exception(
                    db,
                    batch=batch,
                    scan=scan,
                    exception_type=scan["outcome"],
                    ticket_id=ticket_id,
                    quantity=int(scan["actual_quantity"]),
                    actual_quantity=int(scan["actual_quantity"]),
                    quality_status=scan["quality_status"],
                    bin_id=scan_bin_id,
                    location_path=_location_path(
                        scan_bin.zone_code, scan_bin.bin_code
                    ),
                    no_ticket_group_id=None,
                    handling_method=None,
                    note=scan["note"],
                    actor=actor,
                )
            )

        shortage_quantity = plan["shortage_quantity"]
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
                        "location_bin_id": assigned_bin_id,
                        "location_path_snapshot": assigned_location,
                        "exception_id": str(existing.exception_id),
                    },
                )
                write_audit_log(
                    db,
                    action_type=ACTION_SHIPYARD_INBOUND_EXCEPTION_UPDATED,
                    entity_type="shipyard_inbound_exception",
                    entity_id=0,
                    user_id=actor,
                    warehouse_id=int(batch.warehouse_id),
                    details={
                        "exception_id": str(existing.exception_id),
                        "batch_id": batch_id,
                        "ticket_id": ticket_id,
                        "exception_type": SHIPYARD_INBOUND_EXCEPTION_SHORTAGE,
                        "quantity_before": _decimal_text(old_quantity),
                        "quantity_after": _decimal_text(shortage_quantity),
                        "status": SHIPYARD_INBOUND_EXCEPTION_OPEN,
                    },
                )
                exception_ids.append(str(existing.exception_id))
            else:
                exception_ids.append(
                    _insert_exception(
                        db,
                        batch=batch,
                        scan=None,
                        exception_type=SHIPYARD_INBOUND_EXCEPTION_SHORTAGE,
                        ticket_id=ticket_id,
                        quantity=shortage_quantity,
                        actual_quantity=None,
                        quality_status=None,
                        bin_id=assigned_bin_id,
                        location_path=assigned_location,
                        no_ticket_group_id=None,
                        handling_method=None,
                        note=None,
                        actor=actor,
                    )
                )
        else:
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
                    warehouse_id=int(batch.warehouse_id),
                    details={
                        "exception_id": str(row.exception_id),
                        "batch_id": batch_id,
                        "ticket_id": ticket_id,
                        "exception_type": SHIPYARD_INBOUND_EXCEPTION_SHORTAGE,
                        "status_before": SHIPYARD_INBOUND_EXCEPTION_OPEN,
                        "status_after": SHIPYARD_INBOUND_EXCEPTION_PROCESSED,
                        "handling_method": SHIPYARD_INBOUND_HANDLING_REPLENISHED,
                    },
                )
                exception_ids.append(str(row.exception_id))

    no_ticket_group_id = str(batch.batch_id)
    for scan in no_ticket_scans:
        scan_bin_id = (
            int(scan["physical_bin_id"])
            if scan["physical_bin_id"] is not None
            else None
        )
        scan_location = None
        if scan_bin_id is not None:
            scan_bin = _active_bin(
                db,
                warehouse_id=int(batch.warehouse_id),
                bin_id=scan_bin_id,
            )
            scan_location = _location_path(scan_bin.zone_code, scan_bin.bin_code)
        exception_ids.append(
            _insert_exception(
                db,
                batch=batch,
                scan=scan,
                exception_type=SHIPYARD_INBOUND_EXCEPTION_NO_TICKET,
                ticket_id=None,
                quantity=int(scan["actual_quantity"]),
                actual_quantity=int(scan["actual_quantity"]),
                quality_status=scan["quality_status"],
                bin_id=scan_bin_id,
                location_path=scan_location,
                no_ticket_group_id=no_ticket_group_id,
                handling_method=None,
                note=scan["note"],
                actor=actor,
            )
        )

    ticket_results = [
        _load_ticket_result(db, ticket_id)
        for ticket_id in sorted(
            unique_ticket_ids,
            key=lambda value: (str(tickets[value]["ticket_no"]), value),
        )
    ]
    pallet_results = [_load_pallet_result(db, pallet_id) for pallet_id in pallet_ids]
    exception_results = [
        _load_exception(db, exception_id) for exception_id in exception_ids
    ]
    receipt_results = [
        _load_receipt_result(db, receipt_id) for receipt_id in receipt_ids
    ]
    result = {
        "batch": _batch_result_payload(
            batch,
            scan_count=len(active_scans),
            finalized_at=finalized_at,
            actor=actor,
        ),
        "tickets": ticket_results,
        "pallets": pallet_results,
        "exceptions": exception_results,
        "receipts": receipt_results,
    }
    write_audit_log(
        db,
        action_type=ACTION_SHIPYARD_INBOUND_BATCH_FINALIZED,
        entity_type="shipyard_receipt_batch",
        entity_id=0,
        user_id=actor,
        warehouse_id=int(batch.warehouse_id),
        details={
            "phase": "batch_finalized",
            "batch_id": batch_id,
            "ticket_ids": [item["ticket_id"] for item in ticket_results],
            "pallet_ids": pallet_ids,
            "exception_ids": exception_ids,
            "receipt_ids": receipt_ids,
            "ticket_count": len(ticket_results),
            "pallet_count": len(pallet_results),
            "exception_count": len(exception_results),
        },
    )
    db.execute(
        text(
            """
            UPDATE shipyard_receipt_batches
               SET status = :finalized,
                   finalized_at = :finalized_at,
                   finalized_by = :finalized_by,
                   finalization_result = CAST(:result AS jsonb)
             WHERE batch_id = :batch_id
            """
        ),
        {
            "finalized": SHIPYARD_RECEIPT_BATCH_FINALIZED,
            "finalized_at": finalized_at,
            "finalized_by": actor,
            "result": json.dumps(result, ensure_ascii=False),
            "batch_id": batch_id,
        },
    )
    db.commit()
    return result

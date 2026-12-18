"""Read-only ticket/pallet suffix status query for inbound (B103)."""

from __future__ import annotations

from decimal import Decimal
from typing import Any

from sqlalchemy import text

from constants import (
    SHIPYARD_INBOUND_EXCEPTION_OPEN,
    SHIPYARD_INBOUND_EXCEPTION_PROCESSED,
    SHIPYARD_INBOUND_EXCEPTION_SHORTAGE,
    SHIPYARD_INBOUND_EXCEPTION_UNQUALIFIED,
    SHIPYARD_INBOUND_SUFFIX_EXCEPTION,
    SHIPYARD_INBOUND_SUFFIX_IN_STOCK,
    SHIPYARD_INBOUND_SUFFIX_NOT_ARRIVED,
    SHIPYARD_INBOUND_SUFFIX_OUTBOUND,
    SHIPYARD_INBOUND_SUFFIX_PENDING,
    SHIPYARD_MANIFEST_VOID,
    SHIPYARD_RECEIPT_BATCH_VOID,
    SHIPYARD_TICKET_QUARANTINED,
)
from services.shipyard.errors import InvalidWarehouseError

_DEFAULT_LIMIT = 50
_MAX_LIMIT = 200
_QUANTUM = Decimal("0.001")

_PALLET_STATUS_MAP = {
    "EXPECTED": SHIPYARD_INBOUND_SUFFIX_NOT_ARRIVED,
    "RECEIVED": SHIPYARD_INBOUND_SUFFIX_PENDING,
    "STORED": SHIPYARD_INBOUND_SUFFIX_IN_STOCK,
    "OUTBOUND": SHIPYARD_INBOUND_SUFFIX_OUTBOUND,
    "EXCEPTION": SHIPYARD_INBOUND_SUFFIX_EXCEPTION,
}

_TICKET_SELECT = """
    SELECT t.ticket_id, t.ticket_no, t.declared_quantity,
           t.received_quantity, t.on_hand_quantity,
           GREATEST(t.declared_quantity - t.received_quantity, 0)
               AS shortage_quantity,
           t.expected_tag_suffixes, t.status, t.shortage_status,
           t.assigned_bin_id, t.location_path_snapshot, t.created_at,
           l.ship_no, l.engineering_no, l.production_drawing_no,
           l.manufacturer_name, l.material_code, l.item_name, l.item_spec,
           m.warehouse_id, b.bin_code, z.zone_code, z.zone_name
      FROM shipyard_cargo_tickets t
      JOIN shipyard_inbound_lines l ON l.line_id = t.inbound_line_id
      JOIN shipyard_inbound_manifests m ON m.manifest_id = l.manifest_id
      JOIN bins b ON b.bin_id = t.assigned_bin_id
      JOIN zones z ON z.zone_id = b.zone_id
"""


def _decimal_text(value: Any) -> str:
    if value is None:
        return "0.000"
    return format(Decimal(str(value)).quantize(_QUANTUM), ".3f")


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    return value.isoformat() if hasattr(value, "isoformat") else str(value)


def _like_pattern(value: str) -> str:
    escaped = value.replace("!", "!!").replace("%", "!%").replace("_", "!_")
    return f"%{escaped}%"


def _location_path(zone_code: Any, bin_code: Any) -> str | None:
    parts = [str(value).strip() for value in (zone_code, bin_code) if value]
    if not parts:
        return None
    return " / ".join(dict.fromkeys(parts))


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


def _ticket_filters(*, warehouse_id: int, q: str | None) -> tuple[str, dict[str, Any]]:
    clauses = ["m.warehouse_id = :warehouse_id", "m.status <> :void_status"]
    params: dict[str, Any] = {
        "warehouse_id": warehouse_id,
        "void_status": SHIPYARD_MANIFEST_VOID,
    }
    if q:
        clauses.append(
            """(
                t.ticket_no ILIKE :q ESCAPE '!'
                OR l.ship_no ILIKE :q ESCAPE '!'
                OR l.engineering_no ILIKE :q ESCAPE '!'
                OR l.production_drawing_no ILIKE :q ESCAPE '!'
                OR l.manufacturer_name ILIKE :q ESCAPE '!'
                OR l.material_code ILIKE :q ESCAPE '!'
                OR l.item_name ILIKE :q ESCAPE '!'
                OR l.item_spec ILIKE :q ESCAPE '!'
                OR EXISTS (
                    SELECT 1
                      FROM unnest(t.expected_tag_suffixes) AS suffix
                     WHERE suffix ILIKE :q ESCAPE '!'
                )
                OR EXISTS (
                    SELECT 1
                      FROM shipyard_pallet_units p
                     WHERE p.ticket_id = t.ticket_id
                       AND p.tag_suffix ILIKE :q ESCAPE '!'
                )
                OR EXISTS (
                    SELECT 1
                      FROM shipyard_inbound_scan_pallets s
                      JOIN shipyard_receipt_batches rb
                        ON rb.batch_id = s.batch_id
                     WHERE s.ticket_id = t.ticket_id
                       AND s.status <> 'VOID'
                       AND rb.status <> :void_status
                       AND s.tag_suffix ILIKE :q ESCAPE '!'
                )
            )"""
        )
        params["q"] = _like_pattern(q)
    return " AND ".join(clauses), params


def _load_pallets(db, ticket_id: str) -> list[dict[str, Any]]:
    rows = db.execute(
        text(
            """
            SELECT p.pallet_id, p.tag_suffix, p.status, p.actual_quantity,
                   p.scan_pallet_id, p.batch_no, p.received_at,
                   s.quality_status, s.photo_id, s.batch_id,
                   s.allocation_type, rb.status AS batch_status,
                   b.bin_code, z.zone_code
              FROM shipyard_pallet_units p
              LEFT JOIN shipyard_inbound_scan_pallets s
                ON s.scan_id = p.scan_pallet_id
              LEFT JOIN shipyard_receipt_batches rb
                ON rb.batch_id = s.batch_id
              LEFT JOIN bins b ON b.bin_id = s.physical_bin_id
              LEFT JOIN zones z ON z.zone_id = b.zone_id
             WHERE p.ticket_id = :ticket_id
             ORDER BY p.created_at, p.pallet_id
            """
        ),
        {"ticket_id": ticket_id},
    ).fetchall()
    return [dict(row._mapping) for row in rows]


def _load_scans(db, ticket_id: str) -> list[dict[str, Any]]:
    rows = db.execute(
        text(
            """
            SELECT s.scan_id, s.batch_id, s.tag_suffix, s.actual_quantity,
                   s.quality_status, s.photo_id, s.status,
                   s.allocation_type, s.scanned_at,
                   rb.status AS batch_status,
                   p.pallet_id AS linked_pallet_id,
                   b.bin_code, z.zone_code
              FROM shipyard_inbound_scan_pallets s
              JOIN shipyard_receipt_batches rb
                ON rb.batch_id = s.batch_id
              LEFT JOIN shipyard_pallet_units p
                ON p.scan_pallet_id = s.scan_id
              LEFT JOIN bins b ON b.bin_id = s.physical_bin_id
              LEFT JOIN zones z ON z.zone_id = b.zone_id
             WHERE s.ticket_id = :ticket_id
               AND s.status <> 'VOID'
               AND rb.status <> :void_status
             ORDER BY s.scanned_at, s.scan_id
            """
        ),
        {"ticket_id": ticket_id, "void_status": SHIPYARD_RECEIPT_BATCH_VOID},
    ).fetchall()
    return [dict(row._mapping) for row in rows]


def _load_exceptions(db, ticket_id: str) -> list[dict[str, Any]]:
    rows = db.execute(
        text(
            """
            SELECT exception_id, exception_type, scan_pallet_id,
                   quantity, no_ticket_group_id, status, handling_method
              FROM shipyard_inbound_exceptions
             WHERE ticket_id = :ticket_id
             ORDER BY created_at, exception_id
            """
        ),
        {"ticket_id": ticket_id},
    ).fetchall()
    return [dict(row._mapping) for row in rows]


def _entry(
    *,
    tag_suffix: str | None,
    status: str,
    exception_types: list[str],
    actual_quantity: int | None,
    quality_status: str | None,
    location_path: str | None,
    record_source: str,
    scan_id: str | None = None,
    pallet_id: str | None = None,
    batch_id: str | None = None,
    photo_id: str | None = None,
    exception_status: str | None = None,
    handling_method: str | None = None,
) -> dict[str, Any]:
    return {
        "tag_suffix": tag_suffix,
        "status": status,
        "exception_types": exception_types,
        "exception_status": exception_status,
        "handling_method": handling_method,
        "actual_quantity": actual_quantity,
        "quality_status": quality_status,
        "location_path": location_path,
        "record_source": record_source,
        "scan_id": scan_id,
        "pallet_id": pallet_id,
        "batch_id": batch_id,
        "photo_id": photo_id,
    }


def _ticket_item(db, row) -> dict[str, Any]:
    ticket = dict(row._mapping)
    ticket_id = str(ticket["ticket_id"])
    ticket_location = ticket["location_path_snapshot"]
    ticket_quarantined = ticket["status"] == SHIPYARD_TICKET_QUARANTINED
    pallets = _load_pallets(db, ticket_id)
    scans = _load_scans(db, ticket_id)
    exceptions = _load_exceptions(db, ticket_id)
    types_by_scan: dict[str, set[str]] = {}
    scan_exception_meta: dict[str, dict[str, Any]] = {}
    ticket_types: set[str] = set()
    open_shortage = False
    has_shortage_history = False
    for exception in exceptions:
        if exception["exception_type"] == SHIPYARD_INBOUND_EXCEPTION_SHORTAGE:
            has_shortage_history = True
        if exception["scan_pallet_id"] is not None:
            scan_id = str(exception["scan_pallet_id"])
            types_by_scan.setdefault(scan_id, set()).add(
                exception["exception_type"]
            )
            meta = scan_exception_meta.setdefault(
                scan_id, {"status": None, "handling_method": None}
            )
            if exception["status"] == SHIPYARD_INBOUND_EXCEPTION_OPEN:
                meta["status"] = SHIPYARD_INBOUND_EXCEPTION_OPEN
                meta["handling_method"] = None
            elif meta["status"] != SHIPYARD_INBOUND_EXCEPTION_OPEN:
                meta["status"] = SHIPYARD_INBOUND_EXCEPTION_PROCESSED
                meta["handling_method"] = exception["handling_method"]
        if exception["status"] == SHIPYARD_INBOUND_EXCEPTION_OPEN:
            ticket_types.add(exception["exception_type"])
            if exception["exception_type"] == SHIPYARD_INBOUND_EXCEPTION_SHORTAGE:
                open_shortage = True

    entries: list[dict[str, Any]] = []
    for pallet in pallets:
        scan_id = (
            str(pallet["scan_pallet_id"]) if pallet["scan_pallet_id"] else None
        )
        exception_types = sorted(types_by_scan.get(scan_id or "", set()))
        exception_meta = scan_exception_meta.get(scan_id or "", {})
        status = _PALLET_STATUS_MAP.get(
            pallet["status"], SHIPYARD_INBOUND_SUFFIX_PENDING
        )
        if ticket_quarantined and status == SHIPYARD_INBOUND_SUFFIX_IN_STOCK:
            status = SHIPYARD_INBOUND_SUFFIX_EXCEPTION
            if not exception_types:
                exception_types = [SHIPYARD_INBOUND_EXCEPTION_UNQUALIFIED]
        location = (
            _location_path(pallet["zone_code"], pallet["bin_code"])
            if pallet["zone_code"] or pallet["bin_code"]
            else ticket_location
        )
        entries.append(
            _entry(
                tag_suffix=pallet["tag_suffix"],
                status=status,
                exception_types=exception_types,
                actual_quantity=pallet["actual_quantity"],
                quality_status=pallet["quality_status"],
                location_path=location,
                record_source="FORMAL_PALLET",
                scan_id=scan_id,
                pallet_id=str(pallet["pallet_id"]),
                batch_id=(
                    str(pallet["batch_id"]) if pallet["batch_id"] else None
                ),
                photo_id=(
                    str(pallet["photo_id"]) if pallet["photo_id"] else None
                ),
                exception_status=exception_meta.get("status"),
                handling_method=exception_meta.get("handling_method"),
            )
        )
    for scan in scans:
        if scan["linked_pallet_id"] is not None:
            continue
        scan_id = str(scan["scan_id"])
        exception_types = sorted(types_by_scan.get(scan_id, set()))
        exception_meta = scan_exception_meta.get(scan_id, {})
        status = (
            SHIPYARD_INBOUND_SUFFIX_EXCEPTION
            if exception_types
            else SHIPYARD_INBOUND_SUFFIX_PENDING
        )
        location = (
            _location_path(scan["zone_code"], scan["bin_code"])
            if scan["zone_code"] or scan["bin_code"]
            else ticket_location
        )
        entries.append(
            _entry(
                tag_suffix=scan["tag_suffix"],
                status=status,
                exception_types=exception_types,
                actual_quantity=int(scan["actual_quantity"]),
                quality_status=scan["quality_status"],
                location_path=location,
                record_source="STAGE1_SCAN",
                scan_id=scan_id,
                batch_id=str(scan["batch_id"]),
                photo_id=str(scan["photo_id"]) if scan["photo_id"] else None,
                exception_status=exception_meta.get("status"),
                handling_method=exception_meta.get("handling_method"),
            )
        )

    expected_suffixes = list(ticket["expected_tag_suffixes"] or [])
    actual_suffixes = {
        entry["tag_suffix"] for entry in entries if entry["tag_suffix"]
    }
    shortage_flag = open_shortage or (
        _decimal_text(ticket["shortage_quantity"]) != "0.000"
        and not has_shortage_history
    )
    for suffix in expected_suffixes:
        if suffix in actual_suffixes:
            continue
        entries.append(
            _entry(
                tag_suffix=suffix,
                status=SHIPYARD_INBOUND_SUFFIX_NOT_ARRIVED,
                exception_types=(
                    [SHIPYARD_INBOUND_EXCEPTION_SHORTAGE]
                    if shortage_flag
                    else []
                ),
                actual_quantity=None,
                quality_status=None,
                location_path=None,
                record_source="EXPECTED",
                exception_status=(
                    SHIPYARD_INBOUND_EXCEPTION_OPEN if shortage_flag else None
                ),
            )
        )
    if not expected_suffixes and not entries and shortage_flag:
        entries.append(
            _entry(
                tag_suffix=None,
                status=SHIPYARD_INBOUND_SUFFIX_NOT_ARRIVED,
                exception_types=[SHIPYARD_INBOUND_EXCEPTION_SHORTAGE],
                actual_quantity=None,
                quality_status=None,
                location_path=None,
                record_source="SHORTAGE",
                exception_status=SHIPYARD_INBOUND_EXCEPTION_OPEN,
            )
        )
    entries.sort(
        key=lambda item: (
            item["tag_suffix"] is None,
            item["tag_suffix"] or "",
            item["record_source"],
            str(item["scan_id"] or item["pallet_id"] or ""),
        )
    )
    return {
        "ticket_id": ticket_id,
        "ticket_no": ticket["ticket_no"],
        "warehouse_id": int(ticket["warehouse_id"]),
        "manufacturer_name": ticket["manufacturer_name"],
        "ship_no": ticket["ship_no"],
        "engineering_no": ticket["engineering_no"],
        "production_drawing_no": ticket["production_drawing_no"],
        "material_code": ticket["material_code"],
        "item_name": ticket["item_name"],
        "item_spec": ticket["item_spec"],
        "declared_quantity": _decimal_text(ticket["declared_quantity"]),
        "received_quantity": _decimal_text(ticket["received_quantity"]),
        "on_hand_quantity": _decimal_text(ticket["on_hand_quantity"]),
        "shortage_quantity": _decimal_text(ticket["shortage_quantity"]),
        "status": ticket["status"],
        "shortage_status": ticket["shortage_status"],
        "assigned_bin_id": ticket["assigned_bin_id"],
        "bin_code": ticket["bin_code"],
        "zone_code": ticket["zone_code"],
        "location_path": ticket_location,
        "expected_tag_suffixes": expected_suffixes,
        "exception_types": sorted(ticket_types),
        "suffixes": entries,
    }


def list_ticket_status(
    db,
    *,
    warehouse_id: int,
    q: str | None = None,
    limit: int = _DEFAULT_LIMIT,
    offset: int = 0,
) -> dict[str, Any]:
    """Read-only ticket/suffix status list; never writes stock or audit."""

    if not _warehouse_exists(db, warehouse_id):
        raise InvalidWarehouseError(
            "仓库不存在或已停用",
            {"warehouse_id": warehouse_id},
        )
    where_sql, params = _ticket_filters(warehouse_id=warehouse_id, q=q)
    total = db.execute(
        text(
            "SELECT COUNT(*)::int AS total"
            " FROM shipyard_cargo_tickets t"
            " JOIN shipyard_inbound_lines l ON l.line_id = t.inbound_line_id"
            " JOIN shipyard_inbound_manifests m ON m.manifest_id = l.manifest_id"
            " JOIN bins b ON b.bin_id = t.assigned_bin_id"
            " JOIN zones z ON z.zone_id = b.zone_id"
            " WHERE "
            + where_sql
        ),
        params,
    ).scalar_one()
    rows = db.execute(
        text(
            _TICKET_SELECT
            + " WHERE "
            + where_sql
            + " ORDER BY t.created_at DESC, t.ticket_no, t.ticket_id"
            " LIMIT :limit OFFSET :offset"
        ),
        {**params, "limit": limit, "offset": offset},
    ).fetchall()
    return {
        "items": [_ticket_item(db, row) for row in rows],
        "total": int(total),
        "limit": limit,
        "offset": offset,
    }

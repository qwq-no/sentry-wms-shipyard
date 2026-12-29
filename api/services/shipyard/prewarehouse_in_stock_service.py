"""Read-only in-stock view built only from B163 object×spec receipts.

A positive receipt immediately enters stock; OPEN and CLOSED sessions are both
visible. PALLET objects aggregate across delivery notes, while DRAWING and
MANUAL objects are scoped to one delivery note. The retired B152 group records
and legacy prewarehouse receipts are never read or combined into this view.
"""

from __future__ import annotations

import csv
import hashlib
import io
import re
from datetime import date, datetime
from decimal import Decimal
from typing import Any

from sqlalchemy import text

from services.shipyard.prewarehouse_drawing_label_photo_service import (
    list_prewarehouse_drawing_label_photos_for_events,
)
from services.shipyard.errors import (
    PreWarehouseInStockValidationError,
    ShipyardServiceError,
)


_OBJECT_ID_RE = re.compile(r"^(pallet|drawing|manual):(\d+):([0-9a-f]{32})$")

_FILTER_TEXT_MAX_LENGTHS = {
    "ship_no": 255,
    "pallet_no": 128,
    "drawing_no": 255,
    "item_name": 500,
    "material_spec": 500,
}
_FILTER_OBJECT_TYPES = frozenset({"PALLET", "DRAWING", "MANUAL"})
_FILTER_STOCK_STATUSES = frozenset({"IN_STOCK", "PARTIAL_OUT", "OUTBOUND"})
IN_STOCK_EXPORT_HEADERS = (
    "仓库ID",
    "对象ID",
    "对象类型",
    "船号",
    "托盘号",
    "图号",
    "物资名称",
    "物资规格",
    "实收数量",
    "已出数量",
    "撤回数量",
    "剩余数量",
    "库存状态",
    "当前库位",
    "原始实收库位",
    "送货单号",
    "导入ID",
)


def normalize_prewarehouse_in_stock_filters(
    *,
    ship_no: tuple[str, ...] = (),
    pallet_no: tuple[str, ...] = (),
    drawing_no: tuple[str, ...] = (),
    item_name: tuple[str, ...] = (),
    material_spec: tuple[str, ...] = (),
    object_type: tuple[str, ...] = (),
    stock_status: tuple[str, ...] = (),
) -> dict[str, tuple[str, ...]]:
    """Trim, drop empty values and validate B214 column filters."""

    def text_values(field: str, values: tuple[str, ...]) -> tuple[str, ...]:
        max_length = _FILTER_TEXT_MAX_LENGTHS[field]
        normalized: list[str] = []
        for raw in values:
            value = raw.strip()
            if not value:
                continue
            if len(value) > max_length:
                raise PreWarehouseInStockValidationError(
                    f"{field} 最多 {max_length} 个字符",
                    {"field": field},
                )
            normalized.append(value)
        return tuple(normalized)

    def enum_values(
        field: str, values: tuple[str, ...], allowed: frozenset[str]
    ) -> tuple[str, ...]:
        normalized: list[str] = []
        for raw in values:
            value = raw.strip()
            if not value:
                continue
            if value not in allowed:
                raise PreWarehouseInStockValidationError(
                    f"{field} 不支持的值：{value}",
                    {"field": field},
                )
            normalized.append(value)
        return tuple(normalized)

    return {
        "ship_nos": text_values("ship_no", ship_no),
        "pallet_nos": text_values("pallet_no", pallet_no),
        "drawing_nos": text_values("drawing_no", drawing_no),
        "item_names": text_values("item_name", item_name),
        "material_specs": text_values("material_spec", material_spec),
        "object_types": enum_values(
            "object_type", object_type, _FILTER_OBJECT_TYPES
        ),
        "stock_statuses": enum_values(
            "stock_status", stock_status, _FILTER_STOCK_STATUSES
        ),
    }


class PreWarehouseInStockInconsistentError(ShipyardServiceError):
    """Stored outbound allocations exceed receipts minus confirmed returns."""

    code = "prewarehouse_in_stock_inconsistent"
    status_code = 500


def _decimal_text(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, Decimal):
        return format(value, "f")
    return str(value)


def _outbound_text(value: Decimal) -> str:
    # Keep the existing zero representation ("0") while using the same
    # four-decimal precision as actual/remaining for nonzero allocations.
    if value == 0:
        return "0"
    return format(value, "f")


def _stock_status(*, outbound: Decimal, remaining: Decimal) -> str:
    if remaining == 0:
        return "OUTBOUND"
    if outbound > 0:
        return "PARTIAL_OUT"
    return "IN_STOCK"


def _ensure_stock_reconciles(
    *,
    object_id: str,
    material_spec: str | None,
    actual: Decimal,
    outbound: Decimal,
    returned: Decimal = Decimal("0"),
    withdrawn: Decimal = Decimal("0"),
) -> None:
    if returned < 0 or returned > actual:
        raise PreWarehouseInStockInconsistentError(
            "前置仓在库数据不一致：退回冲减超过实收"
        )
    if withdrawn < 0 or withdrawn > outbound:
        raise PreWarehouseInStockInconsistentError(
            "前置仓在库数据不一致：撤回数量超过累计已出"
        )
    if outbound - withdrawn + returned <= actual:
        return
    raise PreWarehouseInStockInconsistentError(
        "前置仓在库数据不一致："
        f"对象 {object_id} 规格 {material_spec!r} "
        f"实收 {_decimal_text(actual)}，已退回 {_decimal_text(returned)}，"
        f"累计已出 {_decimal_text(outbound)}，"
        f"已撤回 {_decimal_text(withdrawn)}，"
        "有效已出加已退回超过实收"
    )


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    return str(value)


def _valid_key(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = value.strip()
    if not cleaned or cleaned in ("/", "／"):
        return None
    return cleaned


def _object_id(
    *,
    warehouse_id: int,
    target_kind: str,
    ship_no: str,
    pallet_no: str | None,
    drawing_no: str | None,
    item_name: str | None,
    delivery_note_no: str | None,
) -> str:
    if target_kind == "PALLET":
        parts = ["PALLET", str(warehouse_id), ship_no, pallet_no or ""]
    elif target_kind == "DRAWING":
        parts = [
            "DRAWING",
            str(warehouse_id),
            delivery_note_no or "",
            ship_no,
            drawing_no or "",
        ]
    else:
        parts = [
            "MANUAL",
            str(warehouse_id),
            delivery_note_no or "",
            ship_no,
            item_name or "",
        ]
    digest = hashlib.sha256("\x1f".join(parts).encode("utf-8")).hexdigest()[:32]
    return f"{target_kind.lower()}:{warehouse_id}:{digest}"


def _canonical_object_id(object_id: str) -> str | None:
    if not isinstance(object_id, str) or _OBJECT_ID_RE.fullmatch(object_id) is None:
        return None
    return object_id


def parse_prewarehouse_in_stock_object_id(object_id: str) -> tuple[str, int] | None:
    match = _OBJECT_ID_RE.fullmatch(object_id) if isinstance(object_id, str) else None
    if match is None:
        return None
    return match.group(1), int(match.group(2))


def _fetch_receipt_and_outbound_rows(
    db, *, warehouse_id: int
) -> list[Any]:
    """Read receipts and allocations in one statement's consistent snapshot.

    The object id is derived in Python from the returned identity fields, so
    the two row sets share one statement snapshot without duplicating the
    hash in SQL. With READ COMMITTED, a separate SELECT per table could pair
    an old receipt total with a newly committed allocation.
    """
    return db.execute(
        text(
            """
            SELECT 'RECEIPT'::text AS row_kind,
                   r.receipt_id, r.event_id, r.session_id, s.warehouse_id,
                   s.delivery_note_no, e.entry_mode, e.reported_quantity,
                   e.recorded_by, e.recorded_at, r.target_kind, r.ship_no,
                   r.pallet_no, r.drawing_no, r.item_name, r.material_spec,
                   r.actual_quantity, r.actual_storage_location,
                   NULL::numeric AS allocation_quantity,
                   NULL::varchar AS object_type,
                   NULL::varchar AS allocation_ship_no,
                   NULL::varchar AS allocation_pallet_no,
                   NULL::varchar AS allocation_drawing_no,
                   NULL::varchar AS allocation_item_name,
                   NULL::varchar AS allocation_delivery_note_no,
                   NULL::uuid AS allocation_id,
                   NULL::uuid AS move_id,
                   NULL::varchar AS move_object_id,
                   NULL::jsonb AS move_from_locations,
                   NULL::varchar AS move_to_location,
                   NULL::varchar AS move_note,
                   NULL::varchar AS move_moved_by,
                   NULL::timestamptz AS move_moved_at,
                   NULL::uuid AS withdrawal_id,
                   NULL::uuid AS withdrawal_order_id
              FROM shipyard_prewarehouse_drawing_count_receipts r
              JOIN shipyard_prewarehouse_drawing_count_events e
                ON e.event_id = r.event_id
               AND e.session_id = r.session_id
              JOIN shipyard_prewarehouse_drawing_count_sessions s
                ON s.session_id = r.session_id
             WHERE r.actual_quantity > 0
               AND s.warehouse_id = :warehouse_id
            UNION ALL
            SELECT 'OUTBOUND'::text,
                   NULL::uuid, NULL::uuid, NULL::uuid, a.warehouse_id,
                   NULL::varchar, NULL::varchar, NULL::numeric,
                   NULL::varchar, NULL::timestamptz, NULL::varchar,
                   NULL::varchar, NULL::varchar, NULL::varchar,
                   NULL::varchar, a.material_spec,
                   NULL::numeric, NULL::varchar,
                   a.quantity, a.object_type, a.ship_no, a.pallet_no,
                   a.drawing_no, a.item_name, a.delivery_note_no,
                   a.allocation_id,
                   NULL::uuid, NULL::varchar, NULL::jsonb, NULL::varchar,
                   NULL::varchar, NULL::varchar, NULL::timestamptz,
                   NULL::uuid, NULL::uuid
              FROM shipyard_prewarehouse_outbound_allocations a
             WHERE a.warehouse_id = :warehouse_id
            UNION ALL
            SELECT 'RETURN'::text,
                   NULL::uuid, NULL::uuid, NULL::uuid, ret.warehouse_id,
                   NULL::varchar, NULL::varchar, NULL::numeric,
                   NULL::varchar, NULL::timestamptz, NULL::varchar,
                   NULL::varchar, NULL::varchar, NULL::varchar,
                   NULL::varchar, ret.material_spec,
                   NULL::numeric, NULL::varchar,
                   ret.quantity, ret.target_kind, ret.ship_no, ret.pallet_no,
                   ret.drawing_no, ret.item_name, ret.delivery_note_no,
                   ret.return_id,
                   NULL::uuid, NULL::varchar, NULL::jsonb, NULL::varchar,
                   NULL::varchar, NULL::varchar, NULL::timestamptz,
                   NULL::uuid, NULL::uuid
              FROM shipyard_prewarehouse_inbound_returns ret
             WHERE ret.warehouse_id = :warehouse_id
            UNION ALL
            SELECT 'MOVE'::text,
                   NULL::uuid, NULL::uuid, NULL::uuid, m.warehouse_id,
                   NULL::varchar, NULL::varchar, NULL::numeric,
                   NULL::varchar, NULL::timestamptz, NULL::varchar,
                   NULL::varchar, NULL::varchar, NULL::varchar,
                   NULL::varchar, NULL::varchar, NULL::numeric,
                   NULL::varchar, NULL::numeric, NULL::varchar,
                   NULL::varchar, NULL::varchar, NULL::varchar,
                   NULL::varchar, NULL::varchar, NULL::uuid,
                   m.move_id, m.object_id, m.from_locations, m.to_location,
                   m.note, m.moved_by, m.moved_at,
                   NULL::uuid, NULL::uuid
              FROM shipyard_prewarehouse_stock_moves m
             WHERE m.warehouse_id = :warehouse_id
             UNION ALL
             SELECT 'WITHDRAWAL'::text,
                    NULL::uuid, NULL::uuid, NULL::uuid, wi.warehouse_id,
                    NULL::varchar, NULL::varchar, NULL::numeric,
                    NULL::varchar, NULL::timestamptz, NULL::varchar,
                    NULL::varchar, NULL::varchar, NULL::varchar,
                    NULL::varchar, wi.material_spec,
                    NULL::numeric, NULL::varchar,
                    wi.quantity, wi.object_type, wi.ship_no, wi.pallet_no,
                    wi.drawing_no, wi.item_name, wi.delivery_note_no,
                    wi.allocation_id,
                    wi.item_id, NULL::varchar, wi.source_locations,
                    wi.to_location, w.reason, w.withdrawn_by, w.withdrawn_at,
                    w.withdrawal_id, w.order_id
               FROM shipyard_prewarehouse_outbound_withdrawal_items wi
               JOIN shipyard_prewarehouse_outbound_withdrawals w
                 ON w.withdrawal_id = wi.withdrawal_id
                AND w.warehouse_id = wi.warehouse_id
              WHERE wi.warehouse_id = :warehouse_id
             ORDER BY row_kind, recorded_at ASC NULLS LAST,
                      receipt_id ASC NULLS LAST, allocation_id ASC NULLS LAST
            """
        ),
        {"warehouse_id": warehouse_id},
    ).fetchall()


def _fetch_source_rows(
    db, *, warehouse_id: int | None = None
) -> list[Any]:
    where = "WHERE r.actual_quantity > 0"
    params: dict[str, Any] = {}
    if warehouse_id is not None:
        where += " AND s.warehouse_id = :warehouse_id"
        params["warehouse_id"] = warehouse_id
    return db.execute(
        text(
            f"""
            SELECT src.snapshot_id, src.receipt_id, src.session_id,
                   src.line_kind, src.line_id, src.pallet_item_id,
                   src.pool_line_id, src.pallet_group_id, src.pool_id,
                   src.import_id, src.source_row_no, src.pallet_no,
                   src.pallet_description, src.drawing_no, src.item_name,
                   src.unit, src.listed_quantity, src.delivery_note_no,
                   imp.source_file_name, imp.source_sheet_name
              FROM shipyard_prewarehouse_drawing_count_receipt_sources src
              JOIN shipyard_prewarehouse_drawing_count_receipts r
                ON r.receipt_id = src.receipt_id
               AND r.session_id = src.session_id
              JOIN shipyard_prewarehouse_drawing_count_sessions s
                ON s.session_id = src.session_id
              JOIN shipyard_prewarehouse_imports imp
                ON imp.import_id = src.import_id
              {where}
             ORDER BY src.receipt_id ASC, src.source_row_no ASC,
                      src.line_kind ASC, src.line_id ASC, src.snapshot_id ASC
            """
        ),
        params,
    ).fetchall()


def _source_payload(row: Any) -> dict[str, Any]:
    return {
        "source_kind": "DRAWING_COUNT",
        "snapshot_id": str(row.snapshot_id),
        "receipt_id": str(row.receipt_id),
        "line_id": str(row.line_id),
        "line_kind": row.line_kind,
        "pallet_group_id": (
            str(row.pallet_group_id) if row.pallet_group_id is not None else None
        ),
        "group_id": (
            str(row.pallet_group_id) if row.pallet_group_id is not None else None
        ),
        "item_id": (
            str(row.pallet_item_id) if row.pallet_item_id is not None else None
        ),
        "pool_id": str(row.pool_id) if row.pool_id is not None else None,
        "pool_line_id": (
            str(row.pool_line_id) if row.pool_line_id is not None else None
        ),
        "import_id": str(row.import_id),
        "source_file_name": row.source_file_name,
        "source_sheet_name": row.source_sheet_name,
        "source_row_no": int(row.source_row_no),
        "pallet_no": row.pallet_no,
        "pallet_description": row.pallet_description,
        "drawing_no": row.drawing_no,
        "item_name": row.item_name,
        "unit": row.unit,
        "listed_quantity": _decimal_text(row.listed_quantity),
        "delivery_note_no": row.delivery_note_no,
    }


def _receipt_payload(
    receipt: Any, *, photos: list[dict[str, Any]], source_count: int
) -> dict[str, Any]:
    return {
        "receipt_id": str(receipt.receipt_id),
        "event_id": str(receipt.event_id),
        "session_id": str(receipt.session_id),
        "entry_mode": receipt.entry_mode,
        "reported_quantity": _decimal_text(receipt.reported_quantity),
        "delivery_note_no": receipt.delivery_note_no,
        "actual_quantity": _decimal_text(receipt.actual_quantity),
        "actual_storage_location": receipt.actual_storage_location,
        "recorded_by": receipt.recorded_by,
        "recorded_at": _iso(receipt.recorded_at),
        "source_snapshot_count": source_count,
        "label_photos": photos,
    }


def _load_objects(db, *, warehouse_id: int) -> list[dict[str, Any]]:
    def withdrawal_stock_payload(row: Any, object_id: str) -> dict[str, Any]:
        source_locations = row.move_from_locations
        return {
            "item_id": str(row.move_id),
            "withdrawal_id": str(row.withdrawal_id),
            "order_id": str(row.withdrawal_order_id),
            "object_id": object_id,
            "material_spec": row.material_spec,
            "quantity": _decimal_text(Decimal(row.allocation_quantity)),
            "source_locations": (
                list(source_locations)
                if source_locations is not None
                else None
            ),
            "to_location": row.move_to_location,
            "withdrawn_by": row.move_moved_by,
            "withdrawn_at": _iso(row.move_moved_at),
            "reason": row.move_note,
            "_sort_key": (row.move_moved_at, str(row.move_id)),
        }

    stock_rows = _fetch_receipt_and_outbound_rows(db, warehouse_id=warehouse_id)
    receipts = [row for row in stock_rows if row.row_kind == "RECEIPT"]
    outbound_rows = [row for row in stock_rows if row.row_kind == "OUTBOUND"]
    return_rows = [row for row in stock_rows if row.row_kind == "RETURN"]
    move_rows = [row for row in stock_rows if row.row_kind == "MOVE"]
    withdrawal_rows = [
        row for row in stock_rows if row.row_kind == "WITHDRAWAL"
    ]
    moves_by_object: dict[str, list[dict[str, Any]]] = {}
    location_events_by_object: dict[str, list[dict[str, Any]]] = {}
    for row in move_rows:
        location_events_by_object.setdefault(row.move_object_id, []).append(
            {
                "to_location": row.move_to_location,
                "_sort_key": (row.move_moved_at, str(row.move_id)),
            }
        )
        moves_by_object.setdefault(row.move_object_id, []).append(
            {
                "move_id": str(row.move_id),
                "object_id": row.move_object_id,
                "warehouse_id": int(row.warehouse_id),
                "from_locations": list(row.move_from_locations or []),
                "to_location": row.move_to_location,
                "note": row.move_note,
                "moved_by": row.move_moved_by,
                "moved_at": _iso(row.move_moved_at),
                "_sort_key": (row.move_moved_at, str(row.move_id)),
            }
        )
    for moves in moves_by_object.values():
        moves.sort(key=lambda item: item["_sort_key"])
        for move in moves:
            move.pop("_sort_key")
    withdrawals_by_object: dict[str, list[dict[str, Any]]] = {}
    for row in withdrawal_rows:
        target_kind = row.object_type
        delivery_note_no = (
            row.allocation_delivery_note_no
            if target_kind != "PALLET"
            else None
        )
        object_id = _object_id(
            warehouse_id=int(row.warehouse_id),
            target_kind=target_kind,
            ship_no=row.allocation_ship_no,
            pallet_no=row.allocation_pallet_no,
            drawing_no=row.allocation_drawing_no,
            item_name=row.allocation_item_name,
            delivery_note_no=delivery_note_no,
        )
        item = withdrawal_stock_payload(row, object_id)
        location_events_by_object.setdefault(object_id, []).append(
            {
                "to_location": row.move_to_location,
                "_sort_key": item["_sort_key"],
            }
        )
        withdrawals_by_object.setdefault(object_id, []).append(item)
    for withdrawals in withdrawals_by_object.values():
        withdrawals.sort(key=lambda item: item["_sort_key"])
        for item in withdrawals:
            item.pop("_sort_key")
    for events in location_events_by_object.values():
        events.sort(key=lambda event: event["_sort_key"])
    sources = _fetch_source_rows(db, warehouse_id=warehouse_id)
    outbound_by_object_spec: dict[tuple[str, str | None], Decimal] = {}
    returned_by_object_spec: dict[tuple[str, str | None], Decimal] = {}
    withdrawn_by_object_spec: dict[tuple[str, str | None], Decimal] = {}
    for row_kind, rows, target_map in (
        ("OUTBOUND", outbound_rows, outbound_by_object_spec),
        ("RETURN", return_rows, returned_by_object_spec),
        ("WITHDRAWAL", withdrawal_rows, withdrawn_by_object_spec),
    ):
        for adjustment in rows:
            target_kind = adjustment.object_type
            delivery_note_no = (
                adjustment.allocation_delivery_note_no
                if target_kind != "PALLET"
                else None
            )
            adjusted_object_id = _object_id(
                warehouse_id=int(adjustment.warehouse_id),
                target_kind=target_kind,
                ship_no=adjustment.allocation_ship_no,
                pallet_no=adjustment.allocation_pallet_no,
                drawing_no=adjustment.allocation_drawing_no,
                item_name=adjustment.allocation_item_name,
                delivery_note_no=delivery_note_no,
            )
            key = (adjusted_object_id, adjustment.material_spec)
            target_map[key] = (
                target_map.get(key, Decimal("0"))
                + Decimal(adjustment.allocation_quantity)
            )
    source_by_receipt: dict[str, list[Any]] = {}
    for source in sources:
        source_by_receipt.setdefault(str(source.receipt_id), []).append(source)
    photos_by_event = list_prewarehouse_drawing_label_photos_for_events(
        db, event_ids=[str(receipt.event_id) for receipt in receipts]
    )

    objects: dict[str, dict[str, Any]] = {}
    for receipt in receipts:
        object_id = _object_id(
            warehouse_id=int(receipt.warehouse_id),
            target_kind=receipt.target_kind,
            ship_no=receipt.ship_no,
            pallet_no=receipt.pallet_no,
            drawing_no=receipt.drawing_no,
            item_name=receipt.item_name,
            delivery_note_no=receipt.delivery_note_no,
        )
        obj = objects.get(object_id)
        if obj is None:
            obj = {
                "_object_id": object_id,
                "_target_kind": receipt.target_kind,
                "_receipts": [],
                "_sources": [],
                "_ship_no": receipt.ship_no,
                "_pallet_no": receipt.pallet_no,
                "_drawing_no": receipt.drawing_no,
                "_item_name": receipt.item_name,
                "_latest_key": (receipt.recorded_at, str(receipt.receipt_id)),
            }
            objects[object_id] = obj
        obj["_receipts"].append(receipt)
        obj["_sources"].extend(source_by_receipt.get(str(receipt.receipt_id), []))
        if (receipt.recorded_at, str(receipt.receipt_id)) > obj["_latest_key"]:
            obj["_latest_key"] = (receipt.recorded_at, str(receipt.receipt_id))

    result: list[dict[str, Any]] = []
    actual_by_object_spec: dict[tuple[str, str | None], Decimal] = {}
    for object_id, obj in objects.items():
        receipt_rows = obj["_receipts"]
        source_rows = obj["_sources"]
        kind = obj["_target_kind"]
        item_names = sorted({source.item_name for source in source_rows})
        drawing_nos = sorted(
            {
                key
                for source in source_rows
                for key in [_valid_key(source.drawing_no)]
                if key is not None
            }
        )
        import_ids = sorted({str(source.import_id) for source in source_rows})
        source_payloads = [_source_payload(source) for source in source_rows]
        source_payloads.sort(
            key=lambda item: (
                item["delivery_note_no"],
                item["import_id"],
                item["source_row_no"],
                item["line_kind"],
                item["line_id"],
                item["snapshot_id"],
            )
        )
        sources_by_import: dict[str, dict[str, Any]] = {}
        for source in source_rows:
            import_id = str(source.import_id)
            if import_id not in sources_by_import:
                sources_by_import[import_id] = {
                    "import_id": import_id,
                    "source_file_name": source.source_file_name,
                    "source_sheet_name": source.source_sheet_name,
                }
        sorted_sources = sorted(
            sources_by_import.values(),
            key=lambda item: (
                item["source_file_name"] or "",
                item["source_sheet_name"] or "",
                item["import_id"],
            ),
        )

        specs: dict[str | None, list[Any]] = {}
        for receipt in receipt_rows:
            specs.setdefault(receipt.material_spec, []).append(receipt)
        specifications: list[dict[str, Any]] = []
        for spec in sorted(specs, key=lambda value: (value is not None, value or "")):
            spec_receipts = sorted(
                specs[spec],
                key=lambda receipt: (
                    receipt.recorded_at,
                    str(receipt.receipt_id),
                ),
                reverse=True,
            )
            spec_total = sum(
                (receipt.actual_quantity for receipt in spec_receipts),
                Decimal("0"),
            )
            outbound_total = outbound_by_object_spec.get(
                (object_id, spec), Decimal("0")
            )
            withdrawn_total = withdrawn_by_object_spec.get(
                (object_id, spec), Decimal("0")
            )
            net_outbound_total = outbound_total - withdrawn_total
            returned_total = returned_by_object_spec.get(
                (object_id, spec), Decimal("0")
            )
            actual_by_object_spec[(object_id, spec)] = spec_total
            _ensure_stock_reconciles(
                object_id=object_id,
                material_spec=spec,
                actual=spec_total,
                outbound=outbound_total,
                returned=returned_total,
                withdrawn=withdrawn_total,
            )
            remaining_total = spec_total - returned_total - net_outbound_total
            specifications.append(
                {
                    "material_spec": spec,
                    "actual_quantity": _decimal_text(spec_total),
                    "outbound_quantity": _outbound_text(net_outbound_total),
                    "withdrawn_quantity": _outbound_text(withdrawn_total),
                    "remaining_quantity": _decimal_text(remaining_total),
                    "stock_status": _stock_status(
                        outbound=net_outbound_total,
                        remaining=remaining_total,
                    ),
                    "receipts": [
                        _receipt_payload(
                            receipt,
                            photos=photos_by_event.get(str(receipt.event_id), []),
                            source_count=len(
                                source_by_receipt.get(
                                    str(receipt.receipt_id), []
                                )
                            ),
                        )
                        for receipt in spec_receipts
                    ],
                }
            )

        total_quantity = sum(
            (receipt.actual_quantity for receipt in receipt_rows),
            Decimal("0"),
        )
        outbound_quantity_total = sum(
            (
                Decimal(spec["outbound_quantity"])
                for spec in specifications
            ),
            Decimal("0"),
        )
        withdrawn_quantity_total = sum(
            (
                Decimal(spec["withdrawn_quantity"])
                for spec in specifications
            ),
            Decimal("0"),
        )
        remaining_quantity_total = sum(
            (Decimal(spec["remaining_quantity"]) for spec in specifications),
            Decimal("0"),
        )
        locations = sorted(
            {receipt.actual_storage_location for receipt in receipt_rows}
        )
        storage_moves = moves_by_object.get(object_id, [])
        withdrawals = withdrawals_by_object.get(object_id, [])
        location_events = location_events_by_object.get(object_id, [])
        if location_events:
            locations = [location_events[-1]["to_location"]]
        latest_receipt = sorted(
            receipt_rows,
            key=lambda receipt: (
                receipt.recorded_at,
                str(receipt.receipt_id),
            ),
            reverse=True,
        )[0]
        object_payload = {
            "object_id": object_id,
            "object_type": kind,
            "source_kind": "DRAWING_COUNT",
            "has_pallet": kind == "PALLET",
            "ship_no": obj["_ship_no"],
            "pallet_no": obj["_pallet_no"] if kind == "PALLET" else None,
            "pallet_nos": [obj["_pallet_no"]] if kind == "PALLET" else [],
            "drawing_no": obj["_drawing_no"] if kind == "DRAWING" else None,
            "item_name": obj["_item_name"] if kind == "MANUAL" else None,
            "group_id": None,
            "pool_id": None,
            "actual_storage_location": (
                locations[0] if len(locations) == 1 else None
            ),
            "actual_storage_locations": locations,
            "actual_quantity_total": _decimal_text(total_quantity),
            "outbound_quantity_total": _outbound_text(outbound_quantity_total),
            "withdrawn_quantity_total": _outbound_text(
                withdrawn_quantity_total
            ),
            "remaining_quantity_total": _decimal_text(remaining_quantity_total),
            "stock_status": _stock_status(
                outbound=outbound_quantity_total,
                remaining=remaining_quantity_total,
            ),
            "item_count": len(source_rows),
            "item_names": item_names,
            "drawing_nos": drawing_nos,
            "sources": sorted_sources,
            "import_ids": import_ids,
            "delivery_note_nos": sorted(
                {receipt.delivery_note_no for receipt in receipt_rows}
            ),
            "received_by": latest_receipt.recorded_by,
            "received_at": _iso(latest_receipt.recorded_at),
            "specifications": specifications,
            "withdrawals": withdrawals,
        }
        result.append(
            {
                **object_payload,
                "_receipts": receipt_rows,
                "_sources": source_rows,
                "_updated_at": latest_receipt.recorded_at,
                "_storage_moves": storage_moves,
                "_location_events": location_events,
            }
        )
    reconcile_keys = (
        set(outbound_by_object_spec)
        | set(returned_by_object_spec)
        | set(withdrawn_by_object_spec)
    )
    for key in reconcile_keys:
        reconciled_object_id, spec = key
        actual_total = actual_by_object_spec.get(key, Decimal("0"))
        _ensure_stock_reconciles(
            object_id=reconciled_object_id,
            material_spec=spec,
            actual=actual_total,
            outbound=outbound_by_object_spec.get(key, Decimal("0")),
            returned=returned_by_object_spec.get(key, Decimal("0")),
            withdrawn=withdrawn_by_object_spec.get(key, Decimal("0")),
        )
    result.sort(
        key=lambda item: (
            -_timestamp(item["_updated_at"]),
            item["object_id"],
        )
    )
    return result


def _timestamp(value: Any) -> float:
    if isinstance(value, datetime):
        return value.timestamp()
    return 0.0


def _object_matches(
    obj: dict[str, Any],
    *,
    q: str | None,
    has_pallet: bool | None,
    location_missing: bool,
    actual_storage_locations: tuple[str, ...],
    delivery_note_nos: tuple[str, ...],
    import_ids: tuple[str, ...],
    ship_nos: tuple[str, ...] = (),
    pallet_nos: tuple[str, ...] = (),
    drawing_nos: tuple[str, ...] = (),
    item_names: tuple[str, ...] = (),
    material_specs: tuple[str, ...] = (),
    object_types: tuple[str, ...] = (),
    stock_statuses: tuple[str, ...] = (),
) -> bool:
    if has_pallet is True and not obj["has_pallet"]:
        return False
    if has_pallet is False and obj["has_pallet"]:
        return False
    locations = obj["actual_storage_locations"]
    if actual_storage_locations:
        selected_location_matches = any(
            value in locations for value in actual_storage_locations
        )
        missing_location_matches = location_missing and not locations
        if not (selected_location_matches or missing_location_matches):
            return False
    elif location_missing and locations:
        return False
    if delivery_note_nos and not any(
        note in obj["delivery_note_nos"] for note in delivery_note_nos
    ):
        return False
    if import_ids and not any(
        import_id in obj["import_ids"] for import_id in import_ids
    ):
        return False
    if object_types and obj["object_type"] not in object_types:
        return False
    if stock_statuses and obj["stock_status"] not in stock_statuses:
        return False

    def text_matches(
        values: tuple[str, ...], haystack: list[str | None]
    ) -> bool:
        if not values:
            return True
        needles = {value.strip().casefold() for value in values}
        candidates = [
            candidate.strip().casefold()
            for candidate in haystack
            if isinstance(candidate, str) and candidate.strip()
        ]
        return any(needle == candidate for needle in needles for candidate in candidates)

    if not text_matches(ship_nos, [obj["ship_no"]]):
        return False
    if not text_matches(pallet_nos, [obj["pallet_no"]]):
        return False
    if not text_matches(drawing_nos, [obj["drawing_no"]]):
        return False
    if not text_matches(item_names, [obj["item_name"]]):
        return False
    if not text_matches(
        material_specs,
        [spec["material_spec"] for spec in obj["specifications"]],
    ):
        return False
    if q:
        needle = q.casefold()
        haystack: list[str] = [
            obj["ship_no"] or "",
            obj["pallet_no"] or "",
            obj["drawing_no"] or "",
            obj["item_name"] or "",
            *obj["item_names"],
            *obj["drawing_nos"],
            *obj["delivery_note_nos"],
        ]
        for spec in obj["specifications"]:
            haystack.append(spec["material_spec"] or "")
        haystack.extend(
            location or "" for location in obj["actual_storage_locations"]
        )
        for source in obj["_sources"]:
            haystack.extend(
                [
                    source.pallet_no or "",
                    source.drawing_no or "",
                    source.item_name or "",
                    source.pallet_description or "",
                    source.source_file_name or "",
                    source.source_sheet_name or "",
                ]
            )
        if not any(needle in value.casefold() for value in haystack):
            return False
    return True


def _public_object(obj: dict[str, Any]) -> dict[str, Any]:
    payload = {key: value for key, value in obj.items() if not key.startswith("_")}
    payload["storage_moves"] = obj["_storage_moves"]
    return payload


def get_prewarehouse_in_stock_filter_options(
    db, *, warehouse_id: int
) -> dict[str, Any]:
    """Return read-only column option values from the current warehouse model."""

    objects = _load_objects(db, warehouse_id=warehouse_id)
    buckets: dict[str, set[str]] = {
        "ship_no": set(),
        "pallet_no": set(),
        "drawing_no": set(),
        "item_name": set(),
        "material_spec": set(),
        "delivery_note_no": set(),
        "import_id": set(),
        "actual_storage_location": set(),
    }

    def add(bucket: str, value: Any) -> None:
        if isinstance(value, str):
            cleaned = value.strip()
            if cleaned:
                buckets[bucket].add(cleaned)

    for obj in objects:
        add("ship_no", obj.get("ship_no"))
        add("pallet_no", obj.get("pallet_no"))
        add("drawing_no", obj.get("drawing_no"))
        add("item_name", obj.get("item_name"))
        for spec in obj.get("specifications", []):
            add("material_spec", spec.get("material_spec"))
        for value in obj.get("delivery_note_nos", []):
            add("delivery_note_no", value)
        for value in obj.get("import_ids", []):
            add("import_id", value)
        for value in obj.get("actual_storage_locations", []):
            add("actual_storage_location", value)

    return {
        "warehouse_id": int(warehouse_id),
        "ship_no": sorted(buckets["ship_no"]),
        "pallet_no": sorted(buckets["pallet_no"]),
        "drawing_no": sorted(buckets["drawing_no"]),
        "item_name": sorted(buckets["item_name"]),
        "material_spec": sorted(buckets["material_spec"]),
        "object_type": sorted(_FILTER_OBJECT_TYPES),
        "stock_status": sorted(_FILTER_STOCK_STATUSES),
        "delivery_note_no": sorted(buckets["delivery_note_no"]),
        "import_id": sorted(buckets["import_id"]),
        "actual_storage_location": sorted(
            buckets["actual_storage_location"]
        ),
    }


def list_prewarehouse_in_stock_objects(
    db,
    *,
    warehouse_id: int,
    limit: int = 50,
    offset: int = 0,
    q: str | None = None,
    has_pallet: bool | None = None,
    location_missing: bool = False,
    actual_storage_locations: tuple[str, ...] = (),
    delivery_note_nos: tuple[str, ...] = (),
    import_ids: tuple[str, ...] = (),
    ship_nos: tuple[str, ...] = (),
    pallet_nos: tuple[str, ...] = (),
    drawing_nos: tuple[str, ...] = (),
    item_names: tuple[str, ...] = (),
    material_specs: tuple[str, ...] = (),
    object_types: tuple[str, ...] = (),
    stock_statuses: tuple[str, ...] = (),
) -> dict[str, Any]:
    objects = _load_objects(db, warehouse_id=warehouse_id)
    normalized = normalize_prewarehouse_in_stock_filters(
        ship_no=ship_nos,
        pallet_no=pallet_nos,
        drawing_no=drawing_nos,
        item_name=item_names,
        material_spec=material_specs,
        object_type=object_types,
        stock_status=stock_statuses,
    )
    filtered = [
        obj
        for obj in objects
        if _object_matches(
            obj,
            q=q,
            has_pallet=has_pallet,
            location_missing=location_missing,
            actual_storage_locations=actual_storage_locations,
            delivery_note_nos=delivery_note_nos,
            import_ids=import_ids,
            **normalized,
        )
    ]
    return {
        "warehouse_id": warehouse_id,
        "objects": [_public_object(obj) for obj in filtered[offset : offset + limit]],
        "total": len(filtered),
        "limit": limit,
        "offset": offset,
    }


def get_prewarehouse_in_stock_object(
    db, *, object_id: str
) -> dict[str, Any] | None:
    canonical_object_id = _canonical_object_id(object_id)
    if canonical_object_id is None:
        return None
    parsed = parse_prewarehouse_in_stock_object_id(canonical_object_id)
    if parsed is None:
        return None
    _kind, warehouse_id = parsed
    objects = _load_objects(db, warehouse_id=warehouse_id)
    obj = next(
        (item for item in objects if item["object_id"] == canonical_object_id),
        None,
    )
    if obj is None:
        return None
    public = _public_object(obj)
    receipt_spec_by_receipt: dict[str, str | None] = {}
    for receipt in obj["_receipts"]:
        receipt_spec_by_receipt[str(receipt.receipt_id)] = receipt.material_spec
    source_payloads = []
    for source in obj["_sources"]:
        payload = _source_payload(source)
        payload["material_spec"] = receipt_spec_by_receipt.get(
            payload["receipt_id"]
        )
        source_payloads.append(payload)
    source_payloads.sort(
        key=lambda item: (
            item["delivery_note_no"],
            item["import_id"],
            item["source_row_no"],
            item["line_kind"],
            item["line_id"],
            item["snapshot_id"],
        )
    )
    items = source_payloads
    return {
        "object": public,
        "specifications": public["specifications"],
        "items": items,
        "sources": public["sources"],
    }


def get_prewarehouse_in_stock_object_warehouse_id(
    db, *, object_id: str
) -> int | None:
    parsed = parse_prewarehouse_in_stock_object_id(object_id)
    return parsed[1] if parsed is not None else None


def list_prewarehouse_in_stock_locations(
    db,
    *,
    warehouse_id: int,
    q: str | None = None,
    has_pallet: bool | None = None,
    delivery_note_nos: tuple[str, ...] = (),
    import_ids: tuple[str, ...] = (),
    ship_nos: tuple[str, ...] = (),
    pallet_nos: tuple[str, ...] = (),
    drawing_nos: tuple[str, ...] = (),
    item_names: tuple[str, ...] = (),
    material_specs: tuple[str, ...] = (),
    object_types: tuple[str, ...] = (),
    stock_statuses: tuple[str, ...] = (),
) -> dict[str, Any]:
    objects = _load_objects(db, warehouse_id=warehouse_id)
    normalized = normalize_prewarehouse_in_stock_filters(
        ship_no=ship_nos,
        pallet_no=pallet_nos,
        drawing_no=drawing_nos,
        item_name=item_names,
        material_spec=material_specs,
        object_type=object_types,
        stock_status=stock_statuses,
    )
    filtered = [
        obj
        for obj in objects
        if _object_matches(
            obj,
            q=q,
            has_pallet=has_pallet,
            location_missing=False,
            actual_storage_locations=(),
            delivery_note_nos=delivery_note_nos,
            import_ids=import_ids,
            **normalized,
        )
    ]
    stats: dict[str, dict[str, Any]] = {}
    for obj in filtered:
        # Location totals are net of confirmed B186 returns. Returns are held
        # per object/spec, while a receipt records the original location; for
        # the rare multi-location receipt set attribute the return against the
        # latest receipts first so every location total remains deterministic.
        return_reductions: dict[str, Decimal] = {}
        for spec in obj["specifications"]:
            returned_total = (
                Decimal(spec["actual_quantity"])
                - Decimal(spec["outbound_quantity"])
                - Decimal(spec["remaining_quantity"])
            )
            if returned_total <= 0:
                continue
            spec_receipts = sorted(
                (
                    receipt
                    for receipt in obj["_receipts"]
                    if receipt.material_spec == spec["material_spec"]
                ),
                key=lambda receipt: (
                    receipt.recorded_at,
                    str(receipt.receipt_id),
                ),
                reverse=True,
            )
            remaining_to_assign = returned_total
            for receipt in spec_receipts:
                if remaining_to_assign <= 0:
                    break
                take = min(
                    Decimal(receipt.actual_quantity), remaining_to_assign
                )
                return_reductions[str(receipt.receipt_id)] = (
                    return_reductions.get(str(receipt.receipt_id), Decimal("0"))
                    + take
                )
                remaining_to_assign -= take
            if remaining_to_assign != 0:
                raise PreWarehouseInStockInconsistentError(
                    "前置仓在库数据不一致：无法将退回量归到原 receipt 库位"
                )
        receipt_sources = {
            str(receipt.receipt_id): len(
                [s for s in obj["_sources"] if str(s.receipt_id) == str(receipt.receipt_id)]
            )
            for receipt in obj["_receipts"]
        }
        if obj.get("_location_events"):
            location = obj["actual_storage_locations"][0]
            entry = stats.setdefault(
                location,
                {
                    "_object_ids": set(),
                    "actual_storage_location": location,
                    "object_count": 0,
                    "item_count": 0,
                    "actual_quantity_total": Decimal("0"),
                },
            )
            entry["_object_ids"].add(obj["object_id"])
            entry["item_count"] += sum(receipt_sources.values())
            entry["actual_quantity_total"] += sum(
                (
                    Decimal(receipt.actual_quantity)
                    - return_reductions.get(str(receipt.receipt_id), Decimal("0"))
                    for receipt in obj["_receipts"]
                ),
                Decimal("0"),
            )
            continue
        for receipt in obj["_receipts"]:
            location = receipt.actual_storage_location
            entry = stats.setdefault(
                location,
                {
                    "_object_ids": set(),
                    "actual_storage_location": location,
                    "object_count": 0,
                    "item_count": 0,
                    "actual_quantity_total": Decimal("0"),
                },
            )
            entry["_object_ids"].add(obj["object_id"])
            entry["item_count"] += receipt_sources[str(receipt.receipt_id)]
            entry["actual_quantity_total"] += (
                Decimal(receipt.actual_quantity)
                - return_reductions.get(str(receipt.receipt_id), Decimal("0"))
            )
    locations = []
    for location in sorted(stats):
        entry = stats[location]
        locations.append(
            {
                "actual_storage_location": location,
                "object_count": len(entry["_object_ids"]),
                "item_count": entry["item_count"],
                "actual_quantity_total": _decimal_text(
                    entry["actual_quantity_total"]
                ),
            }
        )
    return {
        "warehouse_id": warehouse_id,
        "locations": locations,
        "total": len(locations),
    }


def export_prewarehouse_in_stock_csv(
    db,
    *,
    warehouse_id: int,
    q: str | None = None,
    has_pallet: bool | None = None,
    location_missing: bool = False,
    actual_storage_locations: tuple[str, ...] = (),
    delivery_note_nos: tuple[str, ...] = (),
    import_ids: tuple[str, ...] = (),
    ship_nos: tuple[str, ...] = (),
    pallet_nos: tuple[str, ...] = (),
    drawing_nos: tuple[str, ...] = (),
    item_names: tuple[str, ...] = (),
    material_specs: tuple[str, ...] = (),
    object_types: tuple[str, ...] = (),
    stock_statuses: tuple[str, ...] = (),
) -> str:
    """Return a UTF-8 BOM CSV with one row per filtered stock object × spec.

    The read model and filters are the same ones used by the list endpoint;
    limit/offset are deliberately not accepted here, so every matching row is
    exported. Nothing is written to the database or audit log.
    """

    normalized = normalize_prewarehouse_in_stock_filters(
        ship_no=ship_nos,
        pallet_no=pallet_nos,
        drawing_no=drawing_nos,
        item_name=item_names,
        material_spec=material_specs,
        object_type=object_types,
        stock_status=stock_statuses,
    )
    objects = _load_objects(db, warehouse_id=warehouse_id)
    filtered = [
        obj
        for obj in objects
        if _object_matches(
            obj,
            q=q,
            has_pallet=has_pallet,
            location_missing=location_missing,
            actual_storage_locations=actual_storage_locations,
            delivery_note_nos=delivery_note_nos,
            import_ids=import_ids,
            **normalized,
        )
    ]
    buffer = io.StringIO(newline="")
    writer = csv.writer(buffer, lineterminator="\r\n")
    writer.writerow(IN_STOCK_EXPORT_HEADERS)
    for obj in filtered:
        current_locations = "、".join(obj["actual_storage_locations"])
        original_locations = "、".join(
            sorted(
                {
                    receipt.actual_storage_location
                    for receipt in obj["_receipts"]
                    if receipt.actual_storage_location
                }
            )
        )
        delivery_notes = "、".join(obj["delivery_note_nos"])
        import_ids_text = "、".join(obj["import_ids"])
        for spec in obj["specifications"]:
            writer.writerow(
                [
                    str(warehouse_id),
                    obj["object_id"],
                    obj["object_type"],
                    obj["ship_no"] or "",
                    obj["pallet_no"] or "",
                    obj["drawing_no"] or "",
                    obj["item_name"] or "",
                    spec["material_spec"] or "",
                    spec["actual_quantity"] or "",
                    spec["outbound_quantity"],
                    spec["withdrawn_quantity"],
                    spec["remaining_quantity"],
                    spec["stock_status"],
                    current_locations,
                    original_locations,
                    delivery_notes,
                    import_ids_text,
                ]
            )
    return "\ufeff" + buffer.getvalue()

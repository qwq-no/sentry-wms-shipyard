"""Read-only in-stock facts for received prewarehouse pallet groups.

The three views in this module share the same in-stock predicates and object
set. Inventory is intentionally limited to a receipt header plus positive
actual item quantities; legacy listed/outbound/inventory values are never
read here.
"""

from __future__ import annotations

from datetime import date, datetime
from decimal import Decimal
from typing import Any

from sqlalchemy import text


_IN_STOCK_ROWS_CTE = """
    WITH in_stock_rows AS (
        SELECT i.item_id,
               i.group_id,
               i.source_row_no,
               i.drawing_no,
               i.item_name,
               i.unit,
               i.actual_quantity,
               i.delivery_note_no,
               i.po_no,
               i.po_line_no,
               i.change_order_no,
               i.supplier,
               i.receipt_date,
               i.remark
          FROM shipyard_prewarehouse_items i
          JOIN shipyard_prewarehouse_receipts r
            ON r.group_id = i.group_id
         WHERE i.actual_quantity > 0
    )
"""

_IN_STOCK_CTE = (
    _IN_STOCK_ROWS_CTE
    + """
    , in_stock_objects AS (
        SELECT g.group_id,
               g.import_id,
               g.warehouse_id,
               g.ship_no,
               g.pallet_no,
               r.receipt_id,
               r.received_by,
               r.received_at,
               r.actual_storage_location,
               s.source_file_name,
               COUNT(i.item_id)::int AS item_count,
               SUM(i.actual_quantity) AS actual_quantity_total
          FROM shipyard_prewarehouse_pallet_groups g
          JOIN shipyard_prewarehouse_receipts r
            ON r.group_id = g.group_id
           AND r.warehouse_id = g.warehouse_id
          JOIN shipyard_prewarehouse_imports s
            ON s.import_id = g.import_id
          JOIN in_stock_rows i
            ON i.group_id = g.group_id
         GROUP BY g.group_id, s.import_id, r.receipt_id
    )
"""
)

_OBJECT_FIELDS = """
    o.group_id,
    o.import_id,
    o.warehouse_id,
    o.ship_no,
    o.pallet_no,
    o.receipt_id,
    o.received_by,
    o.received_at,
    o.actual_storage_location,
    o.source_file_name,
    o.item_count,
    o.actual_quantity_total
"""

_ITEM_FIELDS = """
    i.item_id,
    i.group_id,
    i.source_row_no,
    i.drawing_no,
    i.item_name,
    i.unit,
    i.actual_quantity,
    i.delivery_note_no,
    i.po_no,
    i.po_line_no,
    i.change_order_no,
    i.supplier,
    i.receipt_date,
    i.remark
"""


def _decimal_text(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, Decimal):
        return format(value, "f")
    return str(value)


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    return str(value)


def _add_in_values(
    column: str,
    values: tuple[str, ...],
    *,
    prefix: str,
    params: dict[str, Any],
) -> str:
    placeholders: list[str] = []
    for index, value in enumerate(dict.fromkeys(values)):
        key = f"{prefix}_{index}"
        params[key] = value
        placeholders.append(f":{key}")
    return f"{column} IN ({', '.join(placeholders)})"


def _build_object_filters(
    *,
    warehouse_id: int,
    q: str | None,
    has_pallet: bool | None,
    location_missing: bool,
    actual_storage_locations: tuple[str, ...] = (),
    delivery_note_nos: tuple[str, ...] = (),
    import_ids: tuple[str, ...] = (),
    include_location: bool = True,
) -> tuple[str, dict[str, Any]]:
    """Return the shared filtered-object predicate and its bind parameters."""

    filters = ["o.warehouse_id = :warehouse_id"]
    params: dict[str, Any] = {"warehouse_id": warehouse_id}

    if has_pallet is False:
        # Only real pallet groups exist today. Keep false as a valid, empty
        # selection rather than fabricating a pallet-less object.
        filters.append("FALSE")

    if include_location:
        if actual_storage_locations:
            location_sql = _add_in_values(
                "o.actual_storage_location",
                actual_storage_locations,
                prefix="location",
                params=params,
            )
            if location_missing:
                location_sql = (
                    f"({location_sql} OR o.actual_storage_location IS NULL)"
                )
            filters.append(location_sql)
        elif location_missing:
            filters.append("o.actual_storage_location IS NULL")

    if delivery_note_nos:
        notes_sql = _add_in_values(
            "f.delivery_note_no",
            delivery_note_nos,
            prefix="delivery_note",
            params=params,
        )
        filters.append(
            "EXISTS ("
            "SELECT 1 FROM in_stock_rows f "
            "WHERE f.group_id = o.group_id AND "
            f"{notes_sql})"
        )

    if import_ids:
        filters.append(
            _add_in_values(
                "o.import_id",
                import_ids,
                prefix="import_id",
                params=params,
            )
        )

    if q:
        params["q"] = q
        filters.append(
            "(POSITION(LOWER(:q) IN LOWER(o.ship_no)) > 0 "
            "OR POSITION(LOWER(:q) IN LOWER(o.pallet_no)) > 0 "
            "OR EXISTS ("
            "SELECT 1 FROM in_stock_rows fq "
            "WHERE fq.group_id = o.group_id AND ("
            "POSITION(LOWER(:q) IN LOWER(fq.item_name)) > 0 "
            "OR POSITION(LOWER(:q) IN LOWER(COALESCE(fq.drawing_no, ''))) > 0"
            ")))"
        )

    return " AND ".join(filters), params


def _object_payload(row: Any, item_names: list[str]) -> dict[str, Any]:
    return {
        "object_type": "PALLET_GROUP",
        "object_id": str(row.group_id),
        "group_id": str(row.group_id),
        "has_pallet": True,
        "ship_no": row.ship_no,
        "pallet_no": row.pallet_no,
        "actual_storage_location": row.actual_storage_location,
        "item_count": int(row.item_count),
        "actual_quantity_total": _decimal_text(row.actual_quantity_total),
        "item_names": item_names,
        "received_at": _iso(row.received_at),
        "received_by": row.received_by,
        "import_id": str(row.import_id),
        "source_file_name": row.source_file_name,
    }


def _item_payload(row: Any) -> dict[str, Any]:
    return {
        "item_id": str(row.item_id),
        "group_id": str(row.group_id),
        "source_row_no": row.source_row_no,
        "drawing_no": row.drawing_no,
        "item_name": row.item_name,
        "unit": row.unit,
        "actual_quantity": _decimal_text(row.actual_quantity),
        "delivery_note_no": row.delivery_note_no,
        "po_no": row.po_no,
        "po_line_no": row.po_line_no,
        "change_order_no": row.change_order_no,
        "supplier": row.supplier,
        "receipt_date": _iso(row.receipt_date),
        "remark": row.remark,
    }


def _receipt_payload(row: Any) -> dict[str, Any] | None:
    if row is None:
        return None
    return {
        "receipt_id": str(row.receipt_id),
        "group_id": str(row.group_id),
        "warehouse_id": int(row.warehouse_id),
        "received_by": row.received_by,
        "received_at": _iso(row.received_at),
        "note": row.note,
        "actual_storage_location": row.actual_storage_location,
    }


def _source_payload(row: Any) -> dict[str, Any] | None:
    if row is None:
        return None
    return {
        "import_id": str(row.import_id),
        "source_file_name": row.source_file_name,
        "source_sheet_name": row.source_sheet_name,
        "imported_by": row.imported_by,
        "imported_at": _iso(row.imported_at),
    }


def _item_names_by_group(
    db, group_ids: list[str]
) -> dict[str, list[str]]:
    names = {group_id: [] for group_id in group_ids}
    if not group_ids:
        return names

    params: dict[str, Any] = {}
    group_placeholders: list[str] = []
    for index, group_id in enumerate(group_ids):
        key = f"group_{index}"
        params[key] = group_id
        group_placeholders.append(f":{key}")

    rows = db.execute(
        text(
            _IN_STOCK_ROWS_CTE
            + f"""
            SELECT i.group_id, i.item_name
              FROM in_stock_rows i
             WHERE i.group_id IN ({', '.join(group_placeholders)})
             ORDER BY i.group_id ASC, i.source_row_no ASC, i.item_id ASC
            """
        ),
        params,
    ).fetchall()
    for row in rows:
        entry = names[str(row.group_id)]
        if row.item_name not in entry:
            entry.append(row.item_name)
    return names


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
) -> dict[str, Any]:
    where_clause, params = _build_object_filters(
        warehouse_id=warehouse_id,
        q=q,
        has_pallet=has_pallet,
        location_missing=location_missing,
        actual_storage_locations=actual_storage_locations,
        delivery_note_nos=delivery_note_nos,
        import_ids=import_ids,
    )
    total = int(
        db.execute(
            text(
                _IN_STOCK_CTE
                + f"""
                SELECT COUNT(*)::int
                  FROM in_stock_objects o
                 WHERE {where_clause}
                """
            ),
            params,
        ).scalar_one()
    )
    rows = db.execute(
        text(
            _IN_STOCK_CTE
            + f"""
            SELECT {_OBJECT_FIELDS}
              FROM in_stock_objects o
             WHERE {where_clause}
             ORDER BY o.received_at DESC, o.group_id ASC
             LIMIT :limit OFFSET :offset
            """
        ),
        {**params, "limit": limit, "offset": offset},
    ).fetchall()
    group_ids = [str(row.group_id) for row in rows]
    item_names = _item_names_by_group(db, group_ids)
    return {
        "warehouse_id": warehouse_id,
        "objects": [
            _object_payload(row, item_names[str(row.group_id)])
            for row in rows
        ],
        "total": total,
        "limit": limit,
        "offset": offset,
    }


def get_prewarehouse_in_stock_object(
    db, *, group_id: str
) -> dict[str, Any] | None:
    row = db.execute(
        text(
            _IN_STOCK_CTE
            + f"""
            SELECT {_OBJECT_FIELDS}
              FROM in_stock_objects o
             WHERE o.group_id = :group_id
            """
        ),
        {"group_id": group_id},
    ).fetchone()
    if row is None:
        return None

    item_rows = db.execute(
        text(
            _IN_STOCK_ROWS_CTE
            + f"""
            SELECT {_ITEM_FIELDS}
              FROM in_stock_rows i
             WHERE i.group_id = :group_id
             ORDER BY i.source_row_no ASC, i.item_id ASC
            """
        ),
        {"group_id": group_id},
    ).fetchall()
    items = [_item_payload(item) for item in item_rows]
    item_names: list[str] = []
    for item in items:
        if item["item_name"] not in item_names:
            item_names.append(item["item_name"])

    receipt_row = db.execute(
        text(
            """
            SELECT receipt_id, group_id, warehouse_id, received_by,
                   received_at, note, actual_storage_location
              FROM shipyard_prewarehouse_receipts
             WHERE group_id = :group_id
            """
        ),
        {"group_id": group_id},
    ).fetchone()
    source_row = db.execute(
        text(
            """
            SELECT import_id, source_file_name, source_sheet_name,
                   imported_by, imported_at
              FROM shipyard_prewarehouse_imports
             WHERE import_id = :import_id
            """
        ),
        {"import_id": row.import_id},
    ).fetchone()
    return {
        "object": _object_payload(row, item_names),
        "items": items,
        "receipt": _receipt_payload(receipt_row),
        "source": _source_payload(source_row),
    }


def list_prewarehouse_in_stock_locations(
    db,
    *,
    warehouse_id: int,
    q: str | None = None,
    has_pallet: bool | None = None,
    delivery_note_nos: tuple[str, ...] = (),
    import_ids: tuple[str, ...] = (),
) -> dict[str, Any]:
    where_clause, params = _build_object_filters(
        warehouse_id=warehouse_id,
        q=q,
        has_pallet=has_pallet,
        location_missing=False,
        delivery_note_nos=delivery_note_nos,
        import_ids=import_ids,
        include_location=False,
    )
    rows = db.execute(
        text(
            _IN_STOCK_CTE
            + f"""
            SELECT o.actual_storage_location,
                   COUNT(*)::int AS object_count,
                   COALESCE(SUM(o.item_count), 0)::int AS item_count,
                   SUM(o.actual_quantity_total) AS actual_quantity_total
              FROM in_stock_objects o
             WHERE {where_clause}
             GROUP BY o.actual_storage_location
             ORDER BY o.actual_storage_location ASC NULLS LAST
            """
        ),
        params,
    ).fetchall()
    locations = [
        {
            "actual_storage_location": row.actual_storage_location,
            "object_count": int(row.object_count),
            "item_count": int(row.item_count),
            "actual_quantity_total": _decimal_text(
                row.actual_quantity_total
            ),
        }
        for row in rows
    ]
    return {
        "warehouse_id": warehouse_id,
        "locations": locations,
        "total": len(locations),
    }

"""Read-only in-stock facts for drawing groups and uncovered legacy receipts.

The three views share one object set derived at read time. A positive
drawing-count registration is one whole DRAWING_GROUP or MANUAL_GROUP object,
using its single recorded total without allocating it to snapshot lines.
Positive legacy receipt rows remain only when no drawing-count snapshot covers
the same pallet item. No table is written and legacy
listed/difference/inventory/outbound quantities are never read.
"""

from __future__ import annotations

from datetime import date, datetime
from decimal import Decimal
from typing import Any
from uuid import UUID

from sqlalchemy import text

from services.shipyard.prewarehouse_drawing_label_photo_service import (
    list_prewarehouse_drawing_label_photos_for_record,
)


_IN_STOCK_ROWS_CTE = """
    WITH in_stock_rows AS (
        SELECT
            'DRAWING_COUNT'::text AS source_kind,
            s.warehouse_id,
            CASE r.group_kind
                WHEN 'DRAWING' THEN 'DRAWING_GROUP'
                ELSE 'MANUAL_GROUP'
            END::text AS object_type,
            ('drawing:' || r.record_id::text)::text AS object_id,
            NULL::uuid AS group_id,
            NULL::uuid AS pool_id,
            r.ship_no::text AS ship_no,
            NULL::text AS pallet_no,
            CASE
                WHEN r.group_kind = 'MANUAL' THEN r.drawing_key
                ELSE NULL::varchar(500)
            END::text AS object_item_name,
            NULL::text AS object_specification,
            CASE
                WHEN r.group_kind = 'DRAWING' THEN r.drawing_key
                ELSE NULL::varchar(255)
            END::text AS object_drawing_no,
            r.actual_storage_location::text AS actual_storage_location,
            r.recorded_by::text AS received_by,
            r.recorded_at AS received_at,
            r.record_id,
            NULL::uuid AS receipt_id,
            r.actual_quantity AS group_actual_quantity,
            l.import_id,
            imp.source_file_name::text AS source_file_name,
            imp.source_sheet_name::text AS source_sheet_name,
            l.snapshot_id,
            COALESCE(l.pallet_item_id, l.pool_line_id)::uuid AS line_id,
            l.line_kind::text AS line_kind,
            l.pallet_item_id AS item_id,
            l.pool_line_id,
            l.pallet_group_id AS line_group_id,
            l.pool_id AS line_pool_id,
            l.source_row_no::int AS source_row_no,
            l.pallet_no::text AS line_pallet_no,
            l.pallet_description::text AS pallet_description,
            l.drawing_no::text AS drawing_no,
            l.item_name::text AS item_name,
            l.unit::text AS unit,
            l.listed_quantity AS listed_quantity,
            NULL::numeric AS actual_quantity,
            l.delivery_note_no::text AS delivery_note_no,
            NULL::text AS po_no,
            NULL::text AS po_line_no,
            NULL::text AS change_order_no,
            NULL::text AS supplier,
            NULL::date AS receipt_date,
            NULL::text AS remark
          FROM shipyard_prewarehouse_drawing_count_lines l
          JOIN shipyard_prewarehouse_drawing_count_records r
            ON r.record_id = l.record_id
          JOIN shipyard_prewarehouse_drawing_count_sessions s
            ON s.session_id = r.session_id
          JOIN shipyard_prewarehouse_imports imp
            ON imp.import_id = l.import_id
         WHERE r.actual_quantity > 0

        UNION ALL

        SELECT
            'LEGACY_RECEIPT'::text AS source_kind,
            g.warehouse_id,
            'PALLET_GROUP'::text AS object_type,
            g.group_id::text AS object_id,
            g.group_id,
            NULL::uuid AS pool_id,
            g.ship_no::text AS ship_no,
            g.pallet_no::text AS pallet_no,
            NULL::text AS object_item_name,
            NULL::text AS object_specification,
            NULL::text AS object_drawing_no,
            r.actual_storage_location::text AS actual_storage_location,
            r.received_by::text AS received_by,
            r.received_at,
            NULL::uuid AS record_id,
            r.receipt_id,
            NULL::numeric AS group_actual_quantity,
            imp.import_id,
            imp.source_file_name::text AS source_file_name,
            imp.source_sheet_name::text AS source_sheet_name,
            NULL::uuid AS snapshot_id,
            i.item_id AS line_id,
            'PALLET_ITEM'::text AS line_kind,
            i.item_id,
            NULL::uuid AS pool_line_id,
            i.group_id AS line_group_id,
            NULL::uuid AS line_pool_id,
            i.source_row_no,
            g.pallet_no::text AS line_pallet_no,
            COALESCE(i.pallet_description, g.pallet_description)::text AS pallet_description,
            i.drawing_no::text AS drawing_no,
            i.item_name::text AS item_name,
            i.unit::text AS unit,
            NULL::numeric AS listed_quantity,
            i.actual_quantity,
            i.delivery_note_no::text AS delivery_note_no,
            i.po_no::text AS po_no,
            i.po_line_no::text AS po_line_no,
            i.change_order_no::text AS change_order_no,
            i.supplier::text AS supplier,
            i.receipt_date,
            i.remark::text AS remark
          FROM shipyard_prewarehouse_items i
          JOIN shipyard_prewarehouse_pallet_groups g
            ON g.group_id = i.group_id
          JOIN shipyard_prewarehouse_receipts r
            ON r.group_id = g.group_id
           AND r.warehouse_id = g.warehouse_id
          JOIN shipyard_prewarehouse_imports imp
            ON imp.import_id = i.import_id
         WHERE i.actual_quantity > 0
           AND NOT EXISTS (
               SELECT 1
                 FROM shipyard_prewarehouse_drawing_count_lines covered
                WHERE covered.pallet_item_id = i.item_id
           )
    )
"""


_IN_STOCK_CTE = (
    _IN_STOCK_ROWS_CTE
    + """
    , in_stock_objects AS (
        SELECT
            r.warehouse_id,
            r.source_kind,
            r.object_type,
            r.object_id,
            r.group_id,
            r.pool_id,
            r.ship_no,
            r.pallet_no,
            r.object_item_name AS item_name,
            r.object_specification AS specification,
            r.object_drawing_no AS drawing_no,
            r.actual_storage_location,
            r.received_by,
            r.received_at,
            r.receipt_id,
            r.record_id,
            BOOL_OR(
                CASE
                    WHEN r.source_kind = 'LEGACY_RECEIPT' THEN TRUE
                    ELSE (
                        r.line_pallet_no IS NOT NULL
                        AND btrim(r.line_pallet_no) <> ''
                        AND btrim(r.line_pallet_no) NOT IN ('/', '／')
                    )
                END
            )::boolean AS has_pallet,
            COUNT(*)::int AS item_count,
            CASE
                WHEN r.source_kind = 'DRAWING_COUNT'
                    THEN MAX(r.group_actual_quantity)
                ELSE SUM(r.actual_quantity)
            END AS actual_quantity_total
          FROM in_stock_rows r
         GROUP BY
            r.warehouse_id,
            r.source_kind,
            r.object_type,
            r.object_id,
            r.group_id,
            r.pool_id,
            r.ship_no,
            r.pallet_no,
            r.object_item_name,
            r.object_specification,
            r.object_drawing_no,
            r.actual_storage_location,
            r.received_by,
            r.received_at,
            r.receipt_id,
            r.record_id
    )
"""
)


_OBJECT_FIELDS = """
    o.source_kind,
    o.object_type,
    o.object_id,
    o.group_id,
    o.pool_id,
    o.ship_no,
    o.pallet_no,
    o.item_name,
    o.specification,
    o.drawing_no,
    o.actual_storage_location,
    o.received_by,
    o.received_at,
    o.receipt_id,
    o.record_id,
    o.has_pallet,
    o.item_count,
    o.actual_quantity_total
"""

_ITEM_FIELDS = """
    r.source_kind,
    r.object_id,
    r.line_id,
    r.line_kind,
    r.snapshot_id,
    r.group_id,
    r.pool_id,
    r.item_id,
    r.pool_line_id,
    r.line_group_id,
    r.line_pool_id,
    r.import_id,
    r.source_file_name,
    r.source_sheet_name,
    r.source_row_no,
    r.line_pallet_no,
    r.pallet_description,
    r.drawing_no,
    r.item_name,
    r.unit,
    r.listed_quantity,
    r.actual_quantity,
    r.delivery_note_no,
    r.po_no,
    r.po_line_no,
    r.change_order_no,
    r.supplier,
    r.receipt_date,
    r.remark,
    r.object_item_name,
    r.object_specification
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


def _uuid_text(value: Any) -> str | None:
    if value is None:
        return None
    return str(value)


def _canonical_object_id(object_id: str) -> str | None:
    if object_id.startswith("drawing:"):
        try:
            return "drawing:" + str(UUID(object_id[len("drawing:") :]))
        except (TypeError, ValueError, AttributeError):
            return None
    try:
        return str(UUID(object_id))
    except (TypeError, ValueError, AttributeError):
        return None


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

    if has_pallet is True:
        filters.append("o.has_pallet = TRUE")
    elif has_pallet is False:
        filters.append("o.has_pallet = FALSE")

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
            "WHERE f.source_kind = o.source_kind "
            "AND f.object_id = o.object_id AND "
            f"{notes_sql})"
        )

    if import_ids:
        imports_sql = _add_in_values(
            "f.import_id::text",
            import_ids,
            prefix="import_id",
            params=params,
        )
        filters.append(
            "EXISTS ("
            "SELECT 1 FROM in_stock_rows f "
            "WHERE f.source_kind = o.source_kind "
            "AND f.object_id = o.object_id AND "
            f"{imports_sql})"
        )

    if q:
        params["q"] = q
        filters.append(
            "(POSITION(LOWER(:q) IN LOWER(COALESCE(o.ship_no, ''))) > 0 "
            "OR POSITION(LOWER(:q) IN LOWER(COALESCE(o.pallet_no, ''))) > 0 "
            "OR POSITION(LOWER(:q) IN LOWER(COALESCE(o.drawing_no, ''))) > 0 "
            "OR POSITION(LOWER(:q) IN LOWER(COALESCE(o.item_name, ''))) > 0 "
            "OR POSITION(LOWER(:q) IN LOWER(COALESCE(o.specification, ''))) > 0 "
            "OR EXISTS ("
            "SELECT 1 FROM in_stock_rows fq "
            "WHERE fq.source_kind = o.source_kind "
            "AND fq.object_id = o.object_id AND ("
            "POSITION(LOWER(:q) IN LOWER(fq.item_name)) > 0 "
            "OR POSITION(LOWER(:q) IN LOWER(COALESCE(fq.line_pallet_no, ''))) > 0 "
            "OR POSITION(LOWER(:q) IN LOWER(COALESCE(fq.drawing_no, ''))) > 0 "
            "OR POSITION(LOWER(:q) IN LOWER(COALESCE(fq.source_file_name, ''))) > 0 "
            "OR POSITION(LOWER(:q) IN LOWER(COALESCE(fq.source_sheet_name, ''))) > 0"
            ")))"
        )

    return " AND ".join(filters), params


def _real_pallet_no(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    text_value = value.strip()
    if not text_value or text_value in ("/", "／"):
        return None
    return text_value


def _build_object_info(rows: list[Any]) -> dict[str, Any]:
    item_names: list[str] = []
    sources: list[dict[str, Any]] = []
    import_ids: list[str] = []
    delivery_note_nos: list[str] = []
    pallet_nos: set[str] = set()
    seen_imports: set[str] = set()
    seen_notes: set[str] = set()
    for row in rows:
        if row.item_name not in item_names:
            item_names.append(row.item_name)
        pallet_no = _real_pallet_no(row.line_pallet_no)
        if pallet_no is not None:
            pallet_nos.add(pallet_no)
        import_id = str(row.import_id)
        if import_id not in seen_imports:
            seen_imports.add(import_id)
            import_ids.append(import_id)
            sources.append(
                {
                    "import_id": import_id,
                    "source_file_name": row.source_file_name,
                    "source_sheet_name": row.source_sheet_name,
                }
            )
        note = row.delivery_note_no
        if note is not None and note.strip() and note not in seen_notes:
            seen_notes.add(note)
            delivery_note_nos.append(note)
    ordered_pallet_nos = sorted(pallet_nos)
    return {
        "item_names": item_names,
        "pallet_nos": ordered_pallet_nos,
        "pallet_no": (
            ordered_pallet_nos[0] if len(ordered_pallet_nos) == 1 else None
        ),
        "import_ids": import_ids,
        "sources": sources,
        "delivery_note_nos": delivery_note_nos,
    }


def _row_info(rows: list[Any]) -> dict[tuple[str, str], dict[str, Any]]:
    grouped: dict[tuple[str, str], list[Any]] = {}
    for row in rows:
        grouped.setdefault((str(row.source_kind), str(row.object_id)), []).append(
            row
        )
    return {
        key: _build_object_info(object_rows)
        for key, object_rows in grouped.items()
    }


def _fetch_object_rows(db, object_keys: list[tuple[str, str]]) -> list[Any]:
    if not object_keys:
        return []
    clauses: list[str] = []
    params: dict[str, Any] = {}
    for index, (source_kind, object_id) in enumerate(dict.fromkeys(object_keys)):
        params[f"source_kind_{index}"] = source_kind
        params[f"object_id_{index}"] = object_id
        clauses.append(
            f"(r.source_kind = :source_kind_{index} "
            f"AND r.object_id = :object_id_{index})"
        )
    return db.execute(
        text(
            _IN_STOCK_CTE
            + f"""
            SELECT {_ITEM_FIELDS}
             FROM in_stock_rows r
             WHERE {' OR '.join(clauses)}
             ORDER BY r.object_id ASC, r.source_kind ASC,
                      r.source_row_no ASC, r.import_id ASC,
                      r.line_kind ASC, r.line_id ASC
            """
        ),
        params,
    ).fetchall()


def _object_payload(row: Any, info: dict[str, Any]) -> dict[str, Any]:
    payload = {
        "source_kind": row.source_kind,
        "object_type": row.object_type,
        "object_id": row.object_id,
        "group_id": _uuid_text(row.group_id),
        "pool_id": _uuid_text(row.pool_id),
        "has_pallet": bool(row.has_pallet),
        "ship_no": row.ship_no,
        "pallet_no": (
            row.pallet_no
            if row.source_kind == "LEGACY_RECEIPT"
            else info["pallet_no"]
        ),
        "pallet_nos": info["pallet_nos"],
        "drawing_no": row.drawing_no,
        "item_name": row.item_name,
        "specification": row.specification,
        "actual_storage_location": row.actual_storage_location,
        "item_count": int(row.item_count),
        "actual_quantity_total": _decimal_text(row.actual_quantity_total),
        "item_names": info["item_names"],
        "received_at": _iso(row.received_at),
        "received_by": row.received_by,
        "import_ids": info["import_ids"],
        "sources": info["sources"],
        "delivery_note_nos": info["delivery_note_nos"],
    }
    if row.source_kind == "LEGACY_RECEIPT":
        # Single-source aliases are kept only for old receipt consumers.
        payload["import_id"] = info["import_ids"][0]
        payload["source_file_name"] = info["sources"][0]["source_file_name"]
    return payload


def _item_payload(row: Any) -> dict[str, Any]:
    if row.source_kind == "DRAWING_COUNT":
        return {
            "source_kind": row.source_kind,
            "line_id": str(row.line_id),
            "line_kind": row.line_kind,
            "snapshot_id": str(row.snapshot_id),
            "group_id": _uuid_text(row.line_group_id),
            "pallet_group_id": _uuid_text(row.line_group_id),
            "item_id": _uuid_text(row.item_id),
            "pool_id": _uuid_text(row.line_pool_id),
            "pool_line_id": _uuid_text(row.pool_line_id),
            "import_id": str(row.import_id),
            "source_file_name": row.source_file_name,
            "source_sheet_name": row.source_sheet_name,
            "source_row_no": int(row.source_row_no),
            "pallet_no": row.line_pallet_no,
            "pallet_description": row.pallet_description,
            "drawing_no": row.drawing_no,
            "item_name": row.item_name,
            "unit": row.unit,
            "listed_quantity": _decimal_text(row.listed_quantity),
            "delivery_note_no": row.delivery_note_no,
        }
    return {
        "line_id": str(row.line_id),
        "line_kind": row.line_kind,
        "source_kind": row.source_kind,
        "group_id": _uuid_text(row.group_id),
        "item_id": _uuid_text(row.item_id),
        "pool_id": _uuid_text(row.pool_id),
        "pool_line_id": _uuid_text(row.pool_line_id),
        "import_id": str(row.import_id),
        "source_file_name": row.source_file_name,
        "source_sheet_name": row.source_sheet_name,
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
        "specification": row.object_specification,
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
             ORDER BY o.received_at DESC, o.object_id ASC
             LIMIT :limit OFFSET :offset
            """
        ),
        {**params, "limit": limit, "offset": offset},
    ).fetchall()
    object_keys = [(str(row.source_kind), str(row.object_id)) for row in rows]
    infos = _row_info(_fetch_object_rows(db, object_keys))
    return {
        "warehouse_id": warehouse_id,
        "objects": [
            _object_payload(row, infos[(str(row.source_kind), str(row.object_id))])
            for row in rows
        ],
        "total": total,
        "limit": limit,
        "offset": offset,
    }


def get_prewarehouse_in_stock_object(
    db, *, object_id: str
) -> dict[str, Any] | None:
    canonical_object_id = _canonical_object_id(object_id)
    if canonical_object_id is None:
        return None
    row = db.execute(
        text(
            _IN_STOCK_CTE
            + f"""
            SELECT {_OBJECT_FIELDS}
              FROM in_stock_objects o
             WHERE o.object_id = :object_id
            """
        ),
        {"object_id": canonical_object_id},
    ).fetchone()
    if row is None:
        return None

    item_rows = _fetch_object_rows(
        db, [(str(row.source_kind), str(row.object_id))]
    )
    info = _row_info(item_rows)[(str(row.source_kind), str(row.object_id))]
    items = [_item_payload(item) for item in item_rows]
    result: dict[str, Any] = {
        "object": _object_payload(row, info),
        "items": items,
        "receipt": None,
        "registration": None,
        "sources": info["sources"],
    }

    if row.source_kind == "LEGACY_RECEIPT":
        receipt_row = db.execute(
            text(
                """
                SELECT receipt_id, group_id, warehouse_id, received_by,
                       received_at, note, actual_storage_location
                  FROM shipyard_prewarehouse_receipts
                 WHERE group_id = :group_id
                """
            ),
            {"group_id": row.group_id},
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
            {"import_id": info["import_ids"][0]},
        ).fetchone()
        result["receipt"] = _receipt_payload(receipt_row)
        result["source"] = _source_payload(source_row)
    else:
        result["registration"] = {
            "record_id": str(row.record_id),
            "actual_quantity": _decimal_text(row.actual_quantity_total),
            "actual_storage_location": row.actual_storage_location,
            "recorded_by": row.received_by,
            "recorded_at": _iso(row.received_at),
            "label_photos": list_prewarehouse_drawing_label_photos_for_record(
                db, record_id=str(row.record_id)
            ),
        }
    return result


def get_prewarehouse_in_stock_object_warehouse_id(
    db, *, object_id: str
) -> int | None:
    """Resolve only the warehouse scope for drawing or legacy object ids."""

    canonical_object_id = _canonical_object_id(object_id)
    if canonical_object_id is None:
        return None
    if canonical_object_id.startswith("drawing:"):
        record_id = canonical_object_id[len("drawing:") :]
        row = db.execute(
            text(
                """
                SELECT s.warehouse_id
                  FROM shipyard_prewarehouse_drawing_count_records r
                  JOIN shipyard_prewarehouse_drawing_count_sessions s
                    ON s.session_id = r.session_id
                 WHERE r.record_id = :record_id
                """
            ),
            {"record_id": record_id},
        ).fetchone()
    else:
        row = db.execute(
            text(
                """
                SELECT warehouse_id
                  FROM shipyard_prewarehouse_pallet_groups
                 WHERE group_id = :group_id
                """
            ),
            {"group_id": canonical_object_id},
        ).fetchone()
    return int(row.warehouse_id) if row is not None else None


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

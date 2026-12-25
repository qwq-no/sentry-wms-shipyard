"""Read-only same-name prewarehouse pools pending actual receipt (B146)."""

from __future__ import annotations

from datetime import date, datetime
from decimal import Decimal
from typing import Any

from sqlalchemy import text


_POOL_FROM = """
    FROM shipyard_prewarehouse_pools p
    JOIN (
        SELECT l.pool_id,
               COUNT(*)::int AS line_count,
               SUM(l.listed_quantity) AS listed_quantity_total,
               COUNT(DISTINCT l.import_id)::int AS import_count
          FROM shipyard_prewarehouse_pool_lines l
         GROUP BY l.pool_id
    ) s ON s.pool_id = p.pool_id
"""

_POOL_FIELDS = """
    p.pool_id,
    p.warehouse_id,
    p.ship_no,
    p.item_name,
    p.specification,
    s.line_count,
    s.listed_quantity_total,
    s.import_count,
    p.created_at,
    p.updated_at
"""

_POOL_LINE_FIELDS = """
    l.line_id,
    l.pool_id,
    l.import_id,
    l.source_row_no,
    l.drawing_no,
    p.item_name,
    l.unit,
    l.weight_kg,
    l.listed_quantity,
    l.delivery_note_no,
    l.po_no,
    l.po_line_no,
    l.change_order_no,
    l.supplier,
    l.receipt_date,
    l.storage_location,
    l.remark,
    l.raw_data,
    l.created_at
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


def _pool_payload(row: Any) -> dict[str, Any]:
    return {
        "pool_id": str(row.pool_id),
        "warehouse_id": int(row.warehouse_id),
        "ship_no": row.ship_no,
        "item_name": row.item_name,
        "specification": row.specification,
        "line_count": int(row.line_count),
        "listed_quantity_total": _decimal_text(row.listed_quantity_total),
        "import_count": int(row.import_count),
        "created_at": _iso(row.created_at),
        "updated_at": _iso(row.updated_at),
    }


def _pool_line_payload(row: Any) -> dict[str, Any]:
    return {
        "line_id": str(row.line_id),
        "pool_id": str(row.pool_id),
        "import_id": str(row.import_id),
        "source_row_no": row.source_row_no,
        "drawing_no": row.drawing_no,
        "item_name": row.item_name,
        "unit": row.unit,
        "weight_kg": _decimal_text(row.weight_kg),
        "listed_quantity": _decimal_text(row.listed_quantity),
        "delivery_note_no": row.delivery_note_no,
        "po_no": row.po_no,
        "po_line_no": row.po_line_no,
        "change_order_no": row.change_order_no,
        "supplier": row.supplier,
        "receipt_date": _iso(row.receipt_date),
        "storage_location": row.storage_location,
        "remark": row.remark,
        "raw_data": row.raw_data,
        "created_at": _iso(row.created_at),
    }


def _pool_filters(*, warehouse_id: int, q: str | None) -> tuple[str, dict[str, Any]]:
    filters = ["p.warehouse_id = :warehouse_id"]
    params: dict[str, Any] = {"warehouse_id": warehouse_id}
    if q:
        params["q"] = q
        filters.append(
            "(POSITION(LOWER(:q) IN LOWER(p.ship_no)) > 0 "
            "OR POSITION(LOWER(:q) IN LOWER(p.item_name)) > 0 "
            "OR POSITION(LOWER(:q) IN LOWER(p.specification)) > 0)"
        )
    return " AND ".join(filters), params


def list_prewarehouse_pools(
    db,
    *,
    warehouse_id: int,
    limit: int = 50,
    offset: int = 0,
    q: str | None = None,
) -> dict[str, Any]:
    where_clause, params = _pool_filters(warehouse_id=warehouse_id, q=q)
    total = int(
        db.execute(
            text(
                "SELECT COUNT(*)::int "
                + _POOL_FROM
                + f" WHERE {where_clause}"
            ),
            params,
        ).scalar_one()
    )
    rows = db.execute(
        text(
            f"SELECT {_POOL_FIELDS} "
            + _POOL_FROM
            + f"""
              WHERE {where_clause}
              ORDER BY p.ship_no ASC,
                       p.item_name ASC,
                       p.specification ASC,
                       p.pool_id ASC
              LIMIT :limit OFFSET :offset
            """
        ),
        {**params, "limit": limit, "offset": offset},
    ).fetchall()
    return {
        "warehouse_id": warehouse_id,
        "pools": [_pool_payload(row) for row in rows],
        "total": total,
        "limit": limit,
        "offset": offset,
    }


def get_prewarehouse_pool_warehouse_id(db, *, pool_id: str) -> int | None:
    row = db.execute(
        text(
            """
            SELECT warehouse_id
              FROM shipyard_prewarehouse_pools
             WHERE pool_id = :pool_id
            """
        ),
        {"pool_id": pool_id},
    ).fetchone()
    return int(row.warehouse_id) if row is not None else None


def get_prewarehouse_pool(db, *, pool_id: str) -> dict[str, Any] | None:
    pool_row = db.execute(
        text(
            f"SELECT {_POOL_FIELDS} "
            + _POOL_FROM
            + " WHERE p.pool_id = :pool_id"
        ),
        {"pool_id": pool_id},
    ).fetchone()
    if pool_row is None:
        return None
    line_rows = db.execute(
        text(
            f"""
            SELECT {_POOL_LINE_FIELDS}
              FROM shipyard_prewarehouse_pool_lines l
              JOIN shipyard_prewarehouse_pools p ON p.pool_id = l.pool_id
             WHERE l.pool_id = :pool_id
             ORDER BY l.source_row_no ASC, l.line_id ASC
            """
        ),
        {"pool_id": pool_id},
    ).fetchall()
    return {
        "pool": _pool_payload(pool_row),
        "lines": [_pool_line_payload(row) for row in line_rows],
    }

"""B217: read-only list and original-file download for inbound imports.

The records are written only by ``import_prewarehouse_workbook`` in
``prewarehouse_service``. This module never inserts, updates or deletes rows
and never writes an audit log. File bytes are only read for the explicit
download endpoint; the list exposes metadata and deliberately omits both
``source_file_bytes`` and ``source_file_sha256``.
"""

from __future__ import annotations

from datetime import date, datetime
from typing import Any

from sqlalchemy import text
from sqlalchemy.exc import ProgrammingError

from services.shipyard.errors import PreWarehouseInboundImportValidationError


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    return str(value)


def _is_undefined_table(exc: ProgrammingError) -> bool:
    orig = getattr(exc, "orig", None)
    return getattr(orig, "pgcode", None) == "42P01"


def _import_summary(row: Any) -> dict[str, Any]:
    return {
        "import_id": str(row.import_id),
        "warehouse_id": int(row.warehouse_id),
        "source_file_name": row.source_file_name,
        "source_file_size": int(row.source_file_size),
        "source_sheet_name": row.source_sheet_name,
        "header_row_no": int(row.header_row_no),
        "accepted_row_count": int(row.accepted_row_count),
        "pallet_group_count": int(row.pallet_group_count),
        "item_count": int(row.item_count),
        "skipped_no_pallet_count": int(row.skipped_no_pallet_count),
        "pool_count": int(row.pool_count),
        "pool_line_count": int(row.pool_line_count),
        "imported_by": row.imported_by,
        "imported_at": _iso(row.imported_at),
    }


def list_prewarehouse_inbound_imports(
    db,
    *,
    warehouse_id: int,
    limit: int = 50,
    offset: int = 0,
    q: str | None = None,
) -> dict[str, Any]:
    if limit < 1 or limit > 200:
        raise PreWarehouseInboundImportValidationError(
            "limit 必须在 1..200 之间", {"field": "limit"}
        )
    if offset < 0:
        raise PreWarehouseInboundImportValidationError(
            "offset 不能小于 0", {"field": "offset"}
        )
    search = (q or "").strip()
    if len(search) > 200:
        raise PreWarehouseInboundImportValidationError(
            "q 最多 200 个字符", {"field": "q"}
        )

    where = ["warehouse_id = :warehouse_id"]
    params: dict[str, Any] = {"warehouse_id": warehouse_id}
    if search:
        # POSITION/LOWER keeps % and _ literal substrings (unlike LIKE), and
        # matches the three display fields case-insensitively in the database.
        where.append(
            "("
            "POSITION(LOWER(:q) IN LOWER(source_file_name)) > 0"
            " OR POSITION(LOWER(:q) IN LOWER(source_sheet_name)) > 0"
            " OR POSITION(LOWER(:q) IN LOWER(imported_by)) > 0"
            ")"
        )
        params["q"] = search
    where_sql = " WHERE " + " AND ".join(where)
    try:
        total_row = db.execute(
            text(
                "SELECT COUNT(*) AS total"
                " FROM shipyard_prewarehouse_imports" + where_sql
            ),
            params,
        ).fetchone()
        rows = db.execute(
            text(
                """
                SELECT import_id, warehouse_id, source_file_name,
                       source_file_size, source_sheet_name, header_row_no,
                       accepted_row_count, pallet_group_count, item_count,
                       skipped_no_pallet_count, pool_count, pool_line_count,
                       imported_by, imported_at
                  FROM shipyard_prewarehouse_imports
                """
                + where_sql
                + " ORDER BY imported_at DESC, import_id DESC"
                + " LIMIT :limit OFFSET :offset"
            ),
            {**params, "limit": limit, "offset": offset},
        ).fetchall()
    except ProgrammingError as exc:
        if not _is_undefined_table(exc):
            raise
        db.rollback()
        rows = []
        total_row = None
    return {
        "warehouse_id": warehouse_id,
        "items": [_import_summary(row) for row in rows],
        "total": int(total_row.total) if total_row is not None else 0,
        "limit": limit,
        "offset": offset,
    }


def get_prewarehouse_inbound_import_warehouse_id(
    db, *, import_id: str
) -> int | None:
    row = db.execute(
        text(
            "SELECT warehouse_id FROM shipyard_prewarehouse_imports "
            "WHERE import_id = :import_id"
        ),
        {"import_id": import_id},
    ).fetchone()
    return int(row.warehouse_id) if row is not None else None


def get_prewarehouse_inbound_import_file(
    db, *, import_id: str
) -> dict[str, Any] | None:
    row = db.execute(
        text(
            """
            SELECT source_file_name, source_file_bytes
              FROM shipyard_prewarehouse_imports
             WHERE import_id = :import_id
            """
        ),
        {"import_id": import_id},
    ).fetchone()
    if row is None:
        return None
    return {
        "source_file_name": row.source_file_name,
        "source_file_bytes": bytes(row.source_file_bytes),
    }

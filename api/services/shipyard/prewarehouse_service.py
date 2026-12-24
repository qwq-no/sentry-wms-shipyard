"""Database and read-model services for the prewarehouse v1 pallet domain."""

from __future__ import annotations

import hashlib
from datetime import date, datetime
from decimal import Decimal
from typing import Any

from psycopg2.extras import Json
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

from constants import ACTION_SHIPYARD_PREWAREHOUSE_IMPORTED
from services.audit_service import write_audit_log
from services.shipyard.errors import (
    DuplicatePreWarehouseImportError,
    PreWarehousePalletConflictError,
    PreWarehousePalletGroupNotFoundError,
)
from services.shipyard.prewarehouse_parser import (
    parse_prewarehouse_workbook,
)

_GROUP_SUMMARY_SELECT = """
    SELECT g.group_id,
           g.import_id,
           g.warehouse_id,
           g.ship_no,
           g.pallet_no,
           g.pallet_description,
           g.storage_location,
           g.created_at,
           COUNT(i.item_id)::int AS item_count,
           COALESCE(SUM(i.listed_quantity), 0) AS listed_quantity_total,
           CASE
               WHEN COUNT(i.actual_quantity) = COUNT(*)
                AND COUNT(i.inventory_quantity) = COUNT(*)
               THEN SUM(i.actual_quantity)
           END AS actual_quantity_total,
           CASE
               WHEN COUNT(i.actual_quantity) = COUNT(*)
                AND COUNT(i.inventory_quantity) = COUNT(*)
               THEN SUM(i.inventory_quantity)
           END AS inventory_quantity_total
      FROM shipyard_prewarehouse_pallet_groups g
      JOIN shipyard_prewarehouse_items i ON i.group_id = g.group_id
"""

_GROUP_LIST_FIELDS = (
    "group_id",
    "ship_no",
    "pallet_no",
    "item_count",
    "listed_quantity_total",
    "actual_quantity_total",
    "inventory_quantity_total",
    "storage_location",
)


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


def _group_totals(row: Any) -> dict[str, Any]:
    return {
        "group_id": str(row.group_id),
        "import_id": str(row.import_id),
        "warehouse_id": row.warehouse_id,
        "ship_no": row.ship_no,
        "pallet_no": row.pallet_no,
        "pallet_description": row.pallet_description,
        "storage_location": row.storage_location,
        "item_count": int(row.item_count),
        "listed_quantity_total": _decimal_text(row.listed_quantity_total),
        "actual_quantity_total": _decimal_text(row.actual_quantity_total),
        "inventory_quantity_total": _decimal_text(row.inventory_quantity_total),
        "created_at": _iso(row.created_at),
    }


def _conflict_constraint(exc: IntegrityError) -> str | None:
    diagnostic = getattr(getattr(exc, "orig", None), "diag", None)
    return getattr(diagnostic, "constraint_name", None) if diagnostic else None


def _existing_import(db, *, warehouse_id: int, file_hash: str):
    return db.execute(
        text(
            """
            SELECT import_id
              FROM shipyard_prewarehouse_imports
             WHERE warehouse_id = :warehouse_id
               AND source_file_sha256 = :file_hash
            """
        ),
        {"warehouse_id": warehouse_id, "file_hash": file_hash},
    ).fetchone()


def _existing_pallet_conflicts(db, *, warehouse_id: int, pallets) -> list[dict[str, Any]]:
    if not pallets:
        return []
    ship_nos = sorted({pallet.ship_no for pallet in pallets})
    pallet_nos = sorted({pallet.pallet_no for pallet in pallets})
    rows = db.execute(
        text(
            """
            SELECT group_id, ship_no, pallet_no
              FROM shipyard_prewarehouse_pallet_groups
             WHERE warehouse_id = :warehouse_id
               AND ship_no = ANY(:ship_nos)
               AND pallet_no = ANY(:pallet_nos)
            """
        ),
        {
            "warehouse_id": warehouse_id,
            "ship_nos": ship_nos,
            "pallet_nos": pallet_nos,
        },
    ).fetchall()
    existing = {(row.ship_no, row.pallet_no): str(row.group_id) for row in rows}
    conflicts: list[dict[str, Any]] = []
    for pallet in pallets:
        group_id = existing.get((pallet.ship_no, pallet.pallet_no))
        if group_id is None:
            continue
        conflicts.append(
            {
                "code": "PALLET_ALREADY_EXISTS",
                "group_id": group_id,
                "ship_no": pallet.ship_no,
                "pallet_no": pallet.pallet_no,
                "message": "同仓该工程号（船号）+托盘号已有托盘组",
            }
        )
    return conflicts


def import_prewarehouse_workbook(
    db,
    *,
    warehouse_id: int,
    source_file_name: str,
    content: bytes,
    imported_by: str,
    sheet_name: str | None = None,
) -> dict[str, Any]:
    """Parse, validate and persist one delivery detail as a single batch."""

    file_hash = hashlib.sha256(content).hexdigest()
    existing = _existing_import(db, warehouse_id=warehouse_id, file_hash=file_hash)
    if existing is not None:
        raise DuplicatePreWarehouseImportError(
            "该交货明细文件已在本仓导入，不能重复建立托盘组或物资明细",
            {
                "import_id": str(existing.import_id),
                "warehouse_id": warehouse_id,
                "source_file_sha256": file_hash,
            },
        )

    parsed = parse_prewarehouse_workbook(content, sheet_name=sheet_name)
    conflicts = _existing_pallet_conflicts(
        db,
        warehouse_id=warehouse_id,
        pallets=parsed.pallets,
    )
    skipped_payload = {
        "count": len(parsed.skipped_no_pallet),
        "rows": list(parsed.skipped_no_pallet),
    }
    if conflicts:
        raise PreWarehousePalletConflictError(
            "导入会与已有托盘组冲突，整批未写入",
            {
                "diagnostics": conflicts,
                "skipped_no_pallet": skipped_payload,
            },
        )

    item_count = sum(len(pallet.items) for pallet in parsed.pallets)
    accepted_row_count = item_count
    try:
        imported = db.execute(
            text(
                """
                INSERT INTO shipyard_prewarehouse_imports
                    (warehouse_id, source_file_name, source_file_sha256,
                     source_file_size, source_file_bytes, source_sheet_name,
                     header_row_no, accepted_row_count, pallet_group_count,
                     item_count, skipped_no_pallet_count,
                     skipped_no_pallet_rows, imported_by)
                VALUES
                    (:warehouse_id, :source_file_name, :source_file_sha256,
                     :source_file_size, :source_file_bytes, :source_sheet_name,
                     :header_row_no, :accepted_row_count, :pallet_group_count,
                     :item_count, :skipped_no_pallet_count,
                     :skipped_no_pallet_rows, :imported_by)
                RETURNING import_id, imported_at
                """
            ),
            {
                "warehouse_id": warehouse_id,
                "source_file_name": source_file_name,
                "source_file_sha256": file_hash,
                "source_file_size": len(content),
                "source_file_bytes": content,
                "source_sheet_name": parsed.sheet_name,
                "header_row_no": parsed.header_row_no,
                "accepted_row_count": accepted_row_count,
                "pallet_group_count": len(parsed.pallets),
                "item_count": item_count,
                "skipped_no_pallet_count": len(parsed.skipped_no_pallet),
                "skipped_no_pallet_rows": Json(list(parsed.skipped_no_pallet)),
                "imported_by": imported_by,
            },
        ).fetchone()
        import_id = imported.import_id
        imported_at = imported.imported_at

        for pallet in parsed.pallets:
            group_id = db.execute(
                text(
                    """
                    INSERT INTO shipyard_prewarehouse_pallet_groups
                        (import_id, warehouse_id, ship_no, pallet_no,
                         pallet_description, storage_location)
                    VALUES
                        (:import_id, :warehouse_id, :ship_no, :pallet_no,
                         :pallet_description, :storage_location)
                    RETURNING group_id
                    """
                ),
                {
                    "import_id": import_id,
                    "warehouse_id": warehouse_id,
                    "ship_no": pallet.ship_no,
                    "pallet_no": pallet.pallet_no,
                    "pallet_description": pallet.pallet_description,
                    "storage_location": pallet.storage_location,
                },
            ).fetchone()
            for item in pallet.items:
                db.execute(
                    text(
                        """
                        INSERT INTO shipyard_prewarehouse_items
                            (group_id, import_id, source_row_no, drawing_no,
                             item_name, unit, weight_kg, listed_quantity,
                             delivery_note_no, po_no, po_line_no,
                             change_order_no, supplier, receipt_date,
                             storage_location, remark, raw_data)
                        VALUES
                            (:group_id, :import_id, :source_row_no, :drawing_no,
                             :item_name, :unit, :weight_kg, :listed_quantity,
                             :delivery_note_no, :po_no, :po_line_no,
                             :change_order_no, :supplier, :receipt_date,
                             :storage_location, :remark, :raw_data)
                        """
                    ),
                    {
                        "group_id": group_id.group_id,
                        "import_id": import_id,
                        "source_row_no": item.source_row_no,
                        "drawing_no": item.drawing_no,
                        "item_name": item.item_name,
                        "unit": item.unit,
                        "weight_kg": item.weight_kg,
                        "listed_quantity": item.listed_quantity,
                        "delivery_note_no": item.delivery_note_no,
                        "po_no": item.po_no,
                        "po_line_no": item.po_line_no,
                        "change_order_no": item.change_order_no,
                        "supplier": item.supplier,
                        "receipt_date": item.receipt_date,
                        "storage_location": item.storage_location,
                        "remark": item.remark,
                        "raw_data": Json(item.raw_data),
                    },
                )

        write_audit_log(
            db,
            action_type=ACTION_SHIPYARD_PREWAREHOUSE_IMPORTED,
            entity_type="shipyard_prewarehouse_import",
            entity_id=0,
            user_id=imported_by,
            warehouse_id=warehouse_id,
            details={
                "import_id": str(import_id),
                "source_file_name": source_file_name,
                "source_file_sha256": file_hash,
                "sheet_name": parsed.sheet_name,
                "pallet_group_count": len(parsed.pallets),
                "item_count": item_count,
                "skipped_no_pallet_count": len(parsed.skipped_no_pallet),
            },
        )
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        constraint = _conflict_constraint(exc)
        if constraint == "uq_shipyard_prewarehouse_import_file":
            existing = _existing_import(
                db,
                warehouse_id=warehouse_id,
                file_hash=file_hash,
            )
            raise DuplicatePreWarehouseImportError(
                "该交货明细文件已在本仓导入，不能重复建立托盘组或物资明细",
                {
                    "import_id": str(existing.import_id) if existing else None,
                    "warehouse_id": warehouse_id,
                    "source_file_sha256": file_hash,
                },
            ) from exc
        if constraint == "uq_shipyard_prewarehouse_group_pallet":
            fresh_conflicts = _existing_pallet_conflicts(
                db,
                warehouse_id=warehouse_id,
                pallets=parsed.pallets,
            )
            raise PreWarehousePalletConflictError(
                "导入会与已有托盘组冲突，整批未写入",
                {
                    "diagnostics": fresh_conflicts
                    or [
                        {
                            "code": "PALLET_ALREADY_EXISTS",
                            "ship_no": pallet.ship_no,
                            "pallet_no": pallet.pallet_no,
                            "message": "同仓该工程号（船号）+托盘号已有托盘组",
                        }
                        for pallet in parsed.pallets
                    ],
                    "skipped_no_pallet": skipped_payload,
                },
            ) from exc
        raise

    return {
        "import_id": str(import_id),
        "warehouse_id": warehouse_id,
        "source_file_name": source_file_name,
        "source_file_sha256": file_hash,
        "sheet_name": parsed.sheet_name,
        "header_row_no": parsed.header_row_no,
        "imported_by": imported_by,
        "imported_at": _iso(imported_at),
        "accepted_row_count": accepted_row_count,
        "pallet_group_count": len(parsed.pallets),
        "item_count": item_count,
        "skipped_no_pallet": skipped_payload,
    }


def list_prewarehouse_pallets(
    db,
    *,
    warehouse_id: int,
    limit: int = 100,
    offset: int = 0,
) -> dict[str, Any]:
    total = db.execute(
        text(
            """
            SELECT COUNT(*)::int AS total
              FROM shipyard_prewarehouse_pallet_groups
             WHERE warehouse_id = :warehouse_id
            """
        ),
        {"warehouse_id": warehouse_id},
    ).scalar_one()
    rows = db.execute(
        text(
            _GROUP_SUMMARY_SELECT
            + """
             WHERE g.warehouse_id = :warehouse_id
             GROUP BY g.group_id
             ORDER BY g.created_at, g.ship_no, g.pallet_no, g.group_id
             LIMIT :limit OFFSET :offset
            """
        ),
        {
            "warehouse_id": warehouse_id,
            "limit": limit,
            "offset": offset,
        },
    ).fetchall()
    groups = []
    for row in rows:
        summary = _group_totals(row)
        groups.append({field: summary[field] for field in _GROUP_LIST_FIELDS})
    return {
        "pallet_groups": groups,
        "total": int(total),
        "limit": limit,
        "offset": offset,
    }


def get_prewarehouse_pallet_group_warehouse_id(db, *, group_id: str) -> int | None:
    """Read only the group's warehouse scope before any detail is loaded."""

    row = db.execute(
        text(
            """
            SELECT warehouse_id
              FROM shipyard_prewarehouse_pallet_groups
             WHERE group_id = :group_id
            """
        ),
        {"group_id": group_id},
    ).fetchone()
    return int(row.warehouse_id) if row is not None else None


def get_prewarehouse_pallet_group(db, *, group_id: str) -> dict[str, Any]:
    row = db.execute(
        text(
            _GROUP_SUMMARY_SELECT
            + """
             WHERE g.group_id = :group_id
             GROUP BY g.group_id
            """
        ),
        {"group_id": group_id},
    ).fetchone()
    if row is None:
        raise PreWarehousePalletGroupNotFoundError("前置仓托盘组不存在")

    source = db.execute(
        text(
            """
            SELECT import_id, warehouse_id, source_file_name,
                   source_file_sha256, source_file_size, source_sheet_name,
                   header_row_no, accepted_row_count, item_count,
                   skipped_no_pallet_count, imported_by, imported_at
              FROM shipyard_prewarehouse_imports
             WHERE import_id = :import_id
            """
        ),
        {"import_id": row.import_id},
    ).fetchone()
    if source is None:
        raise PreWarehousePalletGroupNotFoundError("前置仓托盘组来源不存在")

    item_rows = db.execute(
        text(
            """
            SELECT item_id, group_id, import_id, source_row_no, drawing_no,
                   item_name, unit, weight_kg, listed_quantity,
                   actual_quantity, outbound_quantity, inventory_quantity,
                   delivery_note_no, po_no, po_line_no, change_order_no,
                   supplier, receipt_date, storage_location, remark,
                   raw_data, created_at
              FROM shipyard_prewarehouse_items
             WHERE group_id = :group_id
             ORDER BY source_row_no, item_id
            """
        ),
        {"group_id": group_id},
    ).fetchall()
    items = [
        {
            "item_id": str(item.item_id),
            "group_id": str(item.group_id),
            "import_id": str(item.import_id),
            "source_row_no": item.source_row_no,
            "drawing_no": item.drawing_no,
            "item_name": item.item_name,
            "unit": item.unit,
            "weight_kg": _decimal_text(item.weight_kg),
            "listed_quantity": _decimal_text(item.listed_quantity),
            "actual_quantity": _decimal_text(item.actual_quantity),
            "outbound_quantity": _decimal_text(item.outbound_quantity),
            "inventory_quantity": _decimal_text(item.inventory_quantity),
            "delivery_note_no": item.delivery_note_no,
            "po_no": item.po_no,
            "po_line_no": item.po_line_no,
            "change_order_no": item.change_order_no,
            "supplier": item.supplier,
            "receipt_date": _iso(item.receipt_date),
            "storage_location": item.storage_location,
            "remark": item.remark,
            "raw_data": item.raw_data,
            "created_at": _iso(item.created_at),
        }
        for item in item_rows
    ]
    group = _group_totals(row)
    group["source_import"] = {
        "import_id": str(source.import_id),
        "file_name": source.source_file_name,
        "file_sha256": source.source_file_sha256,
        "file_size": source.source_file_size,
        "sheet_name": source.source_sheet_name,
        "header_row_no": source.header_row_no,
        "accepted_row_count": source.accepted_row_count,
        "item_count": source.item_count,
        "skipped_no_pallet_count": source.skipped_no_pallet_count,
        "imported_by": source.imported_by,
        "imported_at": _iso(source.imported_at),
    }
    return {
        "pallet_group": group,
        "items": items,
    }

"""Database and read-model services for the prewarehouse v1 pallet domain."""

from __future__ import annotations

import hashlib
import math
import re
import unicodedata
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from typing import Any
from uuid import UUID

from psycopg2.extras import Json
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

from constants import (
    ACTION_SHIPYARD_PREWAREHOUSE_IMPORTED,
    ACTION_SHIPYARD_PREWAREHOUSE_RECEIPT_RECORDED,
)
from services.audit_service import write_audit_log
from services.shipyard.errors import (
    DuplicatePreWarehouseImportError,
    PreWarehouseExceptionNotFoundError,
    PreWarehousePalletConflictError,
    PreWarehousePalletGroupNotFoundError,
    PreWarehouseReceiptAlreadyRecordedError,
    PreWarehouseReceiptStateConflictError,
    PreWarehouseReceiptValidationError,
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
           MAX(r.actual_storage_location) AS actual_storage_location,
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
           END AS inventory_quantity_total,
           CASE
               WHEN COUNT(i.actual_quantity) = COUNT(*)
                AND COUNT(i.inventory_quantity) = COUNT(*)
               THEN SUM(i.listed_quantity - i.actual_quantity)
           END AS difference_quantity_total
      FROM shipyard_prewarehouse_pallet_groups g
      JOIN shipyard_prewarehouse_items i ON i.group_id = g.group_id
      LEFT JOIN shipyard_prewarehouse_receipts r ON r.group_id = g.group_id
"""

_GROUP_LIST_FIELDS = (
    "group_id",
    "ship_no",
    "pallet_no",
    "item_count",
    "listed_quantity_total",
    "actual_quantity_total",
    "inventory_quantity_total",
    "difference_quantity_total",
    "storage_location",
    "actual_storage_location",
)

_RECEIPT_QUANTITY_RE = re.compile(
    r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?"
)
_RECEIPT_QUANTITY_QUANTUM = Decimal("0.0001")
_RECEIPT_MAX_QUANTITY = Decimal("99999999999999.9999")
PREWAREHOUSE_EXCEPTION_TYPES = ("SHORTAGE", "OVER")
PREWAREHOUSE_EXCEPTION_STATUSES = ("OPEN",)

_EXCEPTION_SELECT = """
    SELECT e.exception_id,
           e.warehouse_id,
           e.group_id,
           e.item_id,
           e.receipt_id,
           e.exception_type,
           e.status,
           e.listed_quantity,
           e.actual_quantity,
           e.difference_quantity,
           e.created_by,
           e.created_at,
           g.import_id,
           g.ship_no,
           g.pallet_no,
           g.pallet_description,
           g.storage_location AS group_storage_location,
           g.created_at AS group_created_at,
           i.item_name,
           i.drawing_no,
           i.unit,
           i.source_row_no,
           r.received_by,
           r.received_at,
           r.note AS receipt_note,
           r.actual_storage_location AS receipt_actual_storage_location
      FROM shipyard_prewarehouse_exceptions e
      JOIN shipyard_prewarehouse_pallet_groups g
        ON g.group_id = e.group_id
       AND g.warehouse_id = e.warehouse_id
      JOIN shipyard_prewarehouse_items i
        ON i.item_id = e.item_id
       AND i.group_id = e.group_id
      JOIN shipyard_prewarehouse_receipts r
        ON r.receipt_id = e.receipt_id
       AND r.group_id = e.group_id
       AND r.warehouse_id = e.warehouse_id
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


def _group_totals(row: Any) -> dict[str, Any]:
    return {
        "group_id": str(row.group_id),
        "import_id": str(row.import_id),
        "warehouse_id": row.warehouse_id,
        "ship_no": row.ship_no,
        "pallet_no": row.pallet_no,
        "pallet_description": row.pallet_description,
        "storage_location": row.storage_location,
        "actual_storage_location": row.actual_storage_location,
        "item_count": int(row.item_count),
        "listed_quantity_total": _decimal_text(row.listed_quantity_total),
        "actual_quantity_total": _decimal_text(row.actual_quantity_total),
        "inventory_quantity_total": _decimal_text(row.inventory_quantity_total),
        "difference_quantity_total": _decimal_text(row.difference_quantity_total),
        "created_at": _iso(row.created_at),
    }


def _conflict_constraint(exc: IntegrityError) -> str | None:
    diagnostic = getattr(getattr(exc, "orig", None), "diag", None)
    return getattr(diagnostic, "constraint_name", None) if diagnostic else None


def _parse_receipt_quantity(value: Any) -> Decimal:
    message = (
        "actual_quantity 必须是有限的非负十进制数，最多 4 位小数，"
        "且不超过 NUMERIC(18,4) 上限"
    )
    if value is None or isinstance(value, bool):
        raise ValueError(message)
    if isinstance(value, Decimal):
        number = value
    elif isinstance(value, int):
        number = Decimal(value)
    elif isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError(message)
        number = Decimal(str(value))
    elif isinstance(value, str):
        normalized_text = unicodedata.normalize("NFKC", value).strip()
        if not normalized_text or _RECEIPT_QUANTITY_RE.fullmatch(normalized_text) is None:
            raise ValueError(message)
        try:
            number = Decimal(normalized_text)
        except InvalidOperation as exc:
            raise ValueError(message) from exc
    else:
        raise ValueError(message)
    if (
        not number.is_finite()
        or number < 0
        or number > _RECEIPT_MAX_QUANTITY
    ):
        raise ValueError(message)
    if number == 0:
        number = Decimal("0")
    if number.normalize().as_tuple().exponent < -4:
        raise ValueError(message)
    try:
        return number.quantize(_RECEIPT_QUANTITY_QUANTUM)
    except InvalidOperation as exc:
        raise ValueError(message) from exc


def _normalize_receipt_payload(
    payload: Any,
) -> tuple[dict[str, Decimal], str | None, str]:
    if not isinstance(payload, dict):
        raise PreWarehouseReceiptValidationError(
            "实收请求体必须是包含 items 的 JSON 对象，整批未写入",
            {
                "diagnostics": [
                    {
                        "code": "INVALID_RECEIPT_BODY",
                        "message": "请求体必须是 JSON 对象",
                    }
                ]
            },
        )

    diagnostics: list[dict[str, Any]] = []
    raw_actual_storage_location = payload.get("actual_storage_location")
    actual_storage_location: str | None = None
    if not isinstance(raw_actual_storage_location, str):
        diagnostics.append(
            {
                "code": "INVALID_ACTUAL_STORAGE_LOCATION",
                "message": "actual_storage_location 必须是必填字符串",
            }
        )
    else:
        actual_storage_location = raw_actual_storage_location.strip()
        if not actual_storage_location:
            diagnostics.append(
                {
                    "code": "INVALID_ACTUAL_STORAGE_LOCATION",
                    "message": "actual_storage_location 不能为空或纯空白",
                }
            )
        elif len(actual_storage_location) > 255:
            diagnostics.append(
                {
                    "code": "INVALID_ACTUAL_STORAGE_LOCATION",
                    "message": "actual_storage_location 最多 255 个字符",
                }
            )
        elif "\x00" in actual_storage_location:
            diagnostics.append(
                {
                    "code": "INVALID_ACTUAL_STORAGE_LOCATION",
                    "message": "actual_storage_location 不能包含 NUL 字符",
                }
            )

    raw_items = payload.get("items")
    if not isinstance(raw_items, list):
        diagnostics.append(
            {
                "code": "INVALID_ITEMS",
                "message": "items 必须是数组",
            }
        )
        raw_items = []

    raw_note = payload.get("note")
    if raw_note is not None and not isinstance(raw_note, str):
        diagnostics.append(
            {
                "code": "INVALID_NOTE",
                "message": "note 必须是字符串或 null",
            }
        )
        raw_note = None
    note = raw_note.strip() if isinstance(raw_note, str) else None
    note = note or None

    quantities: dict[str, Decimal] = {}
    first_index: dict[str, int] = {}
    for index, entry in enumerate(raw_items):
        if not isinstance(entry, dict):
            diagnostics.append(
                {
                    "code": "INVALID_RECEIPT_ITEM",
                    "index": index,
                    "message": "items 中每一项必须是对象",
                }
            )
            continue
        raw_item_id = entry.get("item_id")
        item_id: str | None = None
        if not isinstance(raw_item_id, str):
            diagnostics.append(
                {
                    "code": "INVALID_ITEM_ID",
                    "index": index,
                    "message": "item_id 必须是 UUID 字符串",
                }
            )
        else:
            try:
                item_id = str(UUID(raw_item_id))
            except (AttributeError, ValueError):
                diagnostics.append(
                    {
                        "code": "INVALID_ITEM_ID",
                        "index": index,
                        "message": "item_id 必须是 UUID 字符串",
                    }
                )
        if item_id is not None and item_id in first_index:
            diagnostics.append(
                {
                    "code": "DUPLICATE_ITEM_ID",
                    "item_id": item_id,
                    "item_indexes": [first_index[item_id], index],
                    "message": "同一 item_id 在同一请求中重复出现",
                }
            )
            continue
        if item_id is not None:
            first_index[item_id] = index
        try:
            quantity = _parse_receipt_quantity(entry.get("actual_quantity"))
        except ValueError as exc:
            diagnostic: dict[str, Any] = {
                "code": "INVALID_ACTUAL_QUANTITY",
                "index": index,
                "message": str(exc),
            }
            if item_id is not None:
                diagnostic["item_id"] = item_id
            diagnostics.append(diagnostic)
            continue
        if item_id is not None:
            quantities[item_id] = quantity

    if diagnostics:
        raise PreWarehouseReceiptValidationError(
            "实收数据校验失败，整批未写入",
            {"diagnostics": diagnostics},
        )
    assert actual_storage_location is not None
    return quantities, note, actual_storage_location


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


def _exception_payload(row: Any) -> dict[str, Any]:
    return {
        "exception_id": str(row.exception_id),
        "warehouse_id": int(row.warehouse_id),
        "exception_type": row.exception_type,
        "status": row.status,
        "group_id": str(row.group_id),
        "item_id": str(row.item_id),
        "receipt_id": str(row.receipt_id),
        "ship_no": row.ship_no,
        "pallet_no": row.pallet_no,
        "item_name": row.item_name,
        "drawing_no": row.drawing_no,
        "unit": row.unit,
        "listed_quantity": _decimal_text(row.listed_quantity),
        "actual_quantity": _decimal_text(row.actual_quantity),
        "difference_quantity": _decimal_text(row.difference_quantity),
        "created_by": row.created_by,
        "created_at": _iso(row.created_at),
    }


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
    pool_count = len(parsed.pools)
    pool_line_count = sum(len(pool.lines) for pool in parsed.pools)
    accepted_row_count = item_count + pool_line_count
    try:
        imported = db.execute(
            text(
                """
                INSERT INTO shipyard_prewarehouse_imports
                    (warehouse_id, source_file_name, source_file_sha256,
                     source_file_size, source_file_bytes, source_sheet_name,
                     header_row_no, accepted_row_count, pallet_group_count,
                     item_count, skipped_no_pallet_count,
                     skipped_no_pallet_rows, pool_count, pool_line_count,
                     imported_by)
                VALUES
                    (:warehouse_id, :source_file_name, :source_file_sha256,
                     :source_file_size, :source_file_bytes, :source_sheet_name,
                     :header_row_no, :accepted_row_count, :pallet_group_count,
                     :item_count, :skipped_no_pallet_count,
                     :skipped_no_pallet_rows, :pool_count, :pool_line_count,
                     :imported_by)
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
                "pool_count": pool_count,
                "pool_line_count": pool_line_count,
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
                             pallet_description, item_name, unit, weight_kg,
                             listed_quantity, delivery_note_no, po_no, po_line_no,
                             change_order_no, supplier, receipt_date,
                             storage_location, remark, raw_data)
                        VALUES
                            (:group_id, :import_id, :source_row_no, :drawing_no,
                             :pallet_description, :item_name, :unit, :weight_kg,
                             :listed_quantity, :delivery_note_no, :po_no, :po_line_no,
                             :change_order_no, :supplier, :receipt_date,
                             :storage_location, :remark, :raw_data)
                        """
                    ),
                    {
                        "group_id": group_id.group_id,
                        "import_id": import_id,
                        "source_row_no": item.source_row_no,
                        "drawing_no": item.drawing_no,
                        "pallet_description": item.pallet_description,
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

        for pool in parsed.pools:
            pool_id = db.execute(
                text(
                    """
                    INSERT INTO shipyard_prewarehouse_pools
                        (warehouse_id, ship_no, item_name, specification)
                    VALUES
                        (:warehouse_id, :ship_no, :item_name, :specification)
                    ON CONFLICT (warehouse_id, ship_no, item_name, specification)
                    DO UPDATE SET updated_at = clock_timestamp()
                    RETURNING pool_id
                    """
                ),
                {
                    "warehouse_id": warehouse_id,
                    "ship_no": pool.ship_no,
                    "item_name": pool.item_name,
                    "specification": pool.specification,
                },
            ).fetchone()
            for line in pool.lines:
                db.execute(
                    text(
                        """
                        INSERT INTO shipyard_prewarehouse_pool_lines
                            (pool_id, import_id, source_row_no, drawing_no,
                             unit, weight_kg, listed_quantity,
                             delivery_note_no, po_no, po_line_no,
                             change_order_no, supplier, receipt_date,
                             storage_location, remark, raw_data)
                        VALUES
                            (:pool_id, :import_id, :source_row_no, :drawing_no,
                             :unit, :weight_kg, :listed_quantity,
                             :delivery_note_no, :po_no, :po_line_no,
                             :change_order_no, :supplier, :receipt_date,
                             :storage_location, :remark, :raw_data)
                        """
                    ),
                    {
                        "pool_id": pool_id.pool_id,
                        "import_id": import_id,
                        "source_row_no": line.source_row_no,
                        "drawing_no": line.drawing_no,
                        "unit": line.unit,
                        "weight_kg": line.weight_kg,
                        "listed_quantity": line.listed_quantity,
                        "delivery_note_no": line.delivery_note_no,
                        "po_no": line.po_no,
                        "po_line_no": line.po_line_no,
                        "change_order_no": line.change_order_no,
                        "supplier": line.supplier,
                        "receipt_date": line.receipt_date,
                        "storage_location": line.storage_location,
                        "remark": line.remark,
                        "raw_data": Json(line.raw_data),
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
                "pool_count": pool_count,
                "pool_line_count": pool_line_count,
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
        "pool_count": pool_count,
        "pool_line_count": pool_line_count,
        "skipped_no_pallet": skipped_payload,
    }


def list_prewarehouse_pallets(
    db,
    *,
    warehouse_id: int,
    limit: int = 100,
    offset: int = 0,
    actual_storage_location: str | None = None,
) -> dict[str, Any]:
    filters = ["g.warehouse_id = :warehouse_id"]
    params: dict[str, Any] = {"warehouse_id": warehouse_id}
    location_filter = (actual_storage_location or "").strip()
    if location_filter:
        filters.append("r.actual_storage_location = :actual_storage_location")
        params["actual_storage_location"] = location_filter
    where_clause = " AND ".join(filters)
    total = db.execute(
        text(
            f"""
            SELECT COUNT(*)::int AS total
              FROM shipyard_prewarehouse_pallet_groups g
              LEFT JOIN shipyard_prewarehouse_receipts r
                ON r.group_id = g.group_id
             WHERE {where_clause}
            """
        ),
        params,
    ).scalar_one()
    rows = db.execute(
        text(
            _GROUP_SUMMARY_SELECT
            + f"""
             WHERE {where_clause}
             GROUP BY g.group_id
             ORDER BY g.created_at, g.ship_no, g.pallet_no, g.group_id
             LIMIT :limit OFFSET :offset
            """
        ),
        {
            **params,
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


def list_prewarehouse_storage_locations(
    db,
    *,
    warehouse_id: int,
) -> dict[str, Any]:
    """Return received pallet groups aggregated by their actual location."""

    rows = db.execute(
        text(
            """
            WITH group_totals AS (
                SELECT g.group_id,
                       r.actual_storage_location,
                       COUNT(i.item_id)::int AS item_count,
                       CASE
                           WHEN COUNT(i.actual_quantity) = COUNT(i.item_id)
                            AND COUNT(i.inventory_quantity) = COUNT(i.item_id)
                           THEN SUM(i.actual_quantity)
                       END AS actual_quantity_total,
                       CASE
                           WHEN COUNT(i.actual_quantity) = COUNT(i.item_id)
                            AND COUNT(i.inventory_quantity) = COUNT(i.item_id)
                           THEN SUM(i.inventory_quantity)
                       END AS inventory_quantity_total,
                       CASE
                           WHEN COUNT(i.actual_quantity) = COUNT(i.item_id)
                            AND COUNT(i.inventory_quantity) = COUNT(i.item_id)
                           THEN SUM(i.listed_quantity - i.actual_quantity)
                       END AS difference_quantity_total
                  FROM shipyard_prewarehouse_receipts r
                  JOIN shipyard_prewarehouse_pallet_groups g
                    ON g.group_id = r.group_id
                  LEFT JOIN shipyard_prewarehouse_items i
                    ON i.group_id = g.group_id
                 WHERE r.warehouse_id = :warehouse_id
                   AND r.actual_storage_location IS NOT NULL
                 GROUP BY g.group_id, r.actual_storage_location
            )
            SELECT actual_storage_location,
                   COUNT(*)::int AS pallet_count,
                   COALESCE(SUM(item_count), 0)::int AS item_count,
                   SUM(actual_quantity_total) AS actual_quantity_total,
                   SUM(inventory_quantity_total) AS inventory_quantity_total,
                   SUM(difference_quantity_total) AS difference_quantity_total
              FROM group_totals
             GROUP BY actual_storage_location
             ORDER BY actual_storage_location ASC
            """
        ),
        {"warehouse_id": warehouse_id},
    ).fetchall()
    locations = [
        {
            "actual_storage_location": row.actual_storage_location,
            "pallet_count": int(row.pallet_count),
            "item_count": int(row.item_count),
            "actual_quantity_total": _decimal_text(row.actual_quantity_total),
            "inventory_quantity_total": _decimal_text(
                row.inventory_quantity_total
            ),
            "difference_quantity_total": _decimal_text(
                row.difference_quantity_total
            ),
        }
        for row in rows
    ]
    return {
        "warehouse_id": warehouse_id,
        "storage_locations": locations,
        "total": len(locations),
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
                   pallet_description, item_name, unit, weight_kg, listed_quantity,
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
    items = [
        {
            "item_id": str(item.item_id),
            "group_id": str(item.group_id),
            "import_id": str(item.import_id),
            "source_row_no": item.source_row_no,
            "drawing_no": item.drawing_no,
            "pallet_description": item.pallet_description,
            "item_name": item.item_name,
            "unit": item.unit,
            "weight_kg": _decimal_text(item.weight_kg),
            "listed_quantity": _decimal_text(item.listed_quantity),
            "actual_quantity": _decimal_text(item.actual_quantity),
            "difference_quantity": (
                _decimal_text(item.listed_quantity - item.actual_quantity)
                if item.actual_quantity is not None
                else None
            ),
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
        "receipt": _receipt_payload(receipt_row),
    }


def record_prewarehouse_receipt(
    db,
    *,
    group_id: str,
    payload: Any,
    received_by: str,
) -> dict[str, Any]:
    """Record one whole-group actual receipt and return the updated detail."""

    actual_by_id, note, actual_storage_location = _normalize_receipt_payload(
        payload
    )
    try:
        group = db.execute(
            text(
                """
                SELECT group_id, warehouse_id
                  FROM shipyard_prewarehouse_pallet_groups
                 WHERE group_id = :group_id
                 FOR UPDATE
                """
            ),
            {"group_id": group_id},
        ).fetchone()
        if group is None:
            raise PreWarehousePalletGroupNotFoundError("前置仓托盘组不存在")

        existing = db.execute(
            text(
                """
                SELECT receipt_id
                  FROM shipyard_prewarehouse_receipts
                 WHERE group_id = :group_id
                """
            ),
            {"group_id": group_id},
        ).fetchone()
        if existing is not None:
            raise PreWarehouseReceiptAlreadyRecordedError(
                "该托盘组已经登记过实收，不能再次覆盖",
                {
                    "receipt_id": str(existing.receipt_id),
                    "group_id": group_id,
                },
            )

        item_rows = db.execute(
            text(
                """
                SELECT item_id, listed_quantity, actual_quantity,
                       outbound_quantity
                  FROM shipyard_prewarehouse_items
                 WHERE group_id = :group_id
                 ORDER BY source_row_no, item_id
                 FOR UPDATE
                """
            ),
            {"group_id": group_id},
        ).fetchall()
        group_item_ids = {str(row.item_id) for row in item_rows}
        provided_item_ids = set(actual_by_id)
        missing_item_ids = sorted(group_item_ids - provided_item_ids)
        unknown_item_ids = sorted(provided_item_ids - group_item_ids)
        diagnostics: list[dict[str, Any]] = []
        if missing_item_ids:
            diagnostics.append(
                {
                    "code": "MISSING_ITEM_IDS",
                    "missing_item_ids": missing_item_ids,
                    "message": "该组全部物资必须恰好各出现一次",
                }
            )
        if unknown_item_ids:
            diagnostics.append(
                {
                    "code": "UNKNOWN_ITEM_IDS",
                    "unknown_item_ids": unknown_item_ids,
                    "message": "提交了不属于该托盘组的 item_id",
                }
            )
        if diagnostics:
            raise PreWarehouseReceiptValidationError(
                "实收明细与该托盘组不匹配，整批未写入",
                {"diagnostics": diagnostics},
            )

        already_received_ids = [
            str(row.item_id)
            for row in item_rows
            if row.actual_quantity is not None
        ]
        if already_received_ids:
            raise PreWarehouseReceiptStateConflictError(
                "该托盘组明细已有实收值但没有实收头，不能覆盖旧值",
                {
                    "reason": "ACTUAL_QUANTITY_ALREADY_PRESENT",
                    "group_id": group_id,
                    "item_ids": already_received_ids,
                },
            )

        outbound_item_ids = [
            str(row.item_id)
            for row in item_rows
            if row.outbound_quantity != 0
        ]
        if outbound_item_ids:
            raise PreWarehouseReceiptStateConflictError(
                "该托盘组已有累计出库数量，不能登记实收",
                {
                    "reason": "OUTBOUND_QUANTITY_NONZERO",
                    "group_id": group_id,
                    "item_ids": outbound_item_ids,
                },
            )

        receipt = db.execute(
            text(
                """
                INSERT INTO shipyard_prewarehouse_receipts
                    (group_id, warehouse_id, received_by, note,
                     actual_storage_location)
                VALUES
                    (:group_id, :warehouse_id, :received_by, :note,
                     :actual_storage_location)
                RETURNING receipt_id, group_id, warehouse_id, received_by,
                          received_at, note, actual_storage_location
                """
            ),
            {
                "group_id": group_id,
                "warehouse_id": int(group.warehouse_id),
                "received_by": received_by,
                "note": note,
                "actual_storage_location": actual_storage_location,
            },
        ).fetchone()

        for row in item_rows:
            item_id = str(row.item_id)
            updated = db.execute(
                text(
                    """
                    UPDATE shipyard_prewarehouse_items
                       SET actual_quantity = :actual_quantity
                     WHERE group_id = :group_id
                       AND item_id = :item_id
                    """
                ),
                {
                    "actual_quantity": actual_by_id[item_id],
                    "group_id": group_id,
                    "item_id": item_id,
                },
            )
            if updated.rowcount != 1:
                raise RuntimeError("实收更新未能唯一命中托盘组物资明细")

        exception_counts = {"SHORTAGE": 0, "OVER": 0}
        for row in item_rows:
            item_id = str(row.item_id)
            actual_quantity = actual_by_id[item_id]
            if actual_quantity == row.listed_quantity:
                continue
            exception_type = (
                "OVER" if actual_quantity > row.listed_quantity else "SHORTAGE"
            )
            inserted = db.execute(
                text(
                    """
                    INSERT INTO shipyard_prewarehouse_exceptions
                        (warehouse_id, group_id, item_id, receipt_id,
                         exception_type, listed_quantity, actual_quantity,
                         difference_quantity, status, created_at, created_by)
                    VALUES
                        (:warehouse_id, :group_id, :item_id, :receipt_id,
                         :exception_type, :listed_quantity, :actual_quantity,
                         :difference_quantity, 'OPEN', :created_at,
                         :created_by)
                    RETURNING exception_id
                    """
                ),
                {
                    "warehouse_id": int(group.warehouse_id),
                    "group_id": group_id,
                    "item_id": item_id,
                    "receipt_id": str(receipt.receipt_id),
                    "exception_type": exception_type,
                    "listed_quantity": row.listed_quantity,
                    "actual_quantity": actual_quantity,
                    "difference_quantity": row.listed_quantity - actual_quantity,
                    "created_at": receipt.received_at,
                    "created_by": received_by,
                },
            ).fetchone()
            if inserted is None:
                raise RuntimeError("前置仓差异异常插入未返回 exception_id")
            exception_counts[exception_type] += 1

        difference_item_count = sum(
            1
            for row in item_rows
            if actual_by_id[str(row.item_id)] != row.listed_quantity
        )
        write_audit_log(
            db,
            action_type=ACTION_SHIPYARD_PREWAREHOUSE_RECEIPT_RECORDED,
            entity_type="shipyard_prewarehouse_receipt",
            entity_id=0,
            user_id=received_by,
            warehouse_id=int(group.warehouse_id),
            details={
                "receipt_id": str(receipt.receipt_id),
                "group_id": str(group.group_id),
                "received_item_count": len(item_rows),
                "difference_item_count": difference_item_count,
                "shortage_exception_count": exception_counts["SHORTAGE"],
                "over_exception_count": exception_counts["OVER"],
            },
        )
        detail = get_prewarehouse_pallet_group(db, group_id=group_id)
        db.commit()
        return detail
    except IntegrityError as exc:
        db.rollback()
        constraint = _conflict_constraint(exc)
        if constraint == "uq_shipyard_prewarehouse_receipt_group":
            existing = db.execute(
                text(
                    """
                    SELECT receipt_id
                      FROM shipyard_prewarehouse_receipts
                     WHERE group_id = :group_id
                    """
                ),
                {"group_id": group_id},
            ).fetchone()
            if existing is not None:
                raise PreWarehouseReceiptAlreadyRecordedError(
                    "该托盘组已经登记过实收，不能再次覆盖",
                    {
                        "receipt_id": str(existing.receipt_id),
                        "group_id": group_id,
                    },
                ) from exc
        raise
    except Exception:
        db.rollback()
        raise


def list_prewarehouse_exceptions(
    db,
    *,
    warehouse_id: int,
    status: str | None = None,
    exception_type: str | None = None,
    group_id: str | None = None,
    limit: int = 50,
    offset: int = 0,
) -> dict[str, Any]:
    """Return exception rows in a stable, warehouse-scoped order."""

    conditions = ["e.warehouse_id = :warehouse_id"]
    params: dict[str, Any] = {"warehouse_id": warehouse_id}
    if status is not None:
        conditions.append("e.status = :status")
        params["status"] = status
    if exception_type is not None:
        conditions.append("e.exception_type = :exception_type")
        params["exception_type"] = exception_type
    if group_id is not None:
        conditions.append("e.group_id = CAST(:group_id AS uuid)")
        params["group_id"] = group_id
    where_sql = " AND ".join(conditions)

    total = db.execute(
        text(
            f"""
            SELECT COUNT(*)::int
              FROM shipyard_prewarehouse_exceptions e
             WHERE {where_sql}
            """
        ),
        params,
    ).fetchone()[0]
    rows = db.execute(
        text(
            f"""
            {_EXCEPTION_SELECT}
             WHERE {where_sql}
             ORDER BY e.created_at DESC, e.exception_id
             LIMIT :limit OFFSET :offset
            """
        ),
        {**params, "limit": limit, "offset": offset},
    ).fetchall()
    return {
        "exceptions": [_exception_payload(row) for row in rows],
        "total": int(total),
        "limit": limit,
        "offset": offset,
    }


def get_prewarehouse_exception_warehouse_id(
    db,
    *,
    exception_id: str,
) -> int | None:
    row = db.execute(
        text(
            """
            SELECT warehouse_id
              FROM shipyard_prewarehouse_exceptions
             WHERE exception_id = :exception_id
            """
        ),
        {"exception_id": exception_id},
    ).fetchone()
    return int(row.warehouse_id) if row is not None else None


def get_prewarehouse_exception(db, *, exception_id: str) -> dict[str, Any]:
    row = db.execute(
        text(
            f"""
            {_EXCEPTION_SELECT}
             WHERE e.exception_id = :exception_id
            """
        ),
        {"exception_id": exception_id},
    ).fetchone()
    if row is None:
        raise PreWarehouseExceptionNotFoundError("前置仓差异异常不存在")
    payload = _exception_payload(row)
    payload["pallet_group"] = {
        "group_id": str(row.group_id),
        "import_id": str(row.import_id),
        "warehouse_id": int(row.warehouse_id),
        "ship_no": row.ship_no,
        "pallet_no": row.pallet_no,
        "pallet_description": row.pallet_description,
        "storage_location": row.group_storage_location,
        "created_at": _iso(row.group_created_at),
    }
    payload["receipt"] = {
        "receipt_id": str(row.receipt_id),
        "group_id": str(row.group_id),
        "warehouse_id": int(row.warehouse_id),
        "received_by": row.received_by,
        "received_at": _iso(row.received_at),
        "note": row.receipt_note,
        "actual_storage_location": row.receipt_actual_storage_location,
    }
    return payload

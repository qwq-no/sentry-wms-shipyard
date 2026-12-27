"""B173 outbound-demand XLSX imports: preview persistence and confirmation."""

from __future__ import annotations

import hashlib
import json
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from typing import Any

from sqlalchemy import text

from services.audit_service import write_audit_log
from services.shipyard.errors import (
    PreWarehouseOutboundImportConflictError,
    PreWarehouseOutboundImportNotFoundError,
    PreWarehouseOutboundImportValidationError,
)
from services.shipyard.prewarehouse_outbound_import_parser import (
    parse_prewarehouse_outbound_import_workbook,
)
from services.shipyard.prewarehouse_outbound_service import (
    ACTION_OUTBOUND_ORDER_CREATED,
    _build_order_detail,
)


ACTION_OUTBOUND_IMPORT_CREATED = "SHIPYARD_PREWAREHOUSE_OUTBOUND_IMPORT_CREATED"
ACTION_OUTBOUND_IMPORT_CONFIRMED = "SHIPYARD_PREWAREHOUSE_OUTBOUND_IMPORT_CONFIRMED"
_IMPORT_STATUSES = ("PARSED", "CONFIRMED")
_MAX_QUANTITY = Decimal("99999999999999.9999")
_QUANTITY_QUANTUM = Decimal("0.0001")
_IMPORT_SELECT = """
    SELECT import_id, warehouse_id, file_name, file_size, file_sha256,
           uploaded_by, uploaded_at, status, sheet_name, source_document_no,
           source_date_raw, row_count, error_count, created_order_id,
           confirmed_by, confirmed_at
      FROM shipyard_prewarehouse_outbound_imports
"""
_ROW_SELECT = """
    SELECT row_id, import_id, source_row_no, sequence_no, ship_no,
           pallet_no, material_spec, requested_quantity, unit, keeper,
           remark, raw_row_json, error_json, created_order_line_id
      FROM shipyard_prewarehouse_outbound_import_rows
"""


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    return str(value)


def _conflict(reason: str, message: str, **details: Any):
    return PreWarehouseOutboundImportConflictError(
        message,
        {"reason": reason, **details},
    )


def _json_text(value: Any) -> str:
    return json.dumps(
        value,
        ensure_ascii=False,
        allow_nan=False,
        separators=(",", ":"),
        sort_keys=True,
    )


def _can_confirm(status: str, error_count: int, row_count: int) -> bool:
    return status == "PARSED" and error_count == 0 and row_count > 0


def _import_summary(row: Any) -> dict[str, Any]:
    return {
        "import_id": str(row.import_id),
        "warehouse_id": int(row.warehouse_id),
        "status": row.status,
        "source_document_no": row.source_document_no,
        "source_date_raw": row.source_date_raw,
        "sheet_name": row.sheet_name,
        "row_count": int(row.row_count),
        "error_count": int(row.error_count),
        "can_confirm": _can_confirm(
            row.status,
            int(row.error_count),
            int(row.row_count),
        ),
        "created_order_id": (
            str(row.created_order_id)
            if row.created_order_id is not None
            else None
        ),
        "uploaded_by": row.uploaded_by,
        "uploaded_at": _iso(row.uploaded_at),
        "confirmed_by": row.confirmed_by,
        "confirmed_at": _iso(row.confirmed_at),
        "file_name": row.file_name,
        "file_size": int(row.file_size),
        "file_sha256": row.file_sha256,
    }


def _import_row_payload(row: Any) -> dict[str, Any]:
    return {
        "row_id": str(row.row_id),
        "import_id": str(row.import_id),
        "source_row_no": int(row.source_row_no),
        "sequence_no": row.sequence_no,
        "ship_no": row.ship_no,
        "pallet_no": row.pallet_no,
        "material_spec": row.material_spec,
        "requested_quantity": row.requested_quantity,
        "unit": row.unit,
        "keeper": row.keeper,
        "remark": row.remark,
        "raw_row": json.loads(row.raw_row_json),
        "errors": json.loads(row.error_json),
        "created_order_line_id": (
            str(row.created_order_line_id)
            if row.created_order_line_id is not None
            else None
        ),
    }


def _build_import_detail(db, *, import_id: str) -> dict[str, Any] | None:
    row = db.execute(
        text(_IMPORT_SELECT + " WHERE import_id = :import_id"),
        {"import_id": import_id},
    ).fetchone()
    if row is None:
        return None
    row_rows = db.execute(
        text(
            _ROW_SELECT
            + " WHERE import_id = :import_id"
            + " ORDER BY source_row_no ASC, row_id ASC"
        ),
        {"import_id": import_id},
    ).fetchall()
    payload = _import_summary(row)
    payload["rows"] = [_import_row_payload(item) for item in row_rows]
    payload["row_errors"] = [
        error for item in payload["rows"] for error in item["errors"]
    ]
    return payload


def get_prewarehouse_outbound_import_warehouse_id(
    db, *, import_id: str
) -> int | None:
    row = db.execute(
        text(
            "SELECT warehouse_id FROM shipyard_prewarehouse_outbound_imports "
            "WHERE import_id = :import_id"
        ),
        {"import_id": import_id},
    ).fetchone()
    return int(row.warehouse_id) if row is not None else None


def get_prewarehouse_outbound_import(
    db, *, import_id: str
) -> dict[str, Any] | None:
    return _build_import_detail(db, import_id=import_id)


def get_prewarehouse_outbound_import_file(
    db, *, import_id: str
) -> dict[str, Any] | None:
    row = db.execute(
        text(
            """
            SELECT file_name, file_sha256, file_size, file_bytes
              FROM shipyard_prewarehouse_outbound_imports
             WHERE import_id = :import_id
            """
        ),
        {"import_id": import_id},
    ).fetchone()
    if row is None:
        return None
    return {
        "file_name": row.file_name,
        "file_sha256": row.file_sha256,
        "file_size": int(row.file_size),
        "file_bytes": bytes(row.file_bytes),
    }


def list_prewarehouse_outbound_imports(
    db,
    *,
    warehouse_id: int,
    status: str | None = None,
    limit: int = 50,
    offset: int = 0,
) -> dict[str, Any]:
    if status is not None and status not in _IMPORT_STATUSES:
        raise PreWarehouseOutboundImportValidationError(
            "status 必须是 PARSED 或 CONFIRMED",
            {"field": "status"},
        )
    where = "WHERE warehouse_id = :warehouse_id"
    params: dict[str, Any] = {"warehouse_id": warehouse_id}
    if status is not None:
        where += " AND status = :status"
        params["status"] = status
    total_row = db.execute(
        text(
            f"SELECT COUNT(*) AS total FROM shipyard_prewarehouse_outbound_imports {where}"
        ),
        params,
    ).fetchone()
    rows = db.execute(
        text(
            _IMPORT_SELECT
            + f" {where}"
            + " ORDER BY uploaded_at DESC, import_id DESC"
            + " LIMIT :limit OFFSET :offset"
        ),
        {**params, "limit": limit, "offset": offset},
    ).fetchall()
    return {
        "warehouse_id": warehouse_id,
        "imports": [_import_summary(row) for row in rows],
        "total": int(total_row.total) if total_row is not None else 0,
        "limit": limit,
        "offset": offset,
    }


def _existing_upload_payload(
    db,
    *,
    import_id: str,
    status: str,
    created_order_id: Any,
) -> tuple[dict[str, Any], bool]:
    if status == "CONFIRMED":
        raise _conflict(
            "FILE_ALREADY_CONFIRMED",
            "同仓同字节的文件已经确认并生成出库单，不能再次导入",
            import_id=str(import_id),
            created_order_id=(
                str(created_order_id)
                if created_order_id is not None
                else None
            ),
        )
    detail = _build_import_detail(db, import_id=str(import_id))
    if detail is None:
        raise RuntimeError("同文件幂等预览读取失败")
    if detail["status"] != "PARSED":
        raise _conflict(
            "FILE_ALREADY_CONFIRMED",
            "同仓同字节的文件已经确认并生成出库单，不能再次导入",
            import_id=str(import_id),
            created_order_id=detail["created_order_id"],
        )
    db.commit()
    return detail, False


def create_prewarehouse_outbound_import(
    db,
    *,
    warehouse_id: int,
    file_name: str,
    content: bytes,
    uploaded_by: str,
) -> tuple[dict[str, Any], bool]:
    try:
        warehouse = db.execute(
            text("SELECT 1 FROM warehouses WHERE warehouse_id = :warehouse_id"),
            {"warehouse_id": warehouse_id},
        ).fetchone()
        if warehouse is None:
            raise PreWarehouseOutboundImportValidationError(
                "仓库不存在",
                {"reason": "WAREHOUSE_NOT_FOUND", "field": "warehouse_id"},
            )
        file_sha256 = hashlib.sha256(content).hexdigest()
        existing = db.execute(
            text(
                """
                SELECT import_id, status, created_order_id
                  FROM shipyard_prewarehouse_outbound_imports
                 WHERE warehouse_id = :warehouse_id
                   AND file_sha256 = :file_sha256
                 FOR SHARE
                """
            ),
            {"warehouse_id": warehouse_id, "file_sha256": file_sha256},
        ).fetchone()
        if existing is not None:
            return _existing_upload_payload(
                db,
                import_id=str(existing.import_id),
                status=existing.status,
                created_order_id=existing.created_order_id,
            )

        parsed = parse_prewarehouse_outbound_import_workbook(content)
        inserted = db.execute(
            text(
                """
                INSERT INTO shipyard_prewarehouse_outbound_imports
                    (warehouse_id, file_name, file_size, file_sha256,
                     file_bytes, uploaded_by, status, sheet_name,
                     source_document_no, source_date_raw, row_count,
                     error_count)
                VALUES
                    (:warehouse_id, :file_name, :file_size, :file_sha256,
                     :file_bytes, :uploaded_by, 'PARSED', :sheet_name,
                     :source_document_no, :source_date_raw, :row_count,
                     :error_count)
                ON CONFLICT (warehouse_id, file_sha256) DO NOTHING
                RETURNING import_id
                """
            ),
            {
                "warehouse_id": warehouse_id,
                "file_name": file_name,
                "file_size": len(content),
                "file_sha256": file_sha256,
                "file_bytes": content,
                "uploaded_by": uploaded_by,
                "sheet_name": parsed.sheet_name,
                "source_document_no": parsed.source_document_no,
                "source_date_raw": parsed.source_date_raw,
                "row_count": parsed.row_count,
                "error_count": parsed.error_count,
            },
        ).fetchone()
        if inserted is None:
            # Another upload for this warehouse/SHA won the unique race. Its
            # committed row is the one canonical preview (or the 409 source).
            existing = db.execute(
                text(
                    """
                    SELECT import_id, status, created_order_id
                      FROM shipyard_prewarehouse_outbound_imports
                     WHERE warehouse_id = :warehouse_id
                       AND file_sha256 = :file_sha256
                     FOR SHARE
                    """
                ),
                {
                    "warehouse_id": warehouse_id,
                    "file_sha256": file_sha256,
                },
            ).fetchone()
            if existing is None:
                raise RuntimeError("同文件并发上传后无法读取已存预览")
            return _existing_upload_payload(
                db,
                import_id=str(existing.import_id),
                status=existing.status,
                created_order_id=existing.created_order_id,
            )
        import_id = str(inserted.import_id)
        row_params = [
            {
                "import_id": import_id,
                "source_row_no": item["source_row_no"],
                "sequence_no": item["sequence_no"],
                "ship_no": item["ship_no"],
                "pallet_no": item["pallet_no"],
                "material_spec": item["material_spec"],
                "requested_quantity": item["requested_quantity"],
                "unit": item["unit"],
                "keeper": item["keeper"],
                "remark": item["remark"],
                "raw_row_json": _json_text(item["raw_row"]),
                "error_json": _json_text(item["errors"]),
            }
            for item in parsed.rows
        ]
        if row_params:
            db.execute(
                text(
                    """
                    INSERT INTO shipyard_prewarehouse_outbound_import_rows
                        (import_id, source_row_no, sequence_no, ship_no,
                         pallet_no, material_spec, requested_quantity, unit,
                         keeper, remark, raw_row_json, error_json)
                    VALUES
                        (:import_id, :source_row_no, :sequence_no, :ship_no,
                         :pallet_no, :material_spec, :requested_quantity,
                         :unit, :keeper, :remark, :raw_row_json, :error_json)
                    """
                ),
                row_params,
            )
        write_audit_log(
            db,
            action_type=ACTION_OUTBOUND_IMPORT_CREATED,
            entity_type="shipyard_prewarehouse_outbound_import",
            entity_id=0,
            user_id=uploaded_by,
            warehouse_id=warehouse_id,
            details={
                "import_id": import_id,
                "warehouse_id": warehouse_id,
                "status": "PARSED",
                "sheet_name": parsed.sheet_name,
                "source_document_no": parsed.source_document_no,
                "source_date_raw": parsed.source_date_raw,
                "row_count": parsed.row_count,
                "error_count": parsed.error_count,
                "file_name": file_name,
                "file_size": len(content),
                "file_sha256": file_sha256,
                "uploaded_by": uploaded_by,
            },
        )
        detail = _build_import_detail(db, import_id=import_id)
        if detail is None:
            raise RuntimeError("导入预览保存后无法读取")
        db.commit()
        return detail, True
    except Exception:
        db.rollback()
        raise


def confirm_prewarehouse_outbound_import(
    db,
    *,
    import_id: str,
    confirmed_by: str,
) -> tuple[dict[str, Any], bool]:
    """Confirm one clean, non-empty PARSED import exactly once.

    The import row lock serializes repeated/concurrent confirmation. All order,
    line, import binding and audit writes happen in this one transaction.
    """

    try:
        imported = db.execute(
            text(
                _IMPORT_SELECT + " WHERE import_id = :import_id FOR UPDATE"
            ),
            {"import_id": import_id},
        ).fetchone()
        if imported is None:
            raise PreWarehouseOutboundImportNotFoundError("新出库导入不存在")

        if imported.status == "CONFIRMED":
            detail = _build_import_detail(db, import_id=import_id)
            order = _build_order_detail(
                db, order_id=str(imported.created_order_id)
            )
            if detail is None or order is None:
                raise RuntimeError("已确认导入无法读取原单")
            db.commit()
            return {"import": detail, "order": order}, False
        if imported.status != "PARSED":
            raise _conflict(
                "IMPORT_STATUS_INVALID",
                "只有待确认的导入预览可以确认",
                import_id=import_id,
                status=imported.status,
            )

        rows = db.execute(
            text(
                _ROW_SELECT
                + " WHERE import_id = :import_id"
                + " ORDER BY source_row_no ASC, row_id ASC"
                + " FOR UPDATE"
            ),
            {"import_id": import_id},
        ).fetchall()
        actual_error_count = sum(len(json.loads(row.error_json)) for row in rows)
        if int(imported.error_count) != 0 or actual_error_count != 0:
            raise _conflict(
                "IMPORT_HAS_ERRORS",
                "导入存在错误行，整批不可确认；请修正后重新上传",
                import_id=import_id,
                error_count=actual_error_count,
            )
        if int(imported.row_count) < 1 or not rows:
            raise _conflict(
                "IMPORT_HAS_NO_ROWS",
                "导入没有有效数据行，不能确认建单",
                import_id=import_id,
            )
        if len(rows) != int(imported.row_count):
            raise _conflict(
                "IMPORT_STATE_INCONSISTENT",
                "导入行数与预览状态不一致，不能确认",
                import_id=import_id,
            )
        for row in rows:
            if not row.ship_no or not row.requested_quantity:
                raise _conflict(
                    "IMPORT_STATE_INCONSISTENT",
                    "有效导入行缺少建单必需字段，不能确认",
                    import_id=import_id,
                    row_no=int(row.source_row_no),
                )
            try:
                quantity = Decimal(row.requested_quantity)
            except InvalidOperation:
                raise _conflict(
                    "IMPORT_STATE_INCONSISTENT",
                    "导入数量不是规范十进制文本，不能确认",
                    import_id=import_id,
                    row_no=int(row.source_row_no),
                ) from None
            if (
                not quantity.is_finite()
                or quantity <= 0
                or quantity > _MAX_QUANTITY
            ):
                raise _conflict(
                    "IMPORT_STATE_INCONSISTENT",
                    "导入数量超出允许范围，不能确认",
                    import_id=import_id,
                    row_no=int(row.source_row_no),
                )

        warehouse_id = int(imported.warehouse_id)
        inserted_order = db.execute(
            text(
                """
                INSERT INTO shipyard_prewarehouse_outbound_orders
                    (warehouse_id, source_document_no, status, created_by)
                VALUES
                    (:warehouse_id, :source_document_no, 'PENDING', :created_by)
                RETURNING order_id
                """
            ),
            {
                "warehouse_id": warehouse_id,
                "source_document_no": imported.source_document_no,
                "created_by": confirmed_by,
            },
        ).fetchone()
        if inserted_order is None:
            raise RuntimeError("导入确认插入出库单后未返回 order_id")
        order_id = str(inserted_order.order_id)
        line_details: list[dict[str, Any]] = []
        for line_no, row in enumerate(rows, start=1):
            requested = Decimal(row.requested_quantity).quantize(
                _QUANTITY_QUANTUM
            )
            inserted_line = db.execute(
                text(
                    """
                    INSERT INTO shipyard_prewarehouse_outbound_order_lines
                        (order_id, warehouse_id, line_no, ship_no, pallet_no,
                         material_spec, requested_quantity, fulfilled_quantity,
                         status)
                    VALUES
                        (:order_id, :warehouse_id, :line_no, :ship_no,
                         :pallet_no, :material_spec, :requested_quantity,
                         0, 'PENDING')
                    RETURNING line_id
                    """
                ),
                {
                    "order_id": order_id,
                    "warehouse_id": warehouse_id,
                    "line_no": line_no,
                    "ship_no": row.ship_no,
                    "pallet_no": row.pallet_no,
                    "material_spec": row.material_spec,
                    "requested_quantity": requested,
                },
            ).fetchone()
            if inserted_line is None:
                raise RuntimeError("导入确认插入出库行后未返回 line_id")
            line_id = str(inserted_line.line_id)
            db.execute(
                text(
                    """
                    UPDATE shipyard_prewarehouse_outbound_import_rows
                       SET created_order_line_id = :line_id
                     WHERE row_id = :row_id
                    """
                ),
                {"line_id": line_id, "row_id": str(row.row_id)},
            )
            line_details.append(
                {
                    "line_id": line_id,
                    "line_no": line_no,
                    "ship_no": row.ship_no,
                    "pallet_no": row.pallet_no,
                    "material_spec": row.material_spec,
                    "requested_quantity": format(requested, "f"),
                }
            )

        db.execute(
            text(
                """
                UPDATE shipyard_prewarehouse_outbound_imports
                   SET status = 'CONFIRMED',
                       created_order_id = :order_id,
                       confirmed_by = :confirmed_by,
                       confirmed_at = clock_timestamp()
                 WHERE import_id = :import_id
                """
            ),
            {
                "order_id": order_id,
                "confirmed_by": confirmed_by,
                "import_id": import_id,
            },
        )
        order_audit_details: dict[str, Any] = {
            "order_id": order_id,
            "warehouse_id": warehouse_id,
            "source_document_no": imported.source_document_no,
            "status": "PENDING",
            "created_by": confirmed_by,
            "line_count": len(line_details),
            "line_ids_sha256": hashlib.sha256(
                "\n".join(item["line_id"] for item in line_details).encode(
                    "ascii"
                )
            ).hexdigest(),
            "source": "outbound_import",
            "import_id": import_id,
        }
        # Small confirmations keep the same detailed line trail as B169's
        # manual order audit. Large batches would exceed the audit row's
        # indexed JSON size, so they keep the count and a lossless SHA-256 of
        # the created line-id order instead of risking a 503 at commit.
        if len(
            json.dumps(
                {**order_audit_details, "lines": line_details},
                ensure_ascii=True,
            ).encode("utf-8")
        ) <= 6000:
            order_audit_details["lines"] = line_details
        write_audit_log(
            db,
            action_type=ACTION_OUTBOUND_ORDER_CREATED,
            entity_type="shipyard_prewarehouse_outbound_order",
            entity_id=0,
            user_id=confirmed_by,
            warehouse_id=warehouse_id,
            details=order_audit_details,
        )
        write_audit_log(
            db,
            action_type=ACTION_OUTBOUND_IMPORT_CONFIRMED,
            entity_type="shipyard_prewarehouse_outbound_import",
            entity_id=0,
            user_id=confirmed_by,
            warehouse_id=warehouse_id,
            details={
                "import_id": import_id,
                "warehouse_id": warehouse_id,
                "order_id": order_id,
                "status": "CONFIRMED",
                "row_count": int(imported.row_count),
                "confirmed_by": confirmed_by,
            },
        )
        detail = _build_import_detail(db, import_id=import_id)
        order = _build_order_detail(db, order_id=order_id)
        if detail is None or order is None:
            raise RuntimeError("导入确认后无法读取预览或出库单")
        db.commit()
        return {"import": detail, "order": order}, True
    except Exception:
        db.rollback()
        raise

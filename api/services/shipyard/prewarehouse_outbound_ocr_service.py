"""B177 reviewable OCR drafts for paper prewarehouse outbound dispatch sheets.

Uploads keep the original and the manually masked OCR copy separately. OCR is
an explicit, one-success-only operation against the stored OCR copy; it only
produces an editable draft. Confirmation is the sole point that creates the
same PENDING order/line shape as B169 and binds every draft row to its line.
"""

from __future__ import annotations

import hashlib
import json
import unicodedata
from datetime import date, datetime
from decimal import Decimal
from typing import Any

from sqlalchemy import text

from services.audit_service import write_audit_log
from services.shipyard.errors import (
    OcrProviderError,
    OcrUnavailableError,
    PreWarehouseOutboundOcrDraftConflictError,
    PreWarehouseOutboundOcrDraftNotFoundError,
    PreWarehouseOutboundOcrDraftValidationError,
    PreWarehouseOutboundOcrFailedError,
    PreWarehouseOutboundOcrUnavailableError,
)
from services.shipyard.prewarehouse_outbound_ocr_parser import (
    InvalidTableOcrResultError,
    extract_ocr_draft,
    normalize_table_ocr_result,
    validate_draft_row_values,
)
from services.shipyard import prewarehouse_outbound_ocr_table as table_ocr
from services.shipyard.prewarehouse_outbound_service import (
    ACTION_OUTBOUND_ORDER_CREATED,
    _build_order_detail,
)


ACTION_OUTBOUND_OCR_DRAFT_CREATED = (
    "SHIPYARD_PREWAREHOUSE_OUTBOUND_OCR_DRAFT_CREATED"
)
ACTION_OUTBOUND_OCR_DRAFT_UPDATED = (
    "SHIPYARD_PREWAREHOUSE_OUTBOUND_OCR_DRAFT_UPDATED"
)
ACTION_OUTBOUND_OCR_RECOGNIZED = (
    "SHIPYARD_PREWAREHOUSE_OUTBOUND_OCR_RECOGNIZED"
)
ACTION_OUTBOUND_OCR_DRAFT_CONFIRMED = (
    "SHIPYARD_PREWAREHOUSE_OUTBOUND_OCR_DRAFT_CONFIRMED"
)

_DRAFT_STATUSES = ("DRAFT", "CONFIRMED")
_OCR_STATUSES = ("NOT_RUN", "UNAVAILABLE", "FAILED", "OCR_DONE")
_IMAGE_TYPES = ("image/jpeg", "image/png", "image/webp")
_MAX_FILE_BYTES = 10 * 1024 * 1024
_MAX_QUANTITY = Decimal("99999999999999.9999")
_QUANTITY_QUANTUM = Decimal("0.0001")
_DRAFT_FIELDS = (
    "ship_no",
    "pallet_no",
    "material_spec",
    "requested_quantity",
    "unit",
    "remark",
)
_UPDATE_FIELDS = frozenset(
    {"source_document_no", "source_date_raw", "rows"}
)
_ROW_FIELDS = frozenset(_DRAFT_FIELDS)

_DRAFT_SELECT = """
    SELECT draft_id, warehouse_id, status, ocr_status, source_document_no,
           source_date_raw, original_file_name, original_content_type,
           original_file_size, original_file_sha256, original_uploaded_by,
           original_uploaded_at, ocr_file_name, ocr_content_type,
           ocr_file_size, ocr_file_sha256, ocr_uploaded_by, ocr_uploaded_at,
           updated_by, updated_at, reviewed_by, reviewed_at, row_count,
           error_count, draft_errors_json, created_order_id, confirmed_by,
           confirmed_at
      FROM shipyard_prewarehouse_outbound_ocr_drafts
"""
_ROW_SELECT = """
    SELECT row_id, draft_id, row_no, ocr_suggestion_json, ship_no,
           pallet_no, material_spec, requested_quantity, unit, remark,
           error_json, created_order_line_id
      FROM shipyard_prewarehouse_outbound_ocr_draft_rows
"""
_ATTEMPT_SELECT = """
    SELECT attempt_id, draft_id, attempt_no, status, provider,
           ocr_file_sha256, requested_by, requested_at, completed_at,
           raw_result_json, tables_json, cells_json, error_code, error_message
      FROM shipyard_prewarehouse_outbound_ocr_attempts
"""


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    return str(value)


def _json_text(value: Any) -> str:
    return json.dumps(
        value,
        ensure_ascii=False,
        allow_nan=False,
        separators=(",", ":"),
        sort_keys=True,
    )


def _conflict(reason: str, message: str, **details: Any):
    return PreWarehouseOutboundOcrDraftConflictError(
        message,
        {"reason": reason, **details},
    )


def _validation(message: str, **details: Any):
    return PreWarehouseOutboundOcrDraftValidationError(message, details or None)


def _can_confirm(row: Any) -> bool:
    return (
        row.status == "DRAFT"
        and row.reviewed_at is not None
        and int(row.error_count) == 0
        and int(row.row_count) > 0
    )


def _file_metadata(row: Any, prefix: str) -> dict[str, Any] | None:
    file_name = getattr(row, f"{prefix}_file_name")
    if file_name is None:
        return None
    return {
        "file_name": file_name,
        "content_type": getattr(row, f"{prefix}_content_type"),
        "size": int(getattr(row, f"{prefix}_file_size")),
        "sha256": getattr(row, f"{prefix}_file_sha256"),
        "uploaded_by": getattr(row, f"{prefix}_uploaded_by"),
        "uploaded_at": _iso(getattr(row, f"{prefix}_uploaded_at")),
    }


def _draft_summary(row: Any) -> dict[str, Any]:
    original = _file_metadata(row, "original")
    ocr_file = _file_metadata(row, "ocr")
    return {
        "draft_id": str(row.draft_id),
        "warehouse_id": int(row.warehouse_id),
        "status": row.status,
        "ocr_status": row.ocr_status,
        "source_document_no": row.source_document_no,
        "source_date_raw": row.source_date_raw,
        "row_count": int(row.row_count),
        "error_count": int(row.error_count),
        "can_confirm": _can_confirm(row),
        "created_order_id": (
            str(row.created_order_id)
            if row.created_order_id is not None
            else None
        ),
        "original_file": original,
        "ocr_file": ocr_file,
        "has_ocr_file": ocr_file is not None,
        "uploaded_by": row.original_uploaded_by,
        "uploaded_at": _iso(row.original_uploaded_at),
        "updated_by": row.updated_by,
        "updated_at": _iso(row.updated_at),
        "reviewed_by": row.reviewed_by,
        "reviewed_at": _iso(row.reviewed_at),
        "confirmed_by": row.confirmed_by,
        "confirmed_at": _iso(row.confirmed_at),
    }


def _row_payload(row: Any) -> dict[str, Any]:
    return {
        "row_id": str(row.row_id),
        "draft_id": str(row.draft_id),
        "row_no": int(row.row_no),
        "ship_no": row.ship_no,
        "pallet_no": row.pallet_no,
        "material_spec": row.material_spec,
        "requested_quantity": row.requested_quantity,
        "unit": row.unit,
        "remark": row.remark,
        "ocr_suggestion": (
            json.loads(row.ocr_suggestion_json)
            if row.ocr_suggestion_json is not None
            else None
        ),
        "errors": json.loads(row.error_json),
        "created_order_line_id": (
            str(row.created_order_line_id)
            if row.created_order_line_id is not None
            else None
        ),
    }


def _attempt_summary(row: Any, *, include_raw: bool = False) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "attempt_id": str(row.attempt_id),
        "attempt_no": int(row.attempt_no),
        "status": row.status,
        "provider": row.provider,
        "ocr_file_sha256": row.ocr_file_sha256,
        "requested_by": row.requested_by,
        "requested_at": _iso(row.requested_at),
        "completed_at": _iso(row.completed_at),
        "error_code": row.error_code,
        "error_message": row.error_message,
    }
    if include_raw:
        payload["raw_result"] = (
            json.loads(row.raw_result_json)
            if row.raw_result_json is not None
            else None
        )
        payload["tables"] = (
            json.loads(row.tables_json) if row.tables_json is not None else None
        )
        payload["cells"] = (
            json.loads(row.cells_json) if row.cells_json is not None else None
        )
    return payload


def _build_draft_detail(
    db,
    *,
    draft_id: str,
    include_raw: bool = False,
) -> dict[str, Any] | None:
    row = db.execute(
        text(_DRAFT_SELECT + " WHERE draft_id = :draft_id"),
        {"draft_id": draft_id},
    ).fetchone()
    if row is None:
        return None
    row_rows = db.execute(
        text(
            _ROW_SELECT
            + " WHERE draft_id = :draft_id"
            + " ORDER BY row_no ASC, row_id ASC"
        ),
        {"draft_id": draft_id},
    ).fetchall()
    attempts = db.execute(
        text(
            _ATTEMPT_SELECT
            + " WHERE draft_id = :draft_id"
            + " ORDER BY attempt_no ASC, attempt_id ASC"
        ),
        {"draft_id": draft_id},
    ).fetchall()
    payload = _draft_summary(row)
    payload["rows"] = [_row_payload(item) for item in row_rows]
    payload["row_errors"] = [
        error for item in payload["rows"] for error in item["errors"]
    ]
    payload["draft_errors"] = json.loads(row.draft_errors_json)
    payload["errors"] = payload["draft_errors"] + payload["row_errors"]
    payload["recognition_attempts"] = [
        _attempt_summary(item, include_raw=include_raw) for item in attempts
    ]
    payload["latest_attempt"] = (
        payload["recognition_attempts"][-1]
        if payload["recognition_attempts"]
        else None
    )
    latest = attempts[-1] if attempts else None
    payload["ocr_error"] = (
        {
            "attempt_id": str(latest.attempt_id),
            "status": latest.status,
            "code": latest.error_code,
            "message": latest.error_message,
        }
        if latest is not None and latest.status != "OCR_DONE"
        else None
    )
    success = next(
        (item for item in reversed(attempts) if item.status == "OCR_DONE"),
        None,
    )
    payload["ocr_tables"] = (
        json.loads(success.tables_json) if success is not None else []
    )
    payload["ocr_cells"] = (
        json.loads(success.cells_json) if success is not None else []
    )
    if include_raw:
        payload["ocr_raw_result"] = (
            json.loads(success.raw_result_json) if success is not None else None
        )
    return payload


def get_prewarehouse_outbound_ocr_draft_warehouse_id(
    db, *, draft_id: str
) -> int | None:
    row = db.execute(
        text(
            "SELECT warehouse_id FROM shipyard_prewarehouse_outbound_ocr_drafts "
            "WHERE draft_id = :draft_id"
        ),
        {"draft_id": draft_id},
    ).fetchone()
    return int(row.warehouse_id) if row is not None else None


def get_prewarehouse_outbound_ocr_draft(
    db, *, draft_id: str, include_raw: bool = False
) -> dict[str, Any] | None:
    return _build_draft_detail(db, draft_id=draft_id, include_raw=include_raw)


def get_prewarehouse_outbound_ocr_file(
    db, *, draft_id: str, kind: str
) -> dict[str, Any] | None:
    if kind == "original":
        columns = (
            "original_file_name, original_content_type, original_file_size, "
            "original_file_sha256, original_file_bytes"
        )
        name_field = "original_file_name"
    elif kind == "ocr":
        columns = (
            "ocr_file_name, ocr_content_type, ocr_file_size, "
            "ocr_file_sha256, ocr_file_bytes"
        )
        name_field = "ocr_file_name"
    else:
        raise ValueError("OCR 文件类型必须是 original 或 ocr")
    row = db.execute(
        text(
            f"SELECT {columns} "
            "FROM shipyard_prewarehouse_outbound_ocr_drafts "
            "WHERE draft_id = :draft_id"
        ),
        {"draft_id": draft_id},
    ).fetchone()
    if row is None or getattr(row, name_field) is None:
        return None
    prefix = "original" if kind == "original" else "ocr"
    return {
        "file_name": getattr(row, f"{prefix}_file_name"),
        "content_type": getattr(row, f"{prefix}_content_type"),
        "file_size": int(getattr(row, f"{prefix}_file_size")),
        "file_sha256": getattr(row, f"{prefix}_file_sha256"),
        "file_bytes": bytes(getattr(row, f"{prefix}_file_bytes")),
    }


def list_prewarehouse_outbound_ocr_drafts(
    db,
    *,
    warehouse_id: int,
    status: str | None = None,
    limit: int = 50,
    offset: int = 0,
) -> dict[str, Any]:
    if status is not None and status not in _DRAFT_STATUSES:
        raise _validation("status 必须是 DRAFT 或 CONFIRMED", field="status")
    where = "WHERE warehouse_id = :warehouse_id"
    params: dict[str, Any] = {"warehouse_id": warehouse_id}
    if status is not None:
        where += " AND status = :status"
        params["status"] = status
    total_row = db.execute(
        text(
            "SELECT COUNT(*) AS total "
            "FROM shipyard_prewarehouse_outbound_ocr_drafts "
            f"{where}"
        ),
        params,
    ).fetchone()
    rows = db.execute(
        text(
            _DRAFT_SELECT
            + f" {where}"
            + " ORDER BY original_uploaded_at DESC, draft_id DESC"
            + " LIMIT :limit OFFSET :offset"
        ),
        {**params, "limit": limit, "offset": offset},
    ).fetchall()
    return {
        "warehouse_id": warehouse_id,
        "drafts": [_draft_summary(row) for row in rows],
        "total": int(total_row.total) if total_row is not None else 0,
        "limit": limit,
        "offset": offset,
    }


def _validate_upload_file(
    *,
    file_name: str,
    content_type: str,
    content: bytes,
    field: str,
) -> None:
    if not isinstance(content, bytes) or not content:
        raise _validation(f"{field} 不能为空", reason="FILE_REQUIRED", field=field)
    if len(content) > _MAX_FILE_BYTES:
        raise _validation(
            f"{field} 超过 10MB 上限",
            reason="FILE_TOO_LARGE",
            field=field,
        )
    if content_type not in _IMAGE_TYPES:
        raise _validation(
            f"{field} 仅支持 JPEG、PNG 或 WebP 图片",
            reason="UNSUPPORTED_FILE_TYPE",
            field=field,
        )
    if (
        not isinstance(file_name, str)
        or not file_name.strip()
        or len(file_name) > 255
    ):
        raise _validation(f"{field} 文件名无效", field=field)


def create_prewarehouse_outbound_ocr_draft(
    db,
    *,
    warehouse_id: int,
    original_file_name: str,
    original_content_type: str,
    original_content: bytes,
    uploaded_by: str,
    ocr_file_name: str | None = None,
    ocr_content_type: str | None = None,
    ocr_content: bytes | None = None,
) -> dict[str, Any]:
    try:
        exists = db.execute(
            text("SELECT 1 FROM warehouses WHERE warehouse_id = :warehouse_id"),
            {"warehouse_id": warehouse_id},
        ).fetchone()
        if exists is None:
            raise _validation(
                "仓库不存在",
                reason="WAREHOUSE_NOT_FOUND",
                field="warehouse_id",
            )
        _validate_upload_file(
            file_name=original_file_name,
            content_type=original_content_type,
            content=original_content,
            field="original_file",
        )
        has_ocr_file = ocr_content is not None
        if has_ocr_file:
            if ocr_file_name is None or ocr_content_type is None:
                raise _validation(
                    "脱敏副本文件名和类型必须同时提供",
                    field="ocr_file",
                )
            _validate_upload_file(
                file_name=ocr_file_name,
                content_type=ocr_content_type,
                content=ocr_content,
                field="ocr_file",
            )
        else:
            ocr_file_name = None
            ocr_content_type = None

        original_sha = hashlib.sha256(original_content).hexdigest()
        ocr_sha = (
            hashlib.sha256(ocr_content).hexdigest()
            if ocr_content is not None
            else None
        )
        inserted = db.execute(
            text(
                """
                INSERT INTO shipyard_prewarehouse_outbound_ocr_drafts
                    (warehouse_id, status, ocr_status,
                     original_file_name, original_content_type,
                     original_file_size, original_file_sha256,
                     original_file_bytes, original_uploaded_by,
                     ocr_file_name, ocr_content_type, ocr_file_size,
                     ocr_file_sha256, ocr_file_bytes, ocr_uploaded_by,
                     ocr_uploaded_at, updated_by)
                VALUES
                    (:warehouse_id, 'DRAFT', 'NOT_RUN',
                     :original_file_name, :original_content_type,
                     :original_file_size, :original_file_sha256,
                     :original_file_bytes, :uploaded_by,
                     :ocr_file_name, :ocr_content_type, :ocr_file_size,
                     :ocr_file_sha256, :ocr_file_bytes, :ocr_uploaded_by,
                     CASE WHEN :has_ocr_file THEN clock_timestamp() ELSE NULL END,
                     :uploaded_by)
                RETURNING draft_id
                """
            ),
            {
                "warehouse_id": warehouse_id,
                "original_file_name": original_file_name,
                "original_content_type": original_content_type,
                "original_file_size": len(original_content),
                "original_file_sha256": original_sha,
                "original_file_bytes": original_content,
                "uploaded_by": uploaded_by,
                "ocr_file_name": ocr_file_name,
                "ocr_content_type": ocr_content_type,
                "ocr_file_size": len(ocr_content) if ocr_content is not None else None,
                "ocr_file_sha256": ocr_sha,
                "ocr_file_bytes": ocr_content,
                "ocr_uploaded_by": uploaded_by if has_ocr_file else None,
                "has_ocr_file": has_ocr_file,
            },
        ).fetchone()
        if inserted is None:
            raise RuntimeError("OCR 草稿插入后未返回 draft_id")
        draft_id = str(inserted.draft_id)
        write_audit_log(
            db,
            action_type=ACTION_OUTBOUND_OCR_DRAFT_CREATED,
            entity_type="shipyard_prewarehouse_outbound_ocr_draft",
            entity_id=0,
            user_id=uploaded_by,
            warehouse_id=warehouse_id,
            details={
                "draft_id": draft_id,
                "warehouse_id": warehouse_id,
                "status": "DRAFT",
                "ocr_status": "NOT_RUN",
                "original_file_size": len(original_content),
                "original_file_sha256": original_sha,
                "has_ocr_file": has_ocr_file,
                "ocr_file_sha256": ocr_sha,
                "uploaded_by": uploaded_by,
            },
        )
        detail = _build_draft_detail(db, draft_id=draft_id)
        if detail is None:
            raise RuntimeError("OCR 草稿上传后无法读取详情")
        db.commit()
        return detail
    except Exception:
        db.rollback()
        raise


def _optional_source_text(value: Any, *, field: str) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise _validation(f"{field} 必须是字符串或 null", field=field)
    cleaned = value.strip()
    if not cleaned:
        return None
    if len(cleaned) > 255:
        raise _validation(f"{field} 最多 255 个字符", field=field)
    if any(unicodedata.category(char) == "Cc" for char in cleaned):
        raise _validation(f"{field} 不能包含控制字符", field=field)
    return cleaned


def _normalize_update_payload(
    payload: Any,
) -> tuple[str | None, str | None, list[Any]]:
    if not isinstance(payload, dict):
        raise _validation("请求正文必须是 JSON 对象")
    unknown = sorted(set(payload) - _UPDATE_FIELDS)
    if unknown:
        raise _validation(
            "请求包含不支持的字段",
            field="unknown_fields",
            unknown_fields=unknown,
        )
    if "rows" not in payload or not isinstance(payload.get("rows"), list):
        raise _validation("rows 必须是数组", field="rows")
    return (
        _optional_source_text(payload.get("source_document_no"), field="source_document_no"),
        _optional_source_text(payload.get("source_date_raw"), field="source_date_raw"),
        payload["rows"],
    )


def _prepared_update_rows(raw_rows: list[Any]) -> list[dict[str, Any]]:
    prepared: list[dict[str, Any]] = []
    for row_no, item in enumerate(raw_rows, start=1):
        if not isinstance(item, dict):
            prepared.append(
                {
                    "row_no": row_no,
                    "values": {field: None for field in _DRAFT_FIELDS},
                    "errors": [
                        {
                            "row_no": row_no,
                            "field": "row",
                            "code": "INVALID_ROW",
                            "message": "草稿行必须是 JSON 对象",
                        }
                    ],
                }
            )
            continue
        errors: list[dict[str, Any]] = []
        for unknown_field in sorted(set(item) - _ROW_FIELDS):
            errors.append(
                {
                    "row_no": row_no,
                    "field": str(unknown_field),
                    "code": "UNKNOWN_FIELD",
                    "message": f"草稿行不支持字段 {unknown_field}",
                }
            )
        normalized, validation_errors = validate_draft_row_values(
            item,
            row_no=row_no,
        )
        errors.extend(validation_errors)
        prepared.append(
            {
                "row_no": row_no,
                "values": normalized,
                "errors": errors,
            }
        )
    return prepared


def update_prewarehouse_outbound_ocr_draft(
    db,
    *,
    draft_id: str,
    payload: Any,
    updated_by: str,
) -> dict[str, Any]:
    try:
        draft = db.execute(
            text(_DRAFT_SELECT + " WHERE draft_id = :draft_id FOR UPDATE"),
            {"draft_id": draft_id},
        ).fetchone()
        if draft is None:
            raise PreWarehouseOutboundOcrDraftNotFoundError("OCR 草稿不存在")
        if draft.status != "DRAFT":
            raise _conflict(
                "OCR_DRAFT_CONFIRMED",
                "已确认的 OCR 草稿不能再编辑",
                draft_id=draft_id,
                status=draft.status,
            )
        source_document_no, source_date_raw, raw_rows = _normalize_update_payload(
            payload
        )
        prepared = _prepared_update_rows(raw_rows)
        old_rows = db.execute(
            text(
                "SELECT row_id, row_no FROM shipyard_prewarehouse_outbound_ocr_draft_rows "
                "WHERE draft_id = :draft_id ORDER BY row_no ASC, row_id ASC FOR UPDATE"
            ),
            {"draft_id": draft_id},
        ).fetchall()
        old_by_no = {int(row.row_no): row for row in old_rows}
        for item in prepared:
            row_no = item["row_no"]
            values = item["values"]
            error_json = _json_text(item["errors"])
            existing = old_by_no.get(row_no)
            if existing is not None:
                db.execute(
                    text(
                        """
                        UPDATE shipyard_prewarehouse_outbound_ocr_draft_rows
                           SET ship_no = :ship_no,
                               pallet_no = :pallet_no,
                               material_spec = :material_spec,
                               requested_quantity = :requested_quantity,
                               unit = :unit,
                               remark = :remark,
                               error_json = :error_json
                         WHERE row_id = :row_id
                        """
                    ),
                    {
                        "row_id": str(existing.row_id),
                        **values,
                        "error_json": error_json,
                    },
                )
            else:
                db.execute(
                    text(
                        """
                        INSERT INTO shipyard_prewarehouse_outbound_ocr_draft_rows
                            (draft_id, row_no, ship_no, pallet_no,
                             material_spec, requested_quantity, unit, remark,
                             error_json)
                        VALUES
                            (:draft_id, :row_no, :ship_no, :pallet_no,
                             :material_spec, :requested_quantity, :unit,
                             :remark, :error_json)
                        """
                    ),
                    {
                        "draft_id": draft_id,
                        "row_no": row_no,
                        **values,
                        "error_json": error_json,
                    },
                )
        db.execute(
            text(
                "DELETE FROM shipyard_prewarehouse_outbound_ocr_draft_rows "
                "WHERE draft_id = :draft_id AND row_no > :keep"
            ),
            {"draft_id": draft_id, "keep": len(prepared)},
        )
        draft_errors = (
            [
                {
                    "field": "rows",
                    "code": "ROWS_REQUIRED",
                    "message": "至少需要 1 行有效草稿行",
                }
            ]
            if not prepared
            else []
        )
        error_count = sum(len(item["errors"]) for item in prepared) + len(
            draft_errors
        )
        db.execute(
            text(
                """
                UPDATE shipyard_prewarehouse_outbound_ocr_drafts
                   SET source_document_no = :source_document_no,
                       source_date_raw = :source_date_raw,
                       row_count = :row_count,
                       error_count = :error_count,
                       draft_errors_json = :draft_errors_json,
                       reviewed_by = :updated_by,
                       reviewed_at = clock_timestamp(),
                       updated_by = :updated_by,
                       updated_at = clock_timestamp()
                 WHERE draft_id = :draft_id
                """
            ),
            {
                "source_document_no": source_document_no,
                "source_date_raw": source_date_raw,
                "row_count": len(prepared),
                "error_count": error_count,
                "draft_errors_json": _json_text(draft_errors),
                "updated_by": updated_by,
                "draft_id": draft_id,
            },
        )
        write_audit_log(
            db,
            action_type=ACTION_OUTBOUND_OCR_DRAFT_UPDATED,
            entity_type="shipyard_prewarehouse_outbound_ocr_draft",
            entity_id=0,
            user_id=updated_by,
            warehouse_id=int(draft.warehouse_id),
            details={
                "draft_id": draft_id,
                "warehouse_id": int(draft.warehouse_id),
                "row_count": len(prepared),
                "error_count": error_count,
                "reviewed_by": updated_by,
            },
        )
        detail = _build_draft_detail(db, draft_id=draft_id)
        if detail is None:
            raise RuntimeError("OCR 草稿保存后无法读取详情")
        db.commit()
        return detail
    except Exception:
        db.rollback()
        raise


def _next_attempt_no(db, *, draft_id: str) -> int:
    row = db.execute(
        text(
            "SELECT COALESCE(MAX(attempt_no), 0) + 1 AS next_no "
            "FROM shipyard_prewarehouse_outbound_ocr_attempts "
            "WHERE draft_id = :draft_id"
        ),
        {"draft_id": draft_id},
    ).fetchone()
    return int(row.next_no)


def _insert_attempt(
    db,
    *,
    draft_id: str,
    attempt_no: int,
    status: str,
    provider: str,
    ocr_file_sha256: str,
    requested_by: str,
    raw_result_json: str | None,
    tables_json: str | None,
    cells_json: str | None,
    error_code: str | None,
    error_message: str | None,
) -> str:
    row = db.execute(
        text(
            """
            INSERT INTO shipyard_prewarehouse_outbound_ocr_attempts
                (draft_id, attempt_no, status, provider, ocr_file_sha256,
                 requested_by, requested_at, completed_at, raw_result_json,
                 tables_json, cells_json, error_code, error_message)
            VALUES
                (:draft_id, :attempt_no, :status, :provider, :ocr_file_sha256,
                 :requested_by, clock_timestamp(), clock_timestamp(),
                 :raw_result_json, :tables_json, :cells_json,
                 :error_code, :error_message)
            RETURNING attempt_id
            """
        ),
        {
            "draft_id": draft_id,
            "attempt_no": attempt_no,
            "status": status,
            "provider": provider,
            "ocr_file_sha256": ocr_file_sha256,
            "requested_by": requested_by,
            "raw_result_json": raw_result_json,
            "tables_json": tables_json,
            "cells_json": cells_json,
            "error_code": error_code,
            "error_message": error_message,
        },
    ).fetchone()
    if row is None:
        raise RuntimeError("OCR 识别尝试插入后未返回 attempt_id")
    return str(row.attempt_id)


def _provider_name() -> str:
    try:
        name = table_ocr.table_ocr_provider_name()
    except Exception:
        return "unknown"
    if not isinstance(name, str) or not name.strip():
        return "unknown"
    return name.strip()[:64]


def recognize_prewarehouse_outbound_ocr_draft(
    db,
    *,
    draft_id: str,
    recognized_by: str,
) -> dict[str, Any]:
    """Call the injected OCR adapter once and persist the outcome atomically.

    The draft row lock serializes concurrent explicit recognize requests. A
    failed/unavailable result is committed before the API error is raised, so
    the uploaded files and editable draft are never lost.
    """

    try:
        draft = db.execute(
            text(_DRAFT_SELECT + " WHERE draft_id = :draft_id FOR UPDATE"),
            {"draft_id": draft_id},
        ).fetchone()
        if draft is None:
            raise PreWarehouseOutboundOcrDraftNotFoundError("OCR 草稿不存在")
        if draft.status != "DRAFT":
            raise _conflict(
                "OCR_DRAFT_CONFIRMED",
                "已确认的 OCR 草稿不能再识别",
                draft_id=draft_id,
            )
        if draft.ocr_status == "OCR_DONE":
            raise _conflict(
                "OCR_ALREADY_COMPLETED",
                "该草稿已经成功识别一次，不会再次调用 OCR",
                draft_id=draft_id,
                ocr_status="OCR_DONE",
            )
        if draft.reviewed_at is not None:
            raise _conflict(
                "OCR_REVIEW_LOCKED",
                "该草稿已保存人工校对，不能再调用 OCR 覆盖；如需重新识别请新建草稿",
                draft_id=draft_id,
                reviewed_by=draft.reviewed_by,
                reviewed_at=_iso(draft.reviewed_at),
            )
        if draft.ocr_file_sha256 is None:
            raise _conflict(
                "OCR_FILE_REQUIRED",
                "草稿没有脱敏副本，不能调用表格 OCR；可人工录入",
                draft_id=draft_id,
            )
        file_row = db.execute(
            text(
                "SELECT ocr_file_bytes FROM shipyard_prewarehouse_outbound_ocr_"
                "drafts WHERE draft_id = :draft_id"
            ),
            {"draft_id": draft_id},
        ).fetchone()
        if file_row is None or file_row.ocr_file_bytes is None:
            raise _conflict(
                "OCR_FILE_REQUIRED",
                "草稿没有脱敏副本，不能调用表格 OCR",
                draft_id=draft_id,
            )
        ocr_bytes = bytes(file_row.ocr_file_bytes)
        provider = _provider_name()
        attempt_no = _next_attempt_no(db, draft_id=draft_id)

        raw_result: Any = None
        normalized = None
        extracted = None
        raw_result_json: str | None = None
        tables_json: str | None = None
        cells_json: str | None = None
        failure_status: str | None = None
        failure_code: str | None = None
        failure_message: str | None = None
        try:
            raw_result = table_ocr.recognize_table_image(ocr_bytes)
            normalized = normalize_table_ocr_result(raw_result)
            extracted = extract_ocr_draft(normalized.tables)
            raw_result_json = _json_text(raw_result)
            tables_json = _json_text(list(normalized.tables))
            cells_json = _json_text(list(normalized.cells))
        except OcrUnavailableError as exc:
            failure_status = "UNAVAILABLE"
            failure_code = str(exc.details.get("reason") or "OCR_UNAVAILABLE")
            failure_message = exc.message
        except OcrProviderError as exc:
            failure_status = "FAILED"
            failure_code = str(exc.details.get("reason") or "OCR_PROVIDER_FAILED")
            failure_message = exc.message
        except InvalidTableOcrResultError as exc:
            failure_status = "FAILED"
            failure_code = exc.reason
            failure_message = exc.message
        except (TypeError, ValueError):
            failure_status = "FAILED"
            failure_code = "INVALID_OCR_RESULT"
            failure_message = "表格识别返回内容无法规范化，请人工录入或重新识别"
        except Exception:
            failure_status = "FAILED"
            failure_code = "OCR_PROVIDER_FAILED"
            failure_message = "表格识别失败，请稍后再次点击识别"

        if failure_status is not None:
            attempt_id = _insert_attempt(
                db,
                draft_id=draft_id,
                attempt_no=attempt_no,
                status=failure_status,
                provider=provider,
                ocr_file_sha256=draft.ocr_file_sha256,
                requested_by=recognized_by,
                raw_result_json=None,
                tables_json=None,
                cells_json=None,
                error_code=failure_code,
                error_message=failure_message,
            )
            db.execute(
                text(
                    """
                    UPDATE shipyard_prewarehouse_outbound_ocr_drafts
                       SET ocr_status = :ocr_status,
                           updated_by = :updated_by,
                           updated_at = clock_timestamp()
                     WHERE draft_id = :draft_id
                    """
                ),
                {
                    "ocr_status": failure_status,
                    "updated_by": recognized_by,
                    "draft_id": draft_id,
                },
            )
            db.commit()
            details = {
                "reason": failure_code,
                "draft_id": draft_id,
                "ocr_status": failure_status,
                "attempt_id": attempt_id,
            }
            if failure_status == "UNAVAILABLE":
                raise PreWarehouseOutboundOcrUnavailableError(
                    failure_message or "表格 OCR 不可用，请人工录入",
                    details,
                )
            raise PreWarehouseOutboundOcrFailedError(
                failure_message or "表格识别失败，请稍后重试",
                details,
            )

        assert normalized is not None and extracted is not None
        assert raw_result_json is not None
        assert tables_json is not None and cells_json is not None
        draft_errors = list(extracted.errors)
        row_count = len(extracted.rows)
        error_count = sum(len(item["errors"]) for item in extracted.rows) + len(
            draft_errors
        )
        db.execute(
            text(
                "DELETE FROM shipyard_prewarehouse_outbound_ocr_draft_rows "
                "WHERE draft_id = :draft_id"
            ),
            {"draft_id": draft_id},
        )
        for item in extracted.rows:
            db.execute(
                text(
                    """
                    INSERT INTO shipyard_prewarehouse_outbound_ocr_draft_rows
                        (draft_id, row_no, ocr_suggestion_json, ship_no,
                         pallet_no, material_spec, requested_quantity, unit,
                         remark, error_json)
                    VALUES
                        (:draft_id, :row_no, :ocr_suggestion_json, :ship_no,
                         :pallet_no, :material_spec, :requested_quantity,
                         :unit, :remark, :error_json)
                    """
                ),
                {
                    "draft_id": draft_id,
                    "row_no": item["row_no"],
                    "ocr_suggestion_json": _json_text(item["ocr_suggestion"]),
                    "ship_no": item["ship_no"],
                    "pallet_no": item["pallet_no"],
                    "material_spec": item["material_spec"],
                    "requested_quantity": item["requested_quantity"],
                    "unit": item["unit"],
                    "remark": item["remark"],
                    "error_json": _json_text(item["errors"]),
                },
            )
        attempt_id = _insert_attempt(
            db,
            draft_id=draft_id,
            attempt_no=attempt_no,
            status="OCR_DONE",
            provider=provider,
            ocr_file_sha256=draft.ocr_file_sha256,
            requested_by=recognized_by,
            raw_result_json=raw_result_json,
            tables_json=tables_json,
            cells_json=cells_json,
            error_code=None,
            error_message=None,
        )
        db.execute(
            text(
                """
                UPDATE shipyard_prewarehouse_outbound_ocr_drafts
                   SET ocr_status = 'OCR_DONE',
                       row_count = :row_count,
                       error_count = :error_count,
                       draft_errors_json = :draft_errors_json,
                       reviewed_by = NULL,
                       reviewed_at = NULL,
                       updated_by = :updated_by,
                       updated_at = clock_timestamp()
                 WHERE draft_id = :draft_id
                """
            ),
            {
                "row_count": row_count,
                "error_count": error_count,
                "draft_errors_json": _json_text(draft_errors),
                "updated_by": recognized_by,
                "draft_id": draft_id,
            },
        )
        write_audit_log(
            db,
            action_type=ACTION_OUTBOUND_OCR_RECOGNIZED,
            entity_type="shipyard_prewarehouse_outbound_ocr_draft",
            entity_id=0,
            user_id=recognized_by,
            warehouse_id=int(draft.warehouse_id),
            details={
                "draft_id": draft_id,
                "warehouse_id": int(draft.warehouse_id),
                "attempt_id": attempt_id,
                "status": "OCR_DONE",
                "provider": provider,
                "table_count": len(normalized.tables),
                "cell_count": len(normalized.cells),
                "row_count": row_count,
                "error_count": error_count,
            },
        )
        detail = _build_draft_detail(db, draft_id=draft_id)
        if detail is None:
            raise RuntimeError("OCR 识别后无法读取草稿详情")
        db.commit()
        return detail
    except Exception:
        db.rollback()
        raise


def _stored_row_values(row: Any) -> dict[str, Any]:
    return {field: getattr(row, field) for field in _DRAFT_FIELDS}


def confirm_prewarehouse_outbound_ocr_draft(
    db,
    *,
    draft_id: str,
    confirmed_by: str,
) -> tuple[dict[str, Any], bool]:
    try:
        draft = db.execute(
            text(_DRAFT_SELECT + " WHERE draft_id = :draft_id FOR UPDATE"),
            {"draft_id": draft_id},
        ).fetchone()
        if draft is None:
            raise PreWarehouseOutboundOcrDraftNotFoundError("OCR 草稿不存在")
        if draft.status == "CONFIRMED":
            detail = _build_draft_detail(db, draft_id=draft_id)
            order = _build_order_detail(
                db, order_id=str(draft.created_order_id)
            )
            if detail is None or order is None:
                raise RuntimeError("已确认的 OCR 草稿无法读取原出库单")
            db.commit()
            return {"draft": detail, "order": order}, False
        if draft.status != "DRAFT":
            raise _conflict(
                "OCR_DRAFT_STATUS_INVALID",
                "只有待校对 OCR 草稿可以确认",
                draft_id=draft_id,
                status=draft.status,
            )
        if draft.reviewed_at is None:
            raise _conflict(
                "OCR_DRAFT_NOT_REVIEWED",
                "请先保存人工校对后的草稿，再确认生成出库单",
                draft_id=draft_id,
            )
        if int(draft.error_count) != 0 or json.loads(draft.draft_errors_json):
            raise _conflict(
                "OCR_DRAFT_HAS_ERRORS",
                "OCR 草稿仍有错误，请修正并保存后再确认",
                draft_id=draft_id,
                error_count=int(draft.error_count),
            )
        rows = db.execute(
            text(
                _ROW_SELECT
                + " WHERE draft_id = :draft_id"
                + " ORDER BY row_no ASC, row_id ASC"
                + " FOR UPDATE"
            ),
            {"draft_id": draft_id},
        ).fetchall()
        if int(draft.row_count) < 1 or not rows:
            raise _conflict(
                "OCR_DRAFT_HAS_NO_ROWS",
                "OCR 草稿没有可确认的有效行",
                draft_id=draft_id,
            )
        if len(rows) != int(draft.row_count):
            raise _conflict(
                "OCR_DRAFT_STATE_INCONSISTENT",
                "OCR 草稿行数与状态不一致，不能确认",
                draft_id=draft_id,
            )
        normalized_rows: list[dict[str, Any]] = []
        stored_error_count = 0
        actual_error_count = 0
        for expected_row_no, row in enumerate(rows, start=1):
            row_errors = json.loads(row.error_json)
            stored_error_count += len(row_errors)
            if int(row.row_no) != expected_row_no:
                raise _conflict(
                    "OCR_DRAFT_STATE_INCONSISTENT",
                    "OCR 草稿行号不连续，不能确认",
                    draft_id=draft_id,
                    row_no=expected_row_no,
                )
            normalized, errors = validate_draft_row_values(
                _stored_row_values(row),
                row_no=expected_row_no,
            )
            actual_error_count += len(errors)
            if errors:
                raise _conflict(
                    "OCR_DRAFT_HAS_ERRORS",
                    "OCR 草稿仍有错误，请修正并保存后再确认",
                    draft_id=draft_id,
                    row_no=expected_row_no,
                    error_count=len(errors),
                )
            normalized_rows.append(normalized)
        if (
            stored_error_count != int(draft.error_count)
            or actual_error_count != 0
            or stored_error_count != 0
        ):
            raise _conflict(
                "OCR_DRAFT_STATE_INCONSISTENT",
                "OCR 草稿错误计数与状态不一致，不能确认",
                draft_id=draft_id,
            )

        warehouse_id = int(draft.warehouse_id)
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
                "source_document_no": draft.source_document_no,
                "created_by": confirmed_by,
            },
        ).fetchone()
        if inserted_order is None:
            raise RuntimeError("OCR 草稿确认插入出库单后未返回 order_id")
        order_id = str(inserted_order.order_id)
        line_ids: list[str] = []
        for line_no, (row, values) in enumerate(
            zip(rows, normalized_rows), start=1
        ):
            requested = Decimal(values["requested_quantity"]).quantize(
                _QUANTITY_QUANTUM
            )
            if (
                not requested.is_finite()
                or requested <= 0
                or requested > _MAX_QUANTITY
            ):
                raise _conflict(
                    "OCR_DRAFT_HAS_ERRORS",
                    "OCR 草稿仍有无效数量，请修正并保存后再确认",
                    draft_id=draft_id,
                    row_no=line_no,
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
                    "ship_no": values["ship_no"],
                    "pallet_no": values["pallet_no"],
                    "material_spec": values["material_spec"],
                    "requested_quantity": requested,
                },
            ).fetchone()
            if inserted_line is None:
                raise RuntimeError("OCR 草稿确认插入出库行后未返回 line_id")
            line_id = str(inserted_line.line_id)
            line_ids.append(line_id)
            db.execute(
                text(
                    """
                    UPDATE shipyard_prewarehouse_outbound_ocr_draft_rows
                       SET created_order_line_id = :line_id
                     WHERE row_id = :row_id
                    """
                ),
                {"line_id": line_id, "row_id": str(row.row_id)},
            )
        db.execute(
            text(
                """
                UPDATE shipyard_prewarehouse_outbound_ocr_drafts
                   SET status = 'CONFIRMED',
                       created_order_id = :order_id,
                       confirmed_by = :confirmed_by,
                       confirmed_at = clock_timestamp()
                 WHERE draft_id = :draft_id
                """
            ),
            {
                "order_id": order_id,
                "confirmed_by": confirmed_by,
                "draft_id": draft_id,
            },
        )
        order_audit_details = {
            "order_id": order_id,
            "warehouse_id": warehouse_id,
            "source_document_no": draft.source_document_no,
            "status": "PENDING",
            "created_by": confirmed_by,
            "line_count": len(line_ids),
            "line_ids_sha256": hashlib.sha256(
                "\n".join(line_ids).encode("ascii")
            ).hexdigest(),
            "source": "outbound_ocr_draft",
            "ocr_draft_id": draft_id,
        }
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
            action_type=ACTION_OUTBOUND_OCR_DRAFT_CONFIRMED,
            entity_type="shipyard_prewarehouse_outbound_ocr_draft",
            entity_id=0,
            user_id=confirmed_by,
            warehouse_id=warehouse_id,
            details={
                "draft_id": draft_id,
                "warehouse_id": warehouse_id,
                "order_id": order_id,
                "status": "CONFIRMED",
                "row_count": len(line_ids),
                "confirmed_by": confirmed_by,
            },
        )
        detail = _build_draft_detail(db, draft_id=draft_id)
        order = _build_order_detail(db, order_id=order_id)
        if detail is None or order is None:
            raise RuntimeError("OCR 草稿确认后无法读取草稿或出库单")
        db.commit()
        return {"draft": detail, "order": order}, True
    except Exception:
        db.rollback()
        raise

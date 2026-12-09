"""Arrival acceptance sheet ingestion: validate, OCR, parse, match and store."""

from __future__ import annotations

import hashlib
from datetime import date, datetime
from typing import Any

from psycopg2.extras import Json
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

from constants import ACTION_SHIPYARD_ACCEPTANCE_SHEET_REVISED
from services.audit_service import write_audit_log
from services.shipyard.acceptance_parser import parse_acceptance_lines
from services.shipyard.errors import (
    AcceptanceSheetNotFoundError,
    DuplicateAcceptanceSheetError,
    ManifestNotFoundError,
    OcrProviderError,
    OcrUnavailableError,
    WarehouseNotFoundError,
)
from services.shipyard.label_ocr import recognize_text_image

OCR_STATUS_OK = "OK"
OCR_STATUS_FAILED = "FAILED"

_DETAIL_COLUMNS = """
    sheet_id, warehouse_id, manifest_id, delivery_note_no, supplier,
    delivered_by, project_no, buyer, po_no, urgent, ocr_status,
    file_name, content_type, file_size, file_sha256, uploaded_by, created_at
"""

# Parsed single-value keys that also exist as real columns. A manual
# correction keeps the column and the JSONB in sync so the list endpoint
# (which reads the columns) never disagrees with the detail endpoint.
_COLUMN_BY_FIELD = {
    "delivery_note_no": "delivery_note_no",
    "supplier": "supplier",
    "delivered_by": "delivered_by",
    "project_no": "project_no",
    "buyer": "buyer",
    "po_no": "po_no",
    "urgent": "urgent",
}


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    return str(value)


def _empty_parsed() -> dict[str, Any]:
    return {"fields": {}, "items": [], "warnings": []}


def _sheet_payload(row, *, include_parsed: bool = False) -> dict[str, Any]:
    payload = {
        "sheet_id": str(row.sheet_id),
        "warehouse_id": int(row.warehouse_id),
        "manifest_id": str(row.manifest_id) if row.manifest_id else None,
        "delivery_note_no": row.delivery_note_no,
        "supplier": row.supplier,
        "delivered_by": row.delivered_by,
        "project_no": row.project_no,
        "buyer": row.buyer,
        "po_no": row.po_no,
        "urgent": bool(row.urgent),
        "ocr_status": row.ocr_status,
        "file_name": row.file_name,
        "content_type": row.content_type,
        "file_size": int(row.file_size),
        "file_sha256": row.file_sha256,
        "uploaded_by": row.uploaded_by,
        "created_at": _iso(row.created_at),
    }
    if include_parsed:
        payload["parsed"] = row.parsed or _empty_parsed()
    else:
        payload["item_count"] = int(getattr(row, "item_count", 0) or 0)
    return payload


def _check_warehouse(db, warehouse_id: int) -> None:
    row = db.execute(
        text(
            """
            SELECT warehouse_id
              FROM warehouses
             WHERE warehouse_id = :warehouse_id
               AND is_active = TRUE
            """
        ),
        {"warehouse_id": warehouse_id},
    ).fetchone()
    if row is None:
        raise WarehouseNotFoundError("仓库不存在或已停用")


def _manifest_payload(db, manifest_id: str) -> dict[str, Any] | None:
    row = db.execute(
        text(
            """
            SELECT manifest_id, manifest_no, status, expected_arrival_date,
                   source_file_name, created_at
              FROM shipyard_inbound_manifests
             WHERE manifest_id = :manifest_id
            """
        ),
        {"manifest_id": manifest_id},
    ).fetchone()
    if row is None:
        return None
    return {
        "manifest_id": str(row.manifest_id),
        "manifest_no": row.manifest_no,
        "status": row.status,
        "expected_arrival_date": _iso(row.expected_arrival_date),
        "source_file_name": row.source_file_name,
        "created_at": _iso(row.created_at),
    }


def _ensure_manifest(db, *, warehouse_id: int, manifest_id: str) -> None:
    row = db.execute(
        text(
            """
            SELECT manifest_id
              FROM shipyard_inbound_manifests
             WHERE manifest_id = :manifest_id
               AND warehouse_id = :warehouse_id
            """
        ),
        {"manifest_id": manifest_id, "warehouse_id": warehouse_id},
    ).fetchone()
    if row is None:
        raise ManifestNotFoundError("入库清单不存在")


def _match_manifest(
    db,
    *,
    warehouse_id: int,
    delivery_note_no: str | None,
) -> tuple[str | None, list[str]]:
    note = (delivery_note_no or "").strip()
    if not note:
        return None, ["未识别到送货单号，未关联入库清单"]
    rows = db.execute(
        text(
            """
            SELECT DISTINCT m.manifest_id, m.manifest_no
              FROM shipyard_inbound_manifests m
              JOIN shipyard_inbound_lines l
                ON l.manifest_id = m.manifest_id
             WHERE m.warehouse_id = :warehouse_id
               AND m.status <> 'VOID'
               AND btrim(l.delivery_note_no) = :delivery_note_no
             ORDER BY m.manifest_no
            """
        ),
        {"warehouse_id": warehouse_id, "delivery_note_no": note},
    ).fetchall()
    if len(rows) == 1:
        return str(rows[0].manifest_id), []
    if not rows:
        return None, [f"送货单号 {note} 未匹配到入库清单"]
    return None, [f"送货单号 {note} 匹配到 {len(rows)} 份入库清单，未自动关联"]


def create_acceptance_sheet(
    db,
    *,
    warehouse_id: int,
    file_name: str,
    content_type: str,
    content: bytes,
    uploaded_by: str,
    manifest_id: str | None = None,
) -> dict[str, Any]:
    _check_warehouse(db, warehouse_id)
    file_sha256 = hashlib.sha256(content).hexdigest()
    duplicate = db.execute(
        text(
            """
            SELECT sheet_id
              FROM shipyard_acceptance_sheets
             WHERE warehouse_id = :warehouse_id
               AND file_sha256 = :file_sha256
            """
        ),
        {"warehouse_id": warehouse_id, "file_sha256": file_sha256},
    ).fetchone()
    if duplicate is not None:
        raise DuplicateAcceptanceSheetError(
            "该验收单已上传",
            {"sheet_id": str(duplicate.sheet_id)},
        )
    if manifest_id is not None:
        _ensure_manifest(db, warehouse_id=warehouse_id, manifest_id=manifest_id)

    warnings: list[str] = []
    try:
        ocr = recognize_text_image(content)
    except (OcrUnavailableError, OcrProviderError) as exc:
        ocr_status = OCR_STATUS_FAILED
        parsed = _empty_parsed()
        warnings.append(f"OCR 识别失败，已保留原图：{exc.message}")
    else:
        ocr_status = OCR_STATUS_OK
        parsed = parse_acceptance_lines(ocr.raw_lines)
        warnings.extend(parsed["warnings"])

    fields = parsed.get("fields") or {}
    if manifest_id is None:
        manifest_id, match_warnings = _match_manifest(
            db,
            warehouse_id=warehouse_id,
            delivery_note_no=fields.get("delivery_note_no"),
        )
        warnings.extend(match_warnings)

    params = {
        "warehouse_id": warehouse_id,
        "manifest_id": manifest_id,
        "delivery_note_no": fields.get("delivery_note_no"),
        "supplier": fields.get("supplier"),
        "delivered_by": fields.get("delivered_by"),
        "project_no": fields.get("project_no"),
        "buyer": fields.get("buyer"),
        "po_no": fields.get("po_no"),
        "urgent": bool(fields.get("urgent")),
        "parsed": Json(parsed),
        "ocr_status": ocr_status,
        "file_name": file_name[:255],
        "content_type": content_type,
        "file_size": len(content),
        "file_sha256": file_sha256,
        "file_bytes": content,
        "uploaded_by": uploaded_by,
    }
    try:
        row = db.execute(
            text(
                f"""
                INSERT INTO shipyard_acceptance_sheets
                    (warehouse_id, manifest_id, delivery_note_no, supplier,
                     delivered_by, project_no, buyer, po_no, urgent, parsed,
                     ocr_status, file_name, content_type, file_size,
                     file_sha256, file_bytes, uploaded_by)
                VALUES
                    (:warehouse_id, :manifest_id, :delivery_note_no, :supplier,
                     :delivered_by, :project_no, :buyer, :po_no, :urgent,
                     :parsed, :ocr_status, :file_name, :content_type,
                     :file_size, :file_sha256, :file_bytes, :uploaded_by)
                RETURNING {_DETAIL_COLUMNS}, parsed
                """
            ),
            params,
        ).fetchone()
    except IntegrityError as exc:
        db.rollback()
        raise DuplicateAcceptanceSheetError("该验收单已上传") from exc

    db.commit()
    return {
        "sheet": _sheet_payload(row, include_parsed=True),
        "matched_manifest": (
            _manifest_payload(db, manifest_id) if manifest_id is not None else None
        ),
        "warnings": warnings,
    }


def list_acceptance_sheets(
    db,
    *,
    warehouse_id: int,
    limit: int = 50,
    offset: int = 0,
) -> dict[str, Any]:
    _check_warehouse(db, warehouse_id)
    limit = min(max(int(limit), 1), 200)
    offset = max(int(offset), 0)
    rows = db.execute(
        text(
            """
            SELECT sheet_id, warehouse_id, manifest_id, delivery_note_no,
                   supplier, delivered_by, project_no, buyer, po_no, urgent,
                   ocr_status, file_name, content_type, file_size, file_sha256,
                   uploaded_by, created_at,
                   COALESCE(jsonb_array_length(parsed -> 'items'), 0) AS item_count
              FROM shipyard_acceptance_sheets
             WHERE warehouse_id = :warehouse_id
             ORDER BY created_at DESC, sheet_id DESC
             LIMIT :limit OFFSET :offset
            """
        ),
        {"warehouse_id": warehouse_id, "limit": limit, "offset": offset},
    ).fetchall()
    total = db.execute(
        text(
            """
            SELECT COUNT(*) AS total
              FROM shipyard_acceptance_sheets
             WHERE warehouse_id = :warehouse_id
            """
        ),
        {"warehouse_id": warehouse_id},
    ).fetchone()
    return {
        "sheets": [_sheet_payload(row) for row in rows],
        "total": int(total.total) if total is not None else 0,
        "limit": limit,
        "offset": offset,
    }


def get_acceptance_sheet(db, *, sheet_id: str) -> dict[str, Any]:
    row = db.execute(
        text(
            f"""
            SELECT {_DETAIL_COLUMNS}, parsed
              FROM shipyard_acceptance_sheets
             WHERE sheet_id = :sheet_id
            """
        ),
        {"sheet_id": sheet_id},
    ).fetchone()
    if row is None:
        raise AcceptanceSheetNotFoundError("验收单不存在")
    return {"sheet": _sheet_payload(row, include_parsed=True)}


def update_acceptance_sheet(
    db,
    *,
    sheet_id: str,
    warehouse_id: int,
    fields: dict[str, Any] | None = None,
    items: list[dict[str, Any]] | None = None,
    note: str | None = None,
    revised_by: str,
) -> dict[str, Any]:
    """Apply an operator's manual correction to the parsed payload.

    ``fields`` merges key by key (the other keys keep their stored value);
    ``items`` replaces the whole item table when provided. The archived
    photo, its SHA, the OCR status and the manifest link are frozen -- an
    operator correcting a value must never rewrite the evidence.
    """
    row = db.execute(
        text(
            f"""
            SELECT {_DETAIL_COLUMNS}, parsed
              FROM shipyard_acceptance_sheets
             WHERE sheet_id = :sheet_id
               AND warehouse_id = :warehouse_id
             FOR UPDATE
            """
        ),
        {"sheet_id": sheet_id, "warehouse_id": warehouse_id},
    ).fetchone()
    if row is None:
        raise AcceptanceSheetNotFoundError("验收单不存在")

    before = row.parsed or _empty_parsed()
    merged_fields = dict(before.get("fields") or {})
    if fields is not None:
        merged_fields.update(fields)
    merged_items = (
        list(items) if items is not None else list(before.get("items") or [])
    )
    after = {
        "fields": merged_fields,
        "items": merged_items,
        # Keep the OCR warnings: they are the only record of why a value was
        # missing, and a correction should not erase that history.
        "warnings": list(before.get("warnings") or []),
    }

    params: dict[str, Any] = {
        "sheet_id": sheet_id,
        "warehouse_id": warehouse_id,
        "parsed": Json(after),
    }
    setters = ["parsed = :parsed"]
    for field, column in _COLUMN_BY_FIELD.items():
        setters.append(f"{column} = :{column}")
        value = merged_fields.get(field)
        params[column] = bool(value) if field == "urgent" else value

    updated = db.execute(
        text(
            f"""
            UPDATE shipyard_acceptance_sheets
               SET {", ".join(setters)}
             WHERE sheet_id = :sheet_id
               AND warehouse_id = :warehouse_id
             RETURNING {_DETAIL_COLUMNS}, parsed
            """
        ),
        params,
    ).fetchone()

    write_audit_log(
        db,
        action_type=ACTION_SHIPYARD_ACCEPTANCE_SHEET_REVISED,
        entity_type="shipyard_acceptance_sheet",
        entity_id=0,
        user_id=revised_by,
        warehouse_id=warehouse_id,
        details={
            "sheet_id": sheet_id,
            "before": before,
            "after": after,
            "note": note,
        },
    )
    db.commit()
    return {"sheet": _sheet_payload(updated, include_parsed=True)}


def get_acceptance_sheet_file(db, *, sheet_id: str) -> dict[str, Any]:
    row = db.execute(
        text(
            f"""
            SELECT {_DETAIL_COLUMNS}, file_bytes
              FROM shipyard_acceptance_sheets
             WHERE sheet_id = :sheet_id
            """
        ),
        {"sheet_id": sheet_id},
    ).fetchone()
    if row is None:
        raise AcceptanceSheetNotFoundError("验收单不存在")
    return {
        "warehouse_id": int(row.warehouse_id),
        "file_name": row.file_name,
        "content_type": row.content_type,
        "file_bytes": row.file_bytes,
    }

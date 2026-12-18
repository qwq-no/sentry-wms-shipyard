"""Inbound stage 1: receipt batches and unassigned scan pallets (B101).

This module records what arrived and was scanned in the warehouse. It never
creates cargo tickets, formal pallets, stock ledger rows or receipt exceptions:
those belong to stage 2. Scan photos and OCR evidence are stored without a
cargo ticket and anchored to their receipt batch instead.
"""

from __future__ import annotations

import hashlib
from datetime import date, datetime
from typing import Any

from sqlalchemy import text

from constants import (
    ACTION_SHIPYARD_INBOUND_SCAN_CREATED,
    ACTION_SHIPYARD_INBOUND_SCAN_UPDATED,
    ACTION_SHIPYARD_INBOUND_SCAN_VOIDED,
    ACTION_SHIPYARD_RECEIPT_BATCH_CREATED,
    SHIPYARD_INBOUND_SCAN_QUALIFIED,
    SHIPYARD_INBOUND_SCAN_SCANNED,
    SHIPYARD_INBOUND_SCAN_UNQUALIFIED,
    SHIPYARD_INBOUND_SCAN_VOID,
    SHIPYARD_LABEL_RECOGNITION_FAILED,
    SHIPYARD_LABEL_RECOGNITION_MATCHED,
    SHIPYARD_LABEL_RECOGNITION_NEEDS_REVIEW,
    SHIPYARD_PHOTO_PALLET,
    SHIPYARD_RECEIPT_BATCH_FINALIZED,
    SHIPYARD_RECEIPT_BATCH_OPEN,
    SHIPYARD_RECEIPT_BATCH_SOURCE_MANIFEST,
    SHIPYARD_RECEIPT_BATCH_SOURCE_NO_TICKET,
    SHIPYARD_RECEIPT_BATCH_VOID,
)
from services.audit_service import write_audit_log
from services.shipyard.errors import (
    InboundBatchFinalizedError,
    InboundScanNotFoundError,
    InboundScanStateError,
    ManifestNotFoundError,
    ManifestStateError,
    OcrProviderError,
    OcrUnavailableError,
    ReceiptBatchNotFoundError,
    ShipyardValidationError,
    TicketNotFoundError,
    WarehouseNotFoundError,
)
from services.shipyard.label_ocr import recognize_label_image
from services.shipyard.label_recognition_service import save_label_recognition
from services.shipyard.photo_watermark import watermark_photo
from services.shipyard.tag_suffixes import TagSuffixError, normalize_tag_suffix
from utils.uploads import MAX_UPLOAD_BYTES

_ALLOWED_PHOTO_CONTENT_TYPES = {
    "image/jpeg",
    "image/png",
    "image/webp",
}
_QUALITY_STATUSES = {
    SHIPYARD_INBOUND_SCAN_QUALIFIED,
    SHIPYARD_INBOUND_SCAN_UNQUALIFIED,
}
_EDITABLE_SCAN_FIELDS = {
    "actual_quantity",
    "quality_status",
    "quality_reason",
    "quality_source",
    "tag_suffix",
    "physical_bin_id",
    "note",
}

_SCAN_SELECT = """
    SELECT s.scan_id, s.batch_id, s.warehouse_id, s.ticket_id,
           s.tag_suffix, s.actual_quantity, s.quality_status,
           s.quality_reason, s.quality_source, s.photo_id,
           s.recognition_id, s.scanned_by, s.scanned_at,
           s.physical_bin_id, s.status, s.note, s.allocation_type,
           r.status AS recognition_status,
           r.error_code AS recognition_error_code,
           r.error_message AS recognition_error_message,
           r.fields AS recognition_fields,
           ph.file_name AS photo_file_name,
           ph.content_type AS photo_content_type,
           ph.file_size AS photo_file_size,
           b.bin_code AS physical_bin_code,
           z.zone_code AS physical_zone_code,
           z.zone_name AS physical_zone_name
      FROM shipyard_inbound_scan_pallets s
      JOIN shipyard_label_recognitions r
        ON r.recognition_id = s.recognition_id
      LEFT JOIN shipyard_photos ph
        ON ph.photo_id = s.photo_id
      LEFT JOIN bins b
        ON b.bin_id = s.physical_bin_id
      LEFT JOIN zones z
        ON z.zone_id = b.zone_id
"""


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    return str(value)


def _location_path(zone_code: Any, bin_code: Any) -> str | None:
    parts = [str(value).strip() for value in (zone_code, bin_code) if value]
    if not parts:
        return None
    return " / ".join(dict.fromkeys(parts))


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


def _normalize_quality_status(value: str | None) -> str:
    status = (value or "").strip().upper()
    if status not in _QUALITY_STATUSES:
        raise ShipyardValidationError(
            "quality_status 必须是 QUALIFIED 或 UNQUALIFIED",
            {"quality_status": value},
        )
    return status


def _normalize_quality_source(value: str | None) -> str:
    source = (value or "").strip() or "MANUAL"
    if len(source) > 32:
        raise ShipyardValidationError(
            "quality_source 不能超过 32 个字符",
            {"quality_source": value},
        )
    return source


def _normalize_actual_quantity(value: Any) -> int:
    try:
        quantity = int(value)
    except (TypeError, ValueError):
        raise ShipyardValidationError(
            "actual_quantity 必须是正整数",
            {"actual_quantity": value},
        ) from None
    if quantity <= 0:
        raise ShipyardValidationError(
            "actual_quantity 必须是正整数",
            {"actual_quantity": value},
        )
    return quantity


def _normalize_suffix(value: str | None) -> str | None:
    try:
        return normalize_tag_suffix(value)
    except TagSuffixError as exc:
        raise ShipyardValidationError(
            str(exc),
            {"tag_suffix": value},
        ) from None


def _require_active_bin(db, *, warehouse_id: int, bin_id: int | None) -> None:
    if bin_id is None:
        return
    row = db.execute(
        text(
            """
            SELECT b.bin_id
              FROM bins b
              JOIN zones z ON z.zone_id = b.zone_id
             WHERE b.bin_id = :bin_id
               AND b.warehouse_id = :warehouse_id
               AND COALESCE(b.is_active, TRUE) = TRUE
               AND COALESCE(z.is_active, TRUE) = TRUE
            """
        ),
        {"bin_id": bin_id, "warehouse_id": warehouse_id},
    ).fetchone()
    if row is None:
        raise ShipyardValidationError(
            "physical_bin_id 必须是当前仓库启用的库位",
            {"physical_bin_id": bin_id, "warehouse_id": warehouse_id},
        )


def _batch_payload(
    row,
    *,
    scan_pallets: list[dict[str, Any]] | None = None,
    finalization_result: Any = None,
) -> dict[str, Any]:
    payload = {
        "batch_id": str(row.batch_id),
        "warehouse_id": row.warehouse_id,
        "manifest_id": str(row.manifest_id) if row.manifest_id else None,
        "manifest_no": row.manifest_no,
        "source": row.source,
        "status": row.status,
        "delivery_note_no": row.delivery_note_no,
        "arrival_date": _iso(row.arrival_date),
        "created_by": row.created_by,
        "created_at": _iso(row.created_at),
        "scan_pallet_count": int(row.scan_pallet_count),
        "finalized": row.status == SHIPYARD_RECEIPT_BATCH_FINALIZED,
        "finalized_at": _iso(row.finalized_at),
        "finalized_by": row.finalized_by,
    }
    if scan_pallets is not None:
        payload["scan_pallets"] = scan_pallets
    if finalization_result is not None:
        payload["finalization_result"] = finalization_result
    return payload


def _scan_payload(row) -> dict[str, Any]:
    recognized = row.tag_suffix is not None
    error = None
    if row.recognition_error_code or row.recognition_error_message:
        error = {
            "code": row.recognition_error_code,
            "message": row.recognition_error_message,
        }
    return {
        "scan_id": str(row.scan_id),
        "batch_id": str(row.batch_id),
        "warehouse_id": row.warehouse_id,
        "ticket_id": str(row.ticket_id) if row.ticket_id else None,
        "tag_suffix": row.tag_suffix,
        "recognized": recognized,
        "actual_quantity": int(row.actual_quantity),
        "quality_status": row.quality_status,
        "quality_reason": row.quality_reason,
        "quality_source": row.quality_source,
        "photo_id": str(row.photo_id),
        "recognition_id": str(row.recognition_id),
        "recognition_status": row.recognition_status,
        "recognition_fields": dict(row.recognition_fields or {}),
        "recognition_error": error,
        "physical_bin_id": row.physical_bin_id,
        "physical_bin_code": row.physical_bin_code,
        "physical_location_path": _location_path(
            row.physical_zone_code, row.physical_bin_code
        ),
        "photo_url": f"/api/shipyard/photos/{row.photo_id}",
        "photo": {
            "photo_id": str(row.photo_id),
            "file_name": row.photo_file_name,
            "content_type": row.photo_content_type,
            "file_size": (
                int(row.photo_file_size)
                if row.photo_file_size is not None
                else None
            ),
            "url": f"/api/shipyard/photos/{row.photo_id}",
        },
        "allocation_type": row.allocation_type,
        "assignment_status": (
            "ASSIGNED" if row.allocation_type is not None else "UNASSIGNED"
        ),
        "status": row.status,
        "note": row.note,
        "scanned_by": row.scanned_by,
        "scanned_at": _iso(row.scanned_at),
    }


def _batch_select(where_clause: str, *, for_update: bool = False) -> str:
    lock = " FOR UPDATE OF b" if for_update else ""
    return f"""
        SELECT b.batch_id, b.warehouse_id, b.manifest_id, b.source, b.status,
               b.delivery_note_no, b.arrival_date, b.created_by, b.created_at,
               b.finalized_at, b.finalized_by, b.finalization_result,
               m.manifest_no,
               (
                   SELECT COUNT(*)
                     FROM shipyard_inbound_scan_pallets s
                    WHERE s.batch_id = b.batch_id
               ) AS scan_pallet_count
          FROM shipyard_receipt_batches b
          LEFT JOIN shipyard_inbound_manifests m
            ON m.manifest_id = b.manifest_id
         WHERE {where_clause}
         {lock}
    """  # nosec B608 - only fixed fragments are interpolated


def _load_batch_row(db, *, batch_id: str, for_update: bool = False):
    row = db.execute(
        text(_batch_select("b.batch_id = :batch_id", for_update=for_update)),
        {"batch_id": batch_id},
    ).fetchone()
    if row is None:
        raise ReceiptBatchNotFoundError("收货批次不存在")
    return row


def _scan_rows(db, *, batch_id: str) -> list[dict[str, Any]]:
    rows = db.execute(
        text(
            _SCAN_SELECT
            + """
              WHERE s.batch_id = :batch_id
              ORDER BY s.scanned_at, s.scan_id
            """
        ),
        {"batch_id": batch_id},
    ).fetchall()
    return [_scan_payload(row) for row in rows]


def _scan_row(db, *, scan_id: str):
    row = db.execute(
        text(
            _SCAN_SELECT
            + """
              WHERE s.scan_id = :scan_id
            """
        ),
        {"scan_id": scan_id},
    ).fetchone()
    return row


def load_scan_payload(db, *, scan_id: str) -> dict[str, Any] | None:
    """Return the shared scan payload (used by stage 1 and stage 2 APIs)."""

    row = _scan_row(db, scan_id=scan_id)
    return _scan_payload(row) if row is not None else None


def create_receipt_batch(
    db,
    *,
    warehouse_id: int,
    manifest_id: str | None,
    source: str | None,
    delivery_note_no: str | None,
    arrival_date: date | None,
    created_by: str,
) -> dict[str, Any]:
    _check_warehouse(db, warehouse_id)
    if manifest_id is not None:
        if source not in (None, SHIPYARD_RECEIPT_BATCH_SOURCE_MANIFEST):
            raise ShipyardValidationError(
                "manifest_id 批次不能标记为 NO_TICKET",
                {"source": source},
            )
        manifest = db.execute(
            text(
                """
                SELECT manifest_id, warehouse_id, status
                  FROM shipyard_inbound_manifests
                 WHERE manifest_id = :manifest_id
                """
            ),
            {"manifest_id": manifest_id},
        ).fetchone()
        if manifest is None:
            raise ManifestNotFoundError("入库清单不存在")
        if manifest.warehouse_id != warehouse_id:
            raise ShipyardValidationError(
                "入库清单不属于当前仓库",
                {"manifest_id": manifest_id, "warehouse_id": warehouse_id},
            )
        if manifest.status == "VOID":
            raise ManifestStateError(
                "已作废的入库清单不能创建收货批次",
                {"manifest_id": manifest_id},
            )
        resolved_source = SHIPYARD_RECEIPT_BATCH_SOURCE_MANIFEST
    else:
        if (source or "").strip().upper() != SHIPYARD_RECEIPT_BATCH_SOURCE_NO_TICKET:
            raise ShipyardValidationError(
                "无清单批次必须使用 source=NO_TICKET",
                {"source": source},
            )
        resolved_source = SHIPYARD_RECEIPT_BATCH_SOURCE_NO_TICKET

    cleaned_note = (delivery_note_no or "").strip() or None
    row = db.execute(
        text(
            """
            INSERT INTO shipyard_receipt_batches
                (warehouse_id, manifest_id, source, status,
                 delivery_note_no, arrival_date, created_by)
            VALUES
                (:warehouse_id, :manifest_id, :source, :status,
                 :delivery_note_no, :arrival_date, :created_by)
            RETURNING batch_id, warehouse_id, manifest_id, source, status,
                      delivery_note_no, arrival_date, created_by, created_at
            """
        ),
        {
            "warehouse_id": warehouse_id,
            "manifest_id": manifest_id,
            "source": resolved_source,
            "status": SHIPYARD_RECEIPT_BATCH_OPEN,
            "delivery_note_no": cleaned_note,
            "arrival_date": arrival_date,
            "created_by": created_by,
        },
    ).fetchone()
    write_audit_log(
        db,
        action_type=ACTION_SHIPYARD_RECEIPT_BATCH_CREATED,
        entity_type="shipyard_receipt_batch",
        entity_id=0,
        user_id=created_by,
        warehouse_id=warehouse_id,
        details={
            "batch_id": str(row.batch_id),
            "source": resolved_source,
            "manifest_id": str(manifest_id) if manifest_id else None,
            "delivery_note_no": cleaned_note,
            "arrival_date": _iso(arrival_date),
        },
    )
    db.commit()
    loaded = _load_batch_row(db, batch_id=str(row.batch_id))
    return {"batch": _batch_payload(loaded)}


def list_receipt_batches(
    db,
    *,
    warehouse_id: int,
    status: str | None = None,
) -> dict[str, Any]:
    _check_warehouse(db, warehouse_id)
    normalized_status = None
    if status is not None and status.strip():
        normalized_status = status.strip().upper()
        if normalized_status not in (
            SHIPYARD_RECEIPT_BATCH_OPEN,
            SHIPYARD_RECEIPT_BATCH_VOID,
        ):
            raise ShipyardValidationError(
                "status 必须是 OPEN 或 VOID",
                {"status": status},
            )
    status_filter = ""
    params: dict[str, Any] = {"warehouse_id": warehouse_id}
    if normalized_status is not None:
        status_filter = " AND b.status = :status"
        params["status"] = normalized_status
    rows = db.execute(
        text(
            _batch_select("b.warehouse_id = :warehouse_id" + status_filter)
            + " ORDER BY b.created_at DESC, b.batch_id DESC"
        ),
        params,
    ).fetchall()
    return {"batches": [_batch_payload(row) for row in rows]}


def get_receipt_batch(db, *, batch_id: str) -> dict[str, Any]:
    row = _load_batch_row(db, batch_id=batch_id)
    scans = _scan_rows(db, batch_id=batch_id)
    return {
        "batch": _batch_payload(
            row,
            scan_pallets=scans,
            finalization_result=row.finalization_result,
        ),
        "scan_pallets": scans,
    }


def _validate_ticket(
    db,
    *,
    batch,
    ticket_id: str | None,
) -> None:
    if ticket_id is None:
        return
    if batch.manifest_id is None:
        raise ShipyardValidationError(
            "无票批次不能关联票货",
            {"ticket_id": ticket_id},
        )
    row = db.execute(
        text(
            """
            SELECT t.ticket_id, l.manifest_id, m.warehouse_id
              FROM shipyard_cargo_tickets t
              JOIN shipyard_inbound_lines l
                ON l.line_id = t.inbound_line_id
              JOIN shipyard_inbound_manifests m
                ON m.manifest_id = l.manifest_id
             WHERE t.ticket_id = :ticket_id
            """
        ),
        {"ticket_id": ticket_id},
    ).fetchone()
    if row is None:
        raise TicketNotFoundError("票货不存在")
    if row.warehouse_id != batch.warehouse_id:
        raise ShipyardValidationError(
            "票货不属于当前仓库",
            {"ticket_id": ticket_id},
        )
    if row.manifest_id != batch.manifest_id:
        raise ShipyardValidationError(
            "票货不属于当前批次的入库清单",
            {"ticket_id": ticket_id, "manifest_id": str(batch.manifest_id)},
        )


def _insert_scan_photo(
    db,
    *,
    batch_id: str,
    warehouse_id: int,
    content: bytes,
    content_type: str,
    file_name: str,
    actor: str,
    tag_suffix: str | None,
):
    if not content:
        raise ShipyardValidationError("照片内容为空")
    if len(content) > MAX_UPLOAD_BYTES:
        raise ShipyardValidationError("照片超过 10 MiB 大小限制")
    if content_type not in _ALLOWED_PHOTO_CONTENT_TYPES:
        raise ShipyardValidationError(
            "照片格式必须是 JPEG、PNG 或 WebP",
            {"content_type": content_type},
        )
    content = watermark_photo(
        db,
        content=content,
        content_type=content_type,
        warehouse_id=warehouse_id,
        actor=actor,
    )
    row = db.execute(
        text(
            """
            INSERT INTO shipyard_photos
                (ticket_id, receipt_batch_id, warehouse_id, tag_suffix,
                 photo_kind, file_name, content_type, file_size,
                 file_sha256, file_bytes, uploaded_by)
            VALUES
                (NULL, :receipt_batch_id, :warehouse_id, :tag_suffix,
                 :photo_kind, :file_name, :content_type, :file_size,
                 :file_sha256, :file_bytes, :uploaded_by)
            RETURNING photo_id, ticket_id, receipt_batch_id, warehouse_id,
                      tag_suffix, photo_kind, file_name, content_type,
                      file_size, file_sha256, uploaded_by, created_at
            """
        ),
        {
            "receipt_batch_id": batch_id,
            "warehouse_id": warehouse_id,
            "tag_suffix": tag_suffix,
            "photo_kind": SHIPYARD_PHOTO_PALLET,
            "file_name": file_name,
            "content_type": content_type,
            "file_size": len(content),
            "file_sha256": hashlib.sha256(content).hexdigest(),
            "file_bytes": content,
            "uploaded_by": actor,
        },
    ).fetchone()
    return row


def register_scan_pallet(
    db,
    *,
    batch_id: str,
    warehouse_id: int,
    actual_quantity: Any,
    quality_status: str | None,
    quality_reason: str | None,
    quality_source: str | None,
    tag_suffix: str | None,
    physical_bin_id: int | None,
    ticket_id: str | None,
    note: str | None,
    file_name: str,
    content_type: str,
    content: bytes,
    actor: str,
) -> dict[str, Any]:
    batch = _load_batch_row(db, batch_id=batch_id, for_update=True)
    if batch.warehouse_id != warehouse_id:
        raise ShipyardValidationError(
            "批次不属于当前仓库",
            {"batch_id": batch_id, "warehouse_id": warehouse_id},
        )
    if batch.status != SHIPYARD_RECEIPT_BATCH_OPEN:
        raise InboundScanStateError(
            "收货批次已冻结或作废，不能新增扫描",
            {"batch_id": batch_id, "status": batch.status},
        )

    quantity = _normalize_actual_quantity(actual_quantity)
    normalized_quality = _normalize_quality_status(quality_status)
    normalized_source = _normalize_quality_source(quality_source)
    cleaned_reason = (quality_reason or "").strip() or None
    if len(cleaned_reason or "") > 500:
        raise ShipyardValidationError("quality_reason 不能超过 500 个字符")
    manual_suffix = _normalize_suffix(tag_suffix)
    cleaned_note = (note or "").strip() or None
    if len(cleaned_note or "") > 500:
        raise ShipyardValidationError("note 不能超过 500 个字符")
    _require_active_bin(db, warehouse_id=batch.warehouse_id, bin_id=physical_bin_id)
    _validate_ticket(db, batch=batch, ticket_id=ticket_id)

    photo = _insert_scan_photo(
        db,
        batch_id=batch_id,
        warehouse_id=batch.warehouse_id,
        content=content,
        content_type=content_type,
        file_name=file_name,
        actor=actor,
        tag_suffix=manual_suffix,
    )

    recognition_result: dict[str, Any]
    final_suffix = manual_suffix
    recognition_status: str
    try:
        ocr = recognize_label_image(content)
    except (OcrUnavailableError, OcrProviderError) as exc:
        # OCR failures must not lose the scan record; the caller can fill the
        # suffix manually and the scan still exists with recognized=false.
        code = getattr(exc, "code", "OCR_FAILED")
        message = getattr(exc, "message", None) or str(exc) or "吊牌识别失败"
        recognition_result = save_label_recognition(
            db,
            photo_id=str(photo.photo_id),
            ticket_id=None,
            task_id=None,
            warehouse_id=batch.warehouse_id,
            result=None,
            status=SHIPYARD_LABEL_RECOGNITION_FAILED,
            actor=actor,
            error_code=str(code)[:64],
            error_message=str(message)[:500],
            commit=False,
        )
        recognition_status = SHIPYARD_LABEL_RECOGNITION_FAILED
    else:
        fields = dict(ocr.fields)
        ocr_suffix = None
        try:
            ocr_suffix = normalize_tag_suffix(str(fields.get("tag_suffix") or ""))
        except TagSuffixError:
            ocr_suffix = None
        if final_suffix is None:
            final_suffix = ocr_suffix
        if final_suffix is not None and final_suffix != photo.tag_suffix:
            db.execute(
                text(
                    """
                    UPDATE shipyard_photos
                       SET tag_suffix = :tag_suffix
                     WHERE photo_id = :photo_id
                    """
                ),
                {"tag_suffix": final_suffix, "photo_id": str(photo.photo_id)},
            )
        recognition_status = (
            SHIPYARD_LABEL_RECOGNITION_MATCHED
            if final_suffix
            else SHIPYARD_LABEL_RECOGNITION_NEEDS_REVIEW
        )
        recognition_result = save_label_recognition(
            db,
            photo_id=str(photo.photo_id),
            ticket_id=None,
            task_id=None,
            warehouse_id=batch.warehouse_id,
            result=ocr,
            status=recognition_status,
            actor=actor,
            commit=False,
        )

    scan = db.execute(
        text(
            """
            INSERT INTO shipyard_inbound_scan_pallets
                (batch_id, warehouse_id, ticket_id, tag_suffix,
                 actual_quantity, quality_status, quality_reason,
                 quality_source, photo_id, recognition_id, scanned_by,
                 physical_bin_id, status, note)
            VALUES
                (:batch_id, :warehouse_id, :ticket_id, :tag_suffix,
                 :actual_quantity, :quality_status, :quality_reason,
                 :quality_source, :photo_id, :recognition_id, :scanned_by,
                 :physical_bin_id, :status, :note)
            RETURNING scan_id
            """
        ),
        {
            "batch_id": batch_id,
            "warehouse_id": batch.warehouse_id,
            "ticket_id": ticket_id,
            "tag_suffix": final_suffix,
            "actual_quantity": quantity,
            "quality_status": normalized_quality,
            "quality_reason": cleaned_reason,
            "quality_source": normalized_source,
            "photo_id": recognition_result["photo_id"],
            "recognition_id": recognition_result["recognition_id"],
            "scanned_by": actor,
            "physical_bin_id": physical_bin_id,
            "status": SHIPYARD_INBOUND_SCAN_SCANNED,
            "note": cleaned_note,
        },
    ).fetchone()
    write_audit_log(
        db,
        action_type=ACTION_SHIPYARD_INBOUND_SCAN_CREATED,
        entity_type="shipyard_inbound_scan_pallet",
        entity_id=0,
        user_id=actor,
        warehouse_id=batch.warehouse_id,
        details={
            "scan_id": str(scan.scan_id),
            "batch_id": batch_id,
            "ticket_id": ticket_id,
            "actual_quantity": quantity,
            "quality_status": normalized_quality,
            "quality_source": normalized_source,
            "tag_suffix": final_suffix,
            "recognized": final_suffix is not None,
            "recognition_status": recognition_status,
            "physical_bin_id": physical_bin_id,
            "photo_id": recognition_result["photo_id"],
            "recognition_id": recognition_result["recognition_id"],
        },
    )
    db.commit()
    row = _scan_row(db, scan_id=str(scan.scan_id))
    return {"scan_pallet": _scan_payload(row)}


def update_scan_pallet(
    db,
    *,
    batch_id: str,
    scan_id: str,
    changes: dict[str, Any],
    actor: str,
) -> dict[str, Any]:
    batch = _load_batch_row(db, batch_id=batch_id, for_update=True)
    if batch.status != SHIPYARD_RECEIPT_BATCH_OPEN:
        raise InboundScanStateError(
            "收货批次已冻结或作废，不能修改扫描",
            {"batch_id": batch_id, "status": batch.status},
        )
    row = db.execute(
        text(
            """
            SELECT scan_id, batch_id, warehouse_id, ticket_id, tag_suffix,
                   actual_quantity, quality_status, quality_reason,
                   quality_source, photo_id, recognition_id, scanned_by,
                   scanned_at, physical_bin_id, status, note
              FROM shipyard_inbound_scan_pallets
             WHERE scan_id = :scan_id
               AND batch_id = :batch_id
             FOR UPDATE
            """
        ),
        {"scan_id": scan_id, "batch_id": batch_id},
    ).fetchone()
    if row is None:
        raise InboundScanNotFoundError("扫描记录不存在")
    if row.status != SHIPYARD_INBOUND_SCAN_SCANNED:
        raise InboundScanStateError(
            "扫描记录已作废，不能修改",
            {"scan_id": scan_id, "status": row.status},
        )

    provided = {key for key in changes if key in _EDITABLE_SCAN_FIELDS}
    if not provided:
        raise ShipyardValidationError("至少提供一个要修改的字段")

    old_values = {
        "actual_quantity": int(row.actual_quantity),
        "quality_status": row.quality_status,
        "quality_reason": row.quality_reason,
        "quality_source": row.quality_source,
        "tag_suffix": row.tag_suffix,
        "physical_bin_id": row.physical_bin_id,
        "note": row.note,
    }
    new_values = dict(old_values)

    if "actual_quantity" in provided:
        new_values["actual_quantity"] = _normalize_actual_quantity(
            changes["actual_quantity"]
        )
    if "quality_status" in provided:
        new_values["quality_status"] = _normalize_quality_status(
            changes["quality_status"]
        )
    if "quality_reason" in provided:
        reason = changes["quality_reason"]
        reason = (reason or "").strip() or None
        if len(reason or "") > 500:
            raise ShipyardValidationError("quality_reason 不能超过 500 个字符")
        new_values["quality_reason"] = reason
    if "quality_source" in provided:
        source = changes["quality_source"]
        if source is None or not str(source).strip():
            raise ShipyardValidationError(
                "quality_source 不能为空",
                {"quality_source": source},
            )
        new_values["quality_source"] = _normalize_quality_source(source)
    if "tag_suffix" in provided:
        new_values["tag_suffix"] = _normalize_suffix(changes["tag_suffix"])
    if "physical_bin_id" in provided:
        _require_active_bin(
            db,
            warehouse_id=batch.warehouse_id,
            bin_id=changes["physical_bin_id"],
        )
        new_values["physical_bin_id"] = changes["physical_bin_id"]
    if "note" in provided:
        note = changes["note"]
        note = (note or "").strip() or None
        if len(note or "") > 500:
            raise ShipyardValidationError("note 不能超过 500 个字符")
        new_values["note"] = note

    db.execute(
        text(
            """
            UPDATE shipyard_inbound_scan_pallets
               SET actual_quantity = :actual_quantity,
                   quality_status = :quality_status,
                   quality_reason = :quality_reason,
                   quality_source = :quality_source,
                   tag_suffix = :tag_suffix,
                   physical_bin_id = :physical_bin_id,
                   note = :note
             WHERE scan_id = :scan_id
               AND batch_id = :batch_id
            """
        ),
        {**new_values, "scan_id": scan_id, "batch_id": batch_id},
    )
    if "tag_suffix" in provided:
        db.execute(
            text(
                """
                UPDATE shipyard_photos
                   SET tag_suffix = :tag_suffix
                 WHERE photo_id = :photo_id
                """
            ),
            {"tag_suffix": new_values["tag_suffix"], "photo_id": row.photo_id},
        )
    write_audit_log(
        db,
        action_type=ACTION_SHIPYARD_INBOUND_SCAN_UPDATED,
        entity_type="shipyard_inbound_scan_pallet",
        entity_id=0,
        user_id=actor,
        warehouse_id=batch.warehouse_id,
        details={
            "scan_id": scan_id,
            "batch_id": batch_id,
            "old": old_values,
            "new": new_values,
        },
    )
    db.commit()
    updated = _scan_row(db, scan_id=scan_id)
    return {"scan_pallet": _scan_payload(updated)}


def void_scan_pallet(
    db,
    *,
    batch_id: str,
    scan_id: str,
    reason: str | None = None,
    actor: str,
) -> dict[str, Any]:
    """Void an unposted stage 1 scan without touching photos or stock (B108)."""

    batch = _load_batch_row(db, batch_id=batch_id, for_update=True)
    if batch.status == SHIPYARD_RECEIPT_BATCH_FINALIZED:
        raise InboundBatchFinalizedError(
            "收货批次已最终入账，不能作废扫描",
            {"batch_id": batch_id, "status": batch.status},
        )
    if batch.status != SHIPYARD_RECEIPT_BATCH_OPEN:
        raise InboundScanStateError(
            "收货批次已作废，不能作废扫描",
            {"batch_id": batch_id, "status": batch.status},
        )
    row = db.execute(
        text(
            """
            SELECT scan_id, batch_id, warehouse_id, ticket_id, tag_suffix,
                   actual_quantity, quality_status, quality_reason,
                   quality_source, photo_id, recognition_id, scanned_by,
                   scanned_at, physical_bin_id, status, note
              FROM shipyard_inbound_scan_pallets
             WHERE scan_id = :scan_id
               AND batch_id = :batch_id
             FOR UPDATE
            """
        ),
        {"scan_id": scan_id, "batch_id": batch_id},
    ).fetchone()
    if row is None:
        raise InboundScanNotFoundError("扫描记录不存在")

    linked_pallet = db.execute(
        text(
            """
            SELECT pallet_id
              FROM shipyard_pallet_units
             WHERE scan_pallet_id = :scan_id
             LIMIT 1
            """
        ),
        {"scan_id": scan_id},
    ).fetchone()
    if linked_pallet is not None:
        raise InboundScanStateError(
            "扫描记录已入账，不能作废",
            {"scan_id": scan_id, "status": row.status, "posted": True},
        )
    if row.status == SHIPYARD_INBOUND_SCAN_VOID:
        db.commit()
        updated = _scan_row(db, scan_id=scan_id)
        return {"scan_pallet": _scan_payload(updated)}
    if row.status != SHIPYARD_INBOUND_SCAN_SCANNED:
        raise InboundScanStateError(
            "扫描记录状态不允许作废",
            {"scan_id": scan_id, "status": row.status},
        )

    cleaned_reason = None
    if reason is not None:
        cleaned_reason = str(reason).strip()
        if not cleaned_reason or len(cleaned_reason) > 500:
            raise ShipyardValidationError("reason 长度必须为 1–500 个字符")

    db.execute(
        text(
            """
            UPDATE shipyard_inbound_scan_pallets
               SET status = :void_status
             WHERE scan_id = :scan_id
               AND batch_id = :batch_id
            """
        ),
        {
            "void_status": SHIPYARD_INBOUND_SCAN_VOID,
            "scan_id": scan_id,
            "batch_id": batch_id,
        },
    )
    details: dict[str, Any] = {
        "batch_id": batch_id,
        "scan_id": scan_id,
        "tag_suffix": row.tag_suffix,
        "old_status": row.status,
        "new_status": SHIPYARD_INBOUND_SCAN_VOID,
    }
    if cleaned_reason is not None:
        details["reason"] = cleaned_reason
    write_audit_log(
        db,
        action_type=ACTION_SHIPYARD_INBOUND_SCAN_VOIDED,
        entity_type="shipyard_inbound_scan_pallet",
        entity_id=0,
        user_id=actor,
        warehouse_id=batch.warehouse_id,
        details=details,
    )
    db.commit()
    updated = _scan_row(db, scan_id=scan_id)
    return {"scan_pallet": _scan_payload(updated)}

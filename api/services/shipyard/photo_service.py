"""Shipyard photo lookup kept for the download and governance endpoints."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import text

from services.shipyard.errors import PhotoNotFoundError


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.isoformat()
    return str(value)


def _photo_payload(row) -> dict[str, Any]:
    return {
        "photo_id": str(row.photo_id),
        "photo_kind": row.photo_kind,
        "tag_suffix": row.tag_suffix,
        "file_name": row.file_name,
        "content_type": row.content_type,
        "file_size": row.file_size,
        "file_sha256": row.file_sha256,
        "sha256": row.file_sha256,
        "purged_at": _iso(row.purged_at),
        "voided_at": _iso(row.voided_at),
        "void_reason": row.void_reason,
        "uploaded_by": row.uploaded_by,
        "created_at": _iso(row.created_at),
    }


def get_photo(db, *, photo_id: str) -> dict[str, Any]:
    row = db.execute(
        text(
            """
            SELECT photo_id, ticket_id, warehouse_id, receipt_id,
                   pallet_id, tag_suffix, photo_kind, file_name,
                   content_type, file_size, file_sha256, file_bytes,
                   uploaded_by, created_at, purged_at, voided_at,
                   void_reason
              FROM shipyard_photos
             WHERE photo_id = :photo_id
            """
        ),
        {"photo_id": photo_id},
    ).fetchone()
    if row is None:
        raise PhotoNotFoundError("照片不存在", {"photo_id": photo_id})
    payload = _photo_payload(row)
    payload["warehouse_id"] = row.warehouse_id
    payload["ticket_id"] = str(row.ticket_id) if row.ticket_id else None
    payload["receipt_id"] = str(row.receipt_id) if row.receipt_id else None
    payload["pallet_id"] = str(row.pallet_id) if row.pallet_id else None
    # D-39: the retention purge leaves the row behind without bytes.
    payload["file_bytes"] = bytes(row.file_bytes) if row.file_bytes else None
    return payload

"""Whole-label photos for prewarehouse object/spec receiving.

The operator's original bytes are stored unchanged. A draft photo belongs to
one session; registration binds it once to one event, and every receipt under
that event shares the photo. OCR remains a candidate view only and is never
written into a receipt.
"""

from __future__ import annotations

import hashlib
from datetime import datetime
from typing import Any

from sqlalchemy import text

from services.shipyard import label_ocr
from services.shipyard.errors import (
    PreWarehouseDrawingCountSessionClosedError,
    PreWarehouseDrawingCountSessionNotFoundError,
)


_PHOTO_TABLE = "shipyard_prewarehouse_drawing_count_event_label_photos"
_RECOGNITION_FIELDS = (
    "drawing_no",
    "ship_no",
    "pallet_no",
    "pallet_description",
    "label_quantity",
)


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.isoformat()
    return str(value)


def _metadata(row: Any) -> dict[str, Any]:
    return {
        "photo_id": str(row.photo_id),
        "file_name": row.file_name,
        "content_type": row.content_type,
        "file_size": int(row.file_size),
        "created_at": _iso(row.created_at),
    }


def _upload_payload(row: Any) -> dict[str, Any]:
    return {
        "photo_id": str(row.photo_id),
        "session_id": str(row.session_id),
        "event_id": str(row.event_id) if row.event_id is not None else None,
        "file_name": row.file_name,
        "content_type": row.content_type,
        "file_size": int(row.file_size),
        "sha256": row.file_sha256,
        "uploaded_by": row.uploaded_by,
        "created_at": _iso(row.created_at),
    }


def _empty_recognition_fields() -> dict[str, None]:
    return {field: None for field in _RECOGNITION_FIELDS}


def _candidate_text(value: Any) -> str | None:
    if value is None or isinstance(value, (bool, dict, list, tuple, set)):
        return None
    cleaned = str(value).strip()
    return cleaned or None


def _first_candidate(fields: dict[str, Any], names: tuple[str, ...]) -> str | None:
    for name in names:
        value = _candidate_text(fields.get(name))
        if value is not None:
            return value
    return None


def _map_printed_ocr_fields(ocr_result: Any) -> dict[str, str | None]:
    """Return only the five candidate fields requested by the contract."""

    raw_fields = getattr(ocr_result, "fields", None)
    fields = raw_fields if isinstance(raw_fields, dict) else {}
    return {
        "drawing_no": _first_candidate(
            fields, ("drawing_no", "production_drawing_no")
        ),
        "ship_no": _first_candidate(fields, ("ship_no",)),
        "pallet_no": _first_candidate(
            fields,
            ("pallet_no", "installation_pallet_no", "factory_pallet_no"),
        ),
        "pallet_description": _first_candidate(
            fields,
            ("pallet_description", "installation_pallet_name", "item_spec"),
        ),
        "label_quantity": _first_candidate(fields, ("label_quantity",)),
    }


def _recognize_for_candidate(content: bytes) -> dict[str, Any]:
    try:
        result = label_ocr.recognize_label_image(content)
    except Exception:
        # The photo is already committed. Any OCR transport/parsing failure
        # must not lose the operator's original evidence.
        return {"status": "FAILED", "fields": _empty_recognition_fields()}
    fields = _map_printed_ocr_fields(result)
    status = "OK" if any(value is not None for value in fields.values()) else "UNREADABLE"
    return {"status": status, "fields": fields}


def upload_prewarehouse_drawing_label_photo(
    db,
    *,
    session_id: str,
    file_name: str,
    content_type: str,
    content: bytes,
    uploaded_by: str,
) -> dict[str, Any]:
    """Persist the original bytes, then return OCR candidates for confirmation."""

    try:
        session = db.execute(
            text(
                """
                SELECT warehouse_id, delivery_note_no, status
                  FROM shipyard_prewarehouse_drawing_count_sessions
                 WHERE session_id = :session_id
                 FOR SHARE
                """
            ),
            {"session_id": session_id},
        ).fetchone()
        if session is None:
            raise PreWarehouseDrawingCountSessionNotFoundError(
                "前置仓图号清点会话不存在"
            )
        if session.status != "OPEN":
            raise PreWarehouseDrawingCountSessionClosedError(
                "该送货单清点已结束，不能继续上传吊牌照片",
                {
                    "session_id": session_id,
                    "delivery_note_no": session.delivery_note_no,
                    "status": "CLOSED",
                },
            )
        digest = hashlib.sha256(content).hexdigest()
        row = db.execute(
            text(
                f"""
                INSERT INTO {_PHOTO_TABLE}
                    (warehouse_id, session_id, event_id, file_name,
                     content_type, file_size, file_sha256, file_bytes,
                     uploaded_by)
                VALUES
                    (:warehouse_id, :session_id, NULL, :file_name,
                     :content_type, :file_size, :file_sha256, :file_bytes,
                     :uploaded_by)
                RETURNING photo_id, session_id, event_id, file_name,
                          content_type, file_size, file_sha256, uploaded_by,
                          created_at
                """  # nosec B608 - fixed table name, all values are bound.
            ),
            {
                "warehouse_id": int(session.warehouse_id),
                "session_id": session_id,
                "file_name": file_name,
                "content_type": content_type,
                "file_size": len(content),
                "file_sha256": digest,
                "file_bytes": content,
                "uploaded_by": uploaded_by,
            },
        ).fetchone()
        if row is None:
            raise RuntimeError("吊牌照片保存后未返回照片编号")
        db.commit()
    except Exception:
        db.rollback()
        raise

    photo = _upload_payload(row)
    return {
        "photo": photo,
        "recognition": _recognize_for_candidate(content),
    }


def list_prewarehouse_drawing_label_photos_for_session(
    db, *, session_id: str
) -> dict[str, list[dict[str, Any]]]:
    """Group metadata by event id for one already-authorized session."""

    rows = db.execute(
        text(
            f"""
            SELECT p.event_id::text AS event_id, p.photo_id, p.file_name,
                   p.content_type, p.file_size, p.created_at
              FROM {_PHOTO_TABLE} p
             WHERE p.session_id = :session_id
               AND p.event_id IS NOT NULL
             ORDER BY p.created_at ASC, p.photo_id ASC
            """  # nosec B608 - fixed table name, value is bound.
        ),
        {"session_id": session_id},
    ).fetchall()
    by_event: dict[str, list[dict[str, Any]]] = {}
    for row in rows:
        by_event.setdefault(str(row.event_id), []).append(_metadata(row))
    return by_event


def list_prewarehouse_drawing_label_photos_for_events(
    db, *, event_ids: list[str]
) -> dict[str, list[dict[str, Any]]]:
    """Return metadata for several events without loading original bytes."""

    if not event_ids:
        return {}
    placeholders = []
    params: dict[str, Any] = {}
    for index, event_id in enumerate(dict.fromkeys(event_ids)):
        key = f"event_{index}"
        params[key] = event_id
        placeholders.append(f":{key}")
    rows = db.execute(
        text(
            f"""
            SELECT event_id::text AS event_id, photo_id, file_name,
                   content_type, file_size, created_at
              FROM {_PHOTO_TABLE}
             WHERE event_id IN ({', '.join(placeholders)})
             ORDER BY created_at ASC, photo_id ASC
            """  # nosec B608 - fixed table name, placeholders are generated.
        ),
        params,
    ).fetchall()
    result: dict[str, list[dict[str, Any]]] = {}
    for row in rows:
        result.setdefault(str(row.event_id), []).append(_metadata(row))
    return result


def list_prewarehouse_drawing_label_photos_for_event(
    db, *, event_id: str
) -> list[dict[str, Any]]:
    rows = db.execute(
        text(
            f"""
            SELECT photo_id, file_name, content_type, file_size, created_at
              FROM {_PHOTO_TABLE}
             WHERE event_id = :event_id
             ORDER BY created_at ASC, photo_id ASC
            """  # nosec B608 - fixed table name, value is bound.
        ),
        {"event_id": event_id},
    ).fetchall()
    return [_metadata(row) for row in rows]


def lock_prewarehouse_drawing_label_photos_for_registration(
    db,
    *,
    session_id: str,
    warehouse_id: int,
    photo_ids: list[str],
) -> tuple[dict[str, Any], list[str], list[str]]:
    """Lock sorted photo rows and classify ids without mutating anything.

    A row belonging to another session/warehouse is deliberately reported as
    not usable, the same as an unknown id, so the response never discloses
    another session's photo existence.
    """

    photos: dict[str, Any] = {}
    not_usable: list[str] = []
    already_bound: list[str] = []
    for photo_id in sorted(photo_ids):
        row = db.execute(
            text(
                f"""
                SELECT photo_id::text AS photo_id, warehouse_id,
                       session_id::text AS session_id,
                       event_id::text AS event_id
                  FROM {_PHOTO_TABLE}
                 WHERE photo_id = :photo_id
                 FOR UPDATE
                """  # nosec B608 - fixed table name, value is bound.
            ),
            {"photo_id": photo_id},
        ).fetchone()
        if (
            row is None
            or str(row.session_id) != str(session_id)
            or int(row.warehouse_id) != int(warehouse_id)
        ):
            not_usable.append(photo_id)
        elif row.event_id is not None:
            already_bound.append(photo_id)
        else:
            photos[photo_id] = row
    return photos, not_usable, already_bound


def bind_prewarehouse_drawing_label_photos(
    db,
    *,
    event_id: str,
    session_id: str,
    warehouse_id: int,
    photo_ids: list[str],
) -> None:
    """Bind previously locked photos once, in the caller's transaction."""

    for photo_id in sorted(photo_ids):
        result = db.execute(
            text(
                f"""
                UPDATE {_PHOTO_TABLE}
                   SET event_id = :event_id
                 WHERE photo_id = :photo_id
                   AND session_id = :session_id
                   AND warehouse_id = :warehouse_id
                   AND event_id IS NULL
                """  # nosec B608 - fixed table name, all values are bound.
            ),
            {
                "event_id": event_id,
                "photo_id": photo_id,
                "session_id": session_id,
                "warehouse_id": warehouse_id,
            },
        )
        if result.rowcount != 1:
            raise RuntimeError("吊牌照片绑定条件已失效，整条登记未提交")


def get_prewarehouse_drawing_label_photo_warehouse_id(
    db, *, photo_id: str
) -> int | None:
    row = db.execute(
        text(
            f"SELECT warehouse_id FROM {_PHOTO_TABLE} WHERE photo_id = :photo_id"
        ),
        {"photo_id": photo_id},
    ).fetchone()
    return int(row.warehouse_id) if row is not None else None


def get_prewarehouse_drawing_label_photo(db, *, photo_id: str) -> dict[str, Any] | None:
    row = db.execute(
        text(
            f"""
            SELECT photo_id, warehouse_id, session_id, event_id, file_name,
                   content_type, file_size, file_sha256, file_bytes,
                   uploaded_by, created_at
              FROM {_PHOTO_TABLE}
             WHERE photo_id = :photo_id
            """  # nosec B608 - fixed table name, value is bound.
        ),
        {"photo_id": photo_id},
    ).fetchone()
    if row is None:
        return None
    return {
        **_metadata(row),
        "warehouse_id": int(row.warehouse_id),
        "session_id": str(row.session_id),
        "event_id": str(row.event_id) if row.event_id is not None else None,
        "file_sha256": row.file_sha256,
        "file_bytes": bytes(row.file_bytes),
        "uploaded_by": row.uploaded_by,
    }

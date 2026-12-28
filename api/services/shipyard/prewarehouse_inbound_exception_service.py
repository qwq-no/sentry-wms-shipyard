"""B186 close-time inbound quantity exceptions, transfers and returns.

The exception ledger is append-only history over the B163 object x material
spec receipts. Resolution never reopens a session, rewrites a receipt, an
import row or an old outbound allocation. RETURN is the one stock-changing
resolution and uses the same warehouse advisory lock as outbound confirmation.
"""

from __future__ import annotations

import hashlib
import json
from decimal import Decimal
from typing import Any
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

from constants import (
    ACTION_SHIPYARD_PREWAREHOUSE_DRAWING_COUNT_REGISTERED,
    ACTION_SHIPYARD_PREWAREHOUSE_INBOUND_EXCEPTION_GENERATED,
    ACTION_SHIPYARD_PREWAREHOUSE_INBOUND_EXCEPTION_RESOLVED,
)
from services.audit_service import write_audit_log
from services.shipyard.errors import (
    PreWarehouseDrawingCountRegistrationValidationError,
    PreWarehouseDrawingCountSessionClosedError,
    PreWarehouseDrawingCountSessionNotFoundError,
    PreWarehouseInboundExceptionConflictError,
    PreWarehouseInboundExceptionNotFoundError,
    PreWarehouseInboundExceptionValidationError,
)
from services.shipyard.prewarehouse_drawing_count_service import (
    _INBOUND_LOCK_NAMESPACE,
    _bucket_key_for_row,
    _decimal_text,
    _fetch_all_sessions,
    _fetch_expected_rows,
    _fetch_receipts,
    _fetch_session,
    _get_session_for_update,
    _iso,
    _parse_quantity,
    _receipt_key_from_row,
)
from services.shipyard.prewarehouse_drawing_label_photo_service import (
    bind_prewarehouse_drawing_label_photos,
    lock_prewarehouse_drawing_label_photos_for_registration,
)
from services.shipyard.prewarehouse_in_stock_service import (
    _load_objects,
    _object_id,
)
from services.shipyard.prewarehouse_outbound_service import _OUTBOUND_LOCK_NAMESPACE


_EXCEPTION_TYPES = ("NOT_ARRIVED", "SHORT", "OVER", "UNEXPECTED")
_EXCEPTION_STATUSES = ("OPEN", "PROCESSED")
_ACTIONS = (
    "RESHIP",
    "CANCEL",
    "ACCEPT_SHORT",
    "RETURN",
    "ACCEPT_STOCK",
    "REASSIGN",
    "ADD_EXPECTED",
)
_ALLOWED_ACTIONS = {
    "NOT_ARRIVED": {"RESHIP", "CANCEL"},
    "SHORT": {"RESHIP", "ACCEPT_SHORT"},
    "OVER": {"RETURN", "ACCEPT_STOCK"},
    "UNEXPECTED": {"REASSIGN", "ADD_EXPECTED", "RETURN"},
}
_TARGET_ORDER = {"PALLET": 0, "DRAWING": 1, "MANUAL": 2}
_RESOLVE_FIELDS = frozenset(
    {
        "client_request_id",
        "action",
        "target_delivery_note_no",
        "source_delivery_note_no",
        "note",
    }
)
_UNEXPECTED_FIELDS = frozenset(
    {
        "target_kind",
        "ship_no",
        "pallet_no",
        "drawing_no",
        "item_name",
        "material_spec",
        "actual_quantity",
        "actual_storage_location",
        "label_photo_ids",
    }
)
_MAX_IDEMPOTENCY_KEY_LENGTH = 255
_MAX_QUANTITY = Decimal("99999999999999.9999")


def _field_error(field: str, message: str) -> PreWarehouseInboundExceptionValidationError:
    return PreWarehouseInboundExceptionValidationError(message, {"field": field})


def _conflict(reason: str, message: str, **extra: Any) -> Exception:
    return PreWarehouseInboundExceptionConflictError(
        message, {"reason": reason, **extra}
    )


def _required_text(value: Any, *, field: str, max_length: int) -> str:
    if not isinstance(value, str):
        raise _field_error(field, f"{field} 必须是字符串")
    cleaned = value.strip()
    if not cleaned:
        raise _field_error(field, f"{field} 不能为空或纯空白")
    if len(cleaned) > max_length:
        raise _field_error(field, f"{field} 最多 {max_length} 个字符")
    if "\x00" in cleaned:
        raise _field_error(field, f"{field} 不能包含 NUL 字符")
    return cleaned


def _optional_text(value: Any, *, field: str, max_length: int) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise _field_error(field, f"{field} 必须是字符串或 null")
    cleaned = value.strip()
    if not cleaned:
        return None
    if len(cleaned) > max_length:
        raise _field_error(field, f"{field} 最多 {max_length} 个字符")
    if "\x00" in cleaned:
        raise _field_error(field, f"{field} 不能包含 NUL 字符")
    return cleaned


def _reject_unknown_fields(payload: dict[str, Any], allowed: frozenset[str]) -> None:
    unknown = sorted(set(payload) - allowed)
    if unknown:
        raise _field_error(unknown[0], f"不支持的字段: {unknown[0]}")


def _canonical_decimal(value: Decimal) -> str:
    return format(value, "f")


def _normalize_resolution_payload(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise _field_error("body", "请求体必须是 JSON 对象")
    _reject_unknown_fields(payload, _RESOLVE_FIELDS)
    key = _required_text(
        payload.get("client_request_id"),
        field="client_request_id",
        max_length=_MAX_IDEMPOTENCY_KEY_LENGTH,
    )
    action = payload.get("action")
    if not isinstance(action, str) or action not in _ACTIONS:
        raise _field_error("action", "action 不在支持的处置动作中")
    target = _optional_text(
        payload.get("target_delivery_note_no"),
        field="target_delivery_note_no",
        max_length=128,
    )
    source = _optional_text(
        payload.get("source_delivery_note_no"),
        field="source_delivery_note_no",
        max_length=128,
    )
    note = _optional_text(payload.get("note"), field="note", max_length=500)
    if target is not None and action != "RESHIP":
        raise _field_error("target_delivery_note_no", "只有 RESHIP 可以给目标送货单号")
    if source is not None and action != "REASSIGN":
        raise _field_error("source_delivery_note_no", "只有 REASSIGN 可以给来源送货单号")
    return {
        "client_request_id": key,
        "action": action,
        "target_delivery_note_no": target,
        "source_delivery_note_no": source,
        "note": note,
    }


def _resolution_fingerprint(
    *, exception_id: str, normalized: dict[str, Any]
) -> str:
    canonical = {
        "exception_id": exception_id,
        "action": normalized["action"],
        "target_delivery_note_no": normalized["target_delivery_note_no"],
        "source_delivery_note_no": normalized["source_delivery_note_no"],
        "note": normalized["note"],
    }
    return hashlib.sha256(
        json.dumps(
            canonical, ensure_ascii=False, sort_keys=True, separators=(",", ":")
        ).encode("utf-8")
    ).hexdigest()


def _normalize_unexpected_payload(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise _field_error("body", "请求体必须是 JSON 对象")
    _reject_unknown_fields(payload, _UNEXPECTED_FIELDS)
    target_kind = payload.get("target_kind")
    if target_kind not in ("PALLET", "DRAWING", "MANUAL"):
        raise _field_error("target_kind", "target_kind 必须是 PALLET/DRAWING/MANUAL")
    ship_no = _required_text(payload.get("ship_no"), field="ship_no", max_length=255)
    pallet_no = _optional_text(
        payload.get("pallet_no"), field="pallet_no", max_length=128
    )
    drawing_no = _optional_text(
        payload.get("drawing_no"), field="drawing_no", max_length=255
    )
    item_name = _optional_text(
        payload.get("item_name"), field="item_name", max_length=500
    )
    material_spec = _optional_text(
        payload.get("material_spec"), field="material_spec", max_length=500
    )
    if target_kind == "PALLET":
        if pallet_no is None or pallet_no in ("/", "／"):
            raise _field_error("pallet_no", "PALLET 必须有有效托盘号")
        if drawing_no is not None:
            raise _field_error("drawing_no", "PALLET 不得给图号")
        if item_name is not None:
            raise _field_error("item_name", "PALLET 不得给品名")
        object_key = pallet_no
    elif target_kind == "DRAWING":
        if drawing_no is None or drawing_no in ("/", "／"):
            raise _field_error("drawing_no", "DRAWING 必须有有效图号")
        if pallet_no is not None:
            raise _field_error("pallet_no", "DRAWING 不得给托盘号")
        if item_name is not None:
            raise _field_error("item_name", "DRAWING 不得给品名")
        object_key = drawing_no
    else:
        if item_name is None:
            raise _field_error("item_name", "MANUAL 必须给品名")
        if pallet_no is not None:
            raise _field_error("pallet_no", "MANUAL 不得给托盘号")
        if drawing_no is not None:
            raise _field_error("drawing_no", "MANUAL 不得给图号")
        object_key = item_name

    try:
        quantity = _parse_quantity(payload.get("actual_quantity"))
    except ValueError as exc:
        raise _field_error("actual_quantity", str(exc)) from exc
    if quantity <= 0:
        raise _field_error("actual_quantity", "actual_quantity 必须大于 0")
    location = _required_text(
        payload.get("actual_storage_location"),
        field="actual_storage_location",
        max_length=255,
    )
    raw_photo_ids = payload.get("label_photo_ids", [])
    if not isinstance(raw_photo_ids, list):
        raise _field_error("label_photo_ids", "label_photo_ids 必须是照片 id 数组")
    photo_ids: list[str] = []
    for index, raw_photo_id in enumerate(raw_photo_ids):
        field = f"label_photo_ids[{index}]"
        if not isinstance(raw_photo_id, str) or not raw_photo_id.strip():
            raise _field_error(field, "label_photo_ids 中每项必须是 UUID 字符串")
        try:
            photo_id = str(UUID(raw_photo_id.strip()))
        except (ValueError, AttributeError) as exc:
            raise _field_error(field, "label_photo_ids 中每项必须是 UUID 字符串") from exc
        if photo_id in photo_ids:
            raise _field_error(field, "同一张照片不能在登记中重复出现")
        photo_ids.append(photo_id)
    return {
        "target_kind": target_kind,
        "ship_no": ship_no,
        "pallet_no": pallet_no if target_kind == "PALLET" else None,
        "drawing_no": drawing_no if target_kind == "DRAWING" else None,
        "item_name": item_name if target_kind == "MANUAL" else None,
        "material_spec": material_spec,
        "object_key": object_key,
        "actual_quantity": quantity,
        "actual_storage_location": location,
        "label_photo_ids": photo_ids,
    }


def _bucket_identity(bucket_key: tuple[str, str, str, str | None]) -> dict[str, Any]:
    target_kind, ship_no, key, material_spec = bucket_key
    return {
        "target_kind": target_kind,
        "ship_no": ship_no,
        "pallet_no": key if target_kind == "PALLET" else None,
        "drawing_no": key if target_kind == "DRAWING" else None,
        "item_name": key if target_kind == "MANUAL" else None,
        "material_spec": material_spec,
    }


def _source_ref(row: Any) -> dict[str, Any]:
    synthetic = getattr(row, "_synthetic_source", None)
    if synthetic is not None:
        return dict(synthetic)
    return {
        "source_kind": "IMPORT_LINE",
        "line_kind": row.line_kind,
        "line_id": str(row.line_id),
        "import_id": str(row.import_id),
        "source_row_no": int(row.source_row_no),
        "delivery_note_no": row.delivery_note_no,
        "target_kind": row.target_kind,
        "ship_no": row.ship_no,
        "pallet_no": row.pallet_no,
        "drawing_no": row.drawing_no,
        "item_name": row.item_name,
        "material_spec": row.material_spec,
        "listed_quantity": _decimal_text(row.listed_quantity),
        "effective_quantity": _decimal_text(row.effective_quantity),
    }


def _receipt_ref(receipt: Any) -> dict[str, Any]:
    return {
        "receipt_id": str(receipt.receipt_id),
        "event_id": str(receipt.event_id),
        "target_kind": receipt.target_kind,
        "ship_no": receipt.ship_no,
        "pallet_no": receipt.pallet_no,
        "drawing_no": receipt.drawing_no,
        "item_name": receipt.item_name,
        "material_spec": receipt.material_spec,
        "actual_quantity": _decimal_text(receipt.actual_quantity),
        "actual_storage_location": receipt.actual_storage_location,
    }


def _exception_type(
    *, expected: Decimal, actual: Decimal
) -> tuple[str, Decimal] | None:
    if expected == actual:
        return None
    if expected > 0 and actual == 0:
        return "NOT_ARRIVED", actual - expected
    if actual > 0 and actual < expected:
        return "SHORT", actual - expected
    if expected > 0 and actual > expected:
        return "OVER", actual - expected
    if expected == 0 and actual > 0:
        return "UNEXPECTED", actual - expected
    raise RuntimeError("前置仓入库异常数量公式无法分类")


def generate_prewarehouse_inbound_exceptions(
    db, *, session: Any, closed_by: str
) -> list[dict[str, Any]]:
    """Snapshot all four quantity exceptions inside the caller's close txn."""

    warehouse_id = int(session.warehouse_id)
    session_id = str(session.session_id)
    delivery_note_no = session.delivery_note_no
    existing_case = db.execute(
        text(
            """
            SELECT case_id FROM shipyard_prewarehouse_inbound_exception_cases
             WHERE session_id = :session_id
            """
        ),
        {"session_id": session_id},
    ).fetchone()
    if existing_case is not None:
        return [
            item
            for item in _list_exception_payloads(
                db, warehouse_id=warehouse_id, session_id=session_id
            )
        ]

    rows = _fetch_expected_rows(
        db, warehouse_id=warehouse_id, delivery_note_no=delivery_note_no
    )
    receipts = _fetch_receipts(db, session_id=session_id)
    rows_by_bucket: dict[tuple[str, str, str, str | None], list[Any]] = {}
    actual_by_bucket: dict[tuple[str, str, str, str | None], Decimal] = {}
    receipts_by_bucket: dict[tuple[str, str, str, str | None], list[Any]] = {}
    for row in rows:
        if row.target_kind is None or row.target_kind not in _TARGET_ORDER:
            continue
        rows_by_bucket.setdefault(_bucket_key_for_row(row), []).append(row)
    for receipt in receipts:
        key = _receipt_key_from_row(receipt)
        receipts_by_bucket.setdefault(key, []).append(receipt)
        actual_by_bucket[key] = actual_by_bucket.get(key, Decimal("0")) + Decimal(
            receipt.actual_quantity
        )

    all_buckets = sorted(
        set(rows_by_bucket) | set(receipts_by_bucket),
        key=lambda key: (
            _TARGET_ORDER.get(key[0], 9),
            key[1],
            key[2],
            key[3] is not None,
            key[3] or "",
        ),
    )
    differences: list[dict[str, Any]] = []
    for bucket in all_buckets:
        expected = sum(
            (Decimal(row.effective_quantity) for row in rows_by_bucket.get(bucket, [])),
            Decimal("0"),
        )
        actual = actual_by_bucket.get(bucket, Decimal("0"))
        classified = _exception_type(expected=expected, actual=actual)
        if classified is None:
            continue
        exception_type, difference = classified
        differences.append(
            {
                "bucket_key": bucket,
                "type": exception_type,
                "expected": expected,
                "actual": actual,
                "difference": difference,
            }
        )
    if not differences:
        return []

    inserted_case = db.execute(
        text(
            """
            INSERT INTO shipyard_prewarehouse_inbound_exception_cases
                (warehouse_id, session_id, delivery_note_no, generated_by, generated_at)
            VALUES
                (:warehouse_id, :session_id, :delivery_note_no, :generated_by,
                 clock_timestamp())
            ON CONFLICT (session_id) DO NOTHING
            RETURNING case_id, generated_at
            """
        ),
        {
            "warehouse_id": warehouse_id,
            "session_id": session_id,
            "delivery_note_no": delivery_note_no,
            "generated_by": closed_by,
        },
    ).fetchone()
    if inserted_case is None:
        return _list_exception_payloads(
            db, warehouse_id=warehouse_id, session_id=session_id
        )
    case_id = str(inserted_case.case_id)
    generated_at = inserted_case.generated_at
    created_ids: list[str] = []
    for diff in differences:
        bucket = diff["bucket_key"]
        identity = _bucket_identity(bucket)
        source_refs = [
            _source_ref(row) for row in rows_by_bucket.get(bucket, [])
        ]
        receipt_refs = [
            _receipt_ref(receipt) for receipt in receipts_by_bucket.get(bucket, [])
        ]
        inserted = db.execute(
            text(
                """
                INSERT INTO shipyard_prewarehouse_inbound_exceptions
                    (case_id, warehouse_id, delivery_note_no, type, status,
                     target_kind, ship_no, pallet_no, drawing_no, item_name,
                     material_spec, expected_quantity, actual_quantity,
                     difference_quantity, source_refs, receipt_refs, generated_at)
                VALUES
                    (:case_id, :warehouse_id, :delivery_note_no, :type, 'OPEN',
                     :target_kind, :ship_no, :pallet_no, :drawing_no, :item_name,
                     :material_spec, :expected_quantity, :actual_quantity,
                     :difference_quantity, CAST(:source_refs AS jsonb),
                     CAST(:receipt_refs AS jsonb), :generated_at)
                RETURNING exception_id
                """
            ),
            {
                "case_id": case_id,
                "warehouse_id": warehouse_id,
                "delivery_note_no": delivery_note_no,
                "type": diff["type"],
                "target_kind": identity["target_kind"],
                "ship_no": identity["ship_no"],
                "pallet_no": identity["pallet_no"],
                "drawing_no": identity["drawing_no"],
                "item_name": identity["item_name"],
                "material_spec": identity["material_spec"],
                "expected_quantity": diff["expected"],
                "actual_quantity": diff["actual"],
                "difference_quantity": diff["difference"],
                "source_refs": json.dumps(source_refs, ensure_ascii=False),
                "receipt_refs": json.dumps(receipt_refs, ensure_ascii=False),
                "generated_at": generated_at,
            },
        ).fetchone()
        if inserted is None:
            raise RuntimeError("入库异常快照插入未返回 exception_id")
        exception_id = str(inserted.exception_id)
        created_ids.append(exception_id)
        audit_id = write_audit_log(
            db,
            action_type=ACTION_SHIPYARD_PREWAREHOUSE_INBOUND_EXCEPTION_GENERATED,
            entity_type="shipyard_prewarehouse_inbound_exception",
            entity_id=0,
            user_id=closed_by,
            warehouse_id=warehouse_id,
            details={
                "exception_id": exception_id,
                "case_id": case_id,
                "session_id": session_id,
                "delivery_note_no": delivery_note_no,
                "type": diff["type"],
                "target_kind": identity["target_kind"],
                "ship_no": identity["ship_no"],
                "material_spec": identity["material_spec"],
                "expected_quantity": _decimal_text(diff["expected"]),
                "actual_quantity": _decimal_text(diff["actual"]),
                "difference_quantity": _decimal_text(diff["difference"]),
                "status": "OPEN",
                "generated_by": closed_by,
                "generated_at": _iso(generated_at),
            },
        )
        db.execute(
            text(
                """
                UPDATE shipyard_prewarehouse_inbound_exceptions
                   SET generated_audit_log_id = :audit_id
                 WHERE exception_id = :exception_id
                """
            ),
            {"audit_id": audit_id, "exception_id": exception_id},
        )
    return list_exceptional_payload_map(
        _list_exception_payloads(db, warehouse_id=warehouse_id, session_id=session_id),
        created_ids,
    )


def list_exceptional_payload_map(
    items: list[dict[str, Any]], exception_ids: list[str]
) -> list[dict[str, Any]]:
    by_id = {item["exception_id"]: item for item in items}
    return [by_id[exception_id] for exception_id in exception_ids if exception_id in by_id]


_EXCEPTION_SELECT = """
SELECT e.exception_id, e.case_id, c.session_id, e.warehouse_id,
       e.delivery_note_no, e.type, e.status, e.target_kind, e.ship_no,
       e.pallet_no, e.drawing_no, e.item_name, e.material_spec,
       e.expected_quantity, e.actual_quantity, e.difference_quantity,
       e.resolution_action, e.source_delivery_note_no,
       e.target_delivery_note_no, e.note, e.generated_at, e.resolved_by,
       e.resolved_at, e.source_refs, e.receipt_refs
  FROM shipyard_prewarehouse_inbound_exceptions e
  JOIN shipyard_prewarehouse_inbound_exception_cases c
    ON c.case_id = e.case_id
"""


def _json_value(value: Any) -> Any:
    if isinstance(value, str):
        return json.loads(value)
    return value


def _row_payload(row: Any) -> dict[str, Any]:
    return {
        "exception_id": str(row.exception_id),
        "case_id": str(row.case_id),
        "session_id": str(row.session_id),
        "delivery_note_no": row.delivery_note_no,
        "type": row.type,
        "status": row.status,
        "target_kind": row.target_kind,
        "ship_no": row.ship_no,
        "pallet_no": row.pallet_no,
        "drawing_no": row.drawing_no,
        "item_name": row.item_name,
        "material_spec": row.material_spec,
        "expected_quantity": _decimal_text(row.expected_quantity),
        "actual_quantity": _decimal_text(row.actual_quantity),
        "difference_quantity": _decimal_text(row.difference_quantity),
        "resolution": row.resolution_action,
        "source_delivery_note_no": row.source_delivery_note_no,
        "target_delivery_note_no": row.target_delivery_note_no,
        "note": row.note,
        "generated_at": _iso(row.generated_at),
        "resolved_by": row.resolved_by,
        "resolved_at": _iso(row.resolved_at),
    }


def _list_exception_payloads(
    db,
    *,
    warehouse_id: int,
    session_id: str | None = None,
    status: str | None = None,
    exception_type: str | None = None,
    delivery_note_no: str | None = None,
    limit: int | None = None,
    offset: int = 0,
) -> list[dict[str, Any]]:
    where = ["e.warehouse_id = :warehouse_id"]
    params: dict[str, Any] = {"warehouse_id": warehouse_id}
    if session_id is not None:
        where.append("c.session_id = :session_id")
        params["session_id"] = session_id
    if status is not None:
        where.append("e.status = :status")
        params["status"] = status
    if exception_type is not None:
        where.append("e.type = :exception_type")
        params["exception_type"] = exception_type
    if delivery_note_no is not None:
        where.append("e.delivery_note_no = :delivery_note_no")
        params["delivery_note_no"] = delivery_note_no
    paging = ""
    if limit is not None:
        paging = " LIMIT :limit OFFSET :offset"
        params.update({"limit": limit, "offset": offset})
    rows = db.execute(
        text(
            _EXCEPTION_SELECT
            + " WHERE "
            + " AND ".join(where)
            + " ORDER BY e.generated_at DESC, e.exception_id DESC"
            + paging
        ),
        params,
    ).fetchall()
    return [_row_payload(row) for row in rows]


def list_prewarehouse_inbound_exceptions(
    db,
    *,
    warehouse_id: int,
    status: str | None = None,
    exception_type: str | None = None,
    delivery_note_no: str | None = None,
    limit: int = 50,
    offset: int = 0,
) -> dict[str, Any]:
    where = ["e.warehouse_id = :warehouse_id"]
    params: dict[str, Any] = {"warehouse_id": warehouse_id}
    if status is not None:
        where.append("e.status = :status")
        params["status"] = status
    if exception_type is not None:
        where.append("e.type = :exception_type")
        params["exception_type"] = exception_type
    if delivery_note_no is not None:
        where.append("e.delivery_note_no = :delivery_note_no")
        params["delivery_note_no"] = delivery_note_no
    total = int(
        db.execute(
            text(
                """
                SELECT COUNT(*)
                  FROM shipyard_prewarehouse_inbound_exceptions e
                 WHERE """
                + " AND ".join(where)
            ),
            params,
        ).scalar_one()
    )
    items = _list_exception_payloads(
        db,
        warehouse_id=warehouse_id,
        status=status,
        exception_type=exception_type,
        delivery_note_no=delivery_note_no,
        limit=limit,
        offset=offset,
    )
    return {"items": items, "total": total}


def get_prewarehouse_inbound_exception_warehouse_id(
    db, *, exception_id: str
) -> int | None:
    row = db.execute(
        text(
            """
            SELECT warehouse_id
              FROM shipyard_prewarehouse_inbound_exceptions
             WHERE exception_id = :exception_id
            """
        ),
        {"exception_id": exception_id},
    ).fetchone()
    return int(row.warehouse_id) if row is not None else None


def _transfer_payload(row: Any) -> dict[str, Any]:
    return {
        "transfer_id": str(row.transfer_id),
        "kind": row.kind,
        "source_exception_id": str(row.source_exception_id),
        "from_delivery_note_no": row.from_delivery_note_no,
        "to_delivery_note_no": row.to_delivery_note_no,
        "target_kind": row.target_kind,
        "ship_no": row.ship_no,
        "pallet_no": row.pallet_no,
        "drawing_no": row.drawing_no,
        "item_name": row.item_name,
        "material_spec": row.material_spec,
        "quantity": _decimal_text(row.quantity),
        "created_by": row.created_by,
        "created_at": _iso(row.created_at),
    }


def _return_payload(row: Any) -> dict[str, Any]:
    return {
        "return_id": str(row.return_id),
        "source_exception_id": str(row.source_exception_id),
        "delivery_note_no": row.delivery_note_no,
        "target_kind": row.target_kind,
        "ship_no": row.ship_no,
        "pallet_no": row.pallet_no,
        "drawing_no": row.drawing_no,
        "item_name": row.item_name,
        "material_spec": row.material_spec,
        "quantity": _decimal_text(row.quantity),
        "returned_by": row.returned_by,
        "returned_at": _iso(row.returned_at),
        "note": row.note,
    }


def _reassign_candidates(db, *, row: Any) -> list[dict[str, Any]]:
    if row.status != "OPEN" or row.type != "UNEXPECTED":
        return []
    warehouse_id = int(row.warehouse_id)
    bucket = (
        row.target_kind,
        row.ship_no,
        row.pallet_no or row.drawing_no or row.item_name,
        row.material_spec,
    )
    rows = _fetch_expected_rows(db, warehouse_id=warehouse_id)
    expected_by_note: dict[str, Decimal] = {}
    for expected_row in rows:
        if _bucket_key_for_row(expected_row) != bucket:
            continue
        note = expected_row.delivery_note_no
        expected_by_note[note] = expected_by_note.get(note, Decimal("0")) + Decimal(
            expected_row.effective_quantity
        )
    sessions = _fetch_all_sessions(db, warehouse_id=warehouse_id)
    actual_rows = db.execute(
        text(
            """
            SELECT s.session_id, s.delivery_note_no, r.target_kind, r.ship_no,
                   r.pallet_no, r.drawing_no, r.item_name, r.material_spec,
                   COALESCE(SUM(r.actual_quantity), 0) AS actual_quantity
              FROM shipyard_prewarehouse_drawing_count_sessions s
              JOIN shipyard_prewarehouse_drawing_count_receipts r
                ON r.session_id = s.session_id
             WHERE s.warehouse_id = :warehouse_id
               AND s.status = 'OPEN'
             GROUP BY s.session_id, s.delivery_note_no, r.target_kind, r.ship_no,
                      r.pallet_no, r.drawing_no, r.item_name, r.material_spec
            """
        ),
        {"warehouse_id": warehouse_id},
    ).fetchall()
    actual_by_note: dict[str, Decimal] = {}
    for actual in actual_rows:
        key = (
            actual.target_kind,
            actual.ship_no,
            actual.pallet_no or actual.drawing_no or actual.item_name,
            actual.material_spec,
        )
        if key == bucket:
            actual_by_note[actual.delivery_note_no] = Decimal(
                actual.actual_quantity
            )
    candidates: list[dict[str, Any]] = []
    for note in sorted(expected_by_note):
        if note == row.delivery_note_no:
            continue
        session = sessions.get(note)
        if session is not None and session.status == "CLOSED":
            continue
        available = expected_by_note[note] - actual_by_note.get(note, Decimal("0"))
        if available <= 0:
            continue
        candidates.append(
            {
                "delivery_note_no": note,
                "available_quantity": _decimal_text(available),
            }
        )
    return candidates


def get_prewarehouse_inbound_exception(
    db, *, exception_id: str
) -> dict[str, Any] | None:
    row = db.execute(
        text(_EXCEPTION_SELECT + " WHERE e.exception_id = :exception_id"),
        {"exception_id": exception_id},
    ).fetchone()
    if row is None:
        return None
    payload = _row_payload(row)
    payload["source_refs"] = _json_value(row.source_refs) or []
    payload["receipt_refs"] = _json_value(row.receipt_refs) or []
    transfer_row = db.execute(
        text(
            """
            SELECT transfer_id, kind, source_exception_id,
                   from_delivery_note_no, to_delivery_note_no, target_kind,
                   ship_no, pallet_no, drawing_no, item_name, material_spec,
                   quantity, created_by, created_at
              FROM shipyard_prewarehouse_inbound_expected_transfers
             WHERE source_exception_id = :exception_id
            """
        ),
        {"exception_id": exception_id},
    ).fetchone()
    return_row = db.execute(
        text(
            """
            SELECT return_id, source_exception_id, delivery_note_no, target_kind,
                   ship_no, pallet_no, drawing_no, item_name, material_spec,
                   quantity, returned_by, returned_at, note
              FROM shipyard_prewarehouse_inbound_returns
             WHERE source_exception_id = :exception_id
            """
        ),
        {"exception_id": exception_id},
    ).fetchone()
    payload["transfer"] = _transfer_payload(transfer_row) if transfer_row else None
    payload["return"] = _return_payload(return_row) if return_row else None
    payload["reassign_candidates"] = _reassign_candidates(db, row=row)
    return payload


def _acquire_outbound_lock(db, *, warehouse_id: int) -> None:
    db.execute(
        text("SELECT pg_advisory_xact_lock(:namespace, :warehouse_id)"),
        {
            "namespace": _OUTBOUND_LOCK_NAMESPACE,
            "warehouse_id": warehouse_id,
        },
    )


def _available_expected_for_bucket(
    db, *, row: Any, bucket: tuple[str, str, str, str | None]
) -> tuple[Decimal, Decimal, Decimal]:
    warehouse_id = int(row.warehouse_id)
    rows = _fetch_expected_rows(
        db, warehouse_id=warehouse_id, delivery_note_no=row.source_delivery_note_no
    )
    expected = sum(
        (
            Decimal(item.effective_quantity)
            for item in rows
            if _bucket_key_for_row(item) == bucket
        ),
        Decimal("0"),
    )
    sessions = _fetch_all_sessions(db, warehouse_id=warehouse_id)
    session = sessions.get(row.source_delivery_note_no)
    actual = Decimal("0")
    if session is not None:
        for receipt in _fetch_receipts(db, session_id=str(session.session_id)):
            if _receipt_key_from_row(receipt) == bucket:
                actual += Decimal(receipt.actual_quantity)
    return expected, actual, expected - actual


def resolve_prewarehouse_inbound_exception(
    db,
    *,
    exception_id: str,
    payload: Any,
    resolved_by: str,
) -> tuple[dict[str, Any], bool]:
    """Resolve one OPEN exception once, or replay the identical request."""

    normalized = _normalize_resolution_payload(payload)
    action = normalized["action"]
    fingerprint = _resolution_fingerprint(
        exception_id=exception_id, normalized=normalized
    )
    probe = db.execute(
        text(
            """
            SELECT warehouse_id
              FROM shipyard_prewarehouse_inbound_exceptions
             WHERE exception_id = :exception_id
            """
        ),
        {"exception_id": exception_id},
    ).fetchone()
    if probe is None:
        raise PreWarehouseInboundExceptionNotFoundError("前置仓入库异常不存在")
    warehouse_id = int(probe.warehouse_id)
    try:
        db.execute(
            text("SELECT pg_advisory_xact_lock(:namespace, :warehouse_id)"),
            {"namespace": _INBOUND_LOCK_NAMESPACE, "warehouse_id": warehouse_id},
        )
        row = db.execute(
            text(
                """
                SELECT e.*, c.session_id
                  FROM shipyard_prewarehouse_inbound_exceptions e
                  JOIN shipyard_prewarehouse_inbound_exception_cases c
                    ON c.case_id = e.case_id
                 WHERE e.exception_id = :exception_id
                   AND e.warehouse_id = :warehouse_id
                 FOR UPDATE OF e
                """
            ),
            {"exception_id": exception_id, "warehouse_id": warehouse_id},
        ).fetchone()
        if row is None:
            raise PreWarehouseInboundExceptionNotFoundError("前置仓入库异常不存在")
        existing = db.execute(
            text(
                """
                SELECT exception_id, request_fingerprint
                  FROM shipyard_prewarehouse_inbound_exceptions
                 WHERE warehouse_id = :warehouse_id
                   AND client_request_id = :client_request_id
                """
            ),
            {
                "warehouse_id": warehouse_id,
                "client_request_id": normalized["client_request_id"],
            },
        ).fetchone()
        if existing is not None:
            if (
                str(existing.exception_id) != exception_id
                or str(existing.request_fingerprint).strip() != fingerprint
            ):
                raise _conflict(
                    "IDEMPOTENCY_KEY_REUSED",
                    "同一 client_request_id 已用于不同的异常、动作或处置内容",
                )
            detail = get_prewarehouse_inbound_exception(
                db, exception_id=exception_id
            )
            if detail is None:
                raise RuntimeError("幂等重放无法读取原入库异常")
            db.commit()
            return detail, False
        if row.status != "OPEN":
            raise _conflict(
                "EXCEPTION_ALREADY_PROCESSED", "该入库异常已处理，不能重新处理或重开"
            )
        if action not in _ALLOWED_ACTIONS[row.type]:
            raise _conflict(
                "ACTION_NOT_ALLOWED",
                "该处置动作不适用于此入库异常类型",
                exception_type=row.type,
                action=action,
            )

        bucket = (
            row.target_kind,
            row.ship_no,
            row.pallet_no or row.drawing_no or row.item_name,
            row.material_spec,
        )
        target = normalized["target_delivery_note_no"]
        source = normalized["source_delivery_note_no"]
        sessions = _fetch_all_sessions(db, warehouse_id=warehouse_id)
        transfer_id: str | None = None
        return_id: str | None = None
        resolution_quantity: Decimal | None = None
        effective_source_note: str | None = None
        effective_target_note: str | None = None

        if action == "RESHIP":
            if target is None:
                raise _field_error(
                    "target_delivery_note_no", "RESHIP 必填目标送货单号"
                )
            if target == row.delivery_note_no:
                raise _field_error(
                    "target_delivery_note_no", "目标送货单号必须不同于当前送货单"
                )
            target_session = sessions.get(target)
            if target_session is not None and target_session.status == "CLOSED":
                raise _conflict(
                    "TARGET_DELIVERY_NOTE_CLOSED",
                    "目标送货单已清点关闭，不能接收补发预期",
                )
            resolution_quantity = -Decimal(row.difference_quantity)
            inserted = db.execute(
                text(
                    """
                    INSERT INTO shipyard_prewarehouse_inbound_expected_transfers
                        (warehouse_id, kind, source_exception_id,
                         from_delivery_note_no, to_delivery_note_no, target_kind,
                         ship_no, pallet_no, drawing_no, item_name,
                         material_spec, quantity, created_by)
                    VALUES
                        (:warehouse_id, 'RESHIP', :source_exception_id,
                         :from_note, :to_note, :target_kind, :ship_no, :pallet_no,
                         :drawing_no, :item_name, :material_spec, :quantity,
                         :created_by)
                    RETURNING transfer_id
                    """
                ),
                {
                    "warehouse_id": warehouse_id,
                    "source_exception_id": exception_id,
                    "from_note": row.delivery_note_no,
                    "to_note": target,
                    "target_kind": bucket[0],
                    "ship_no": bucket[1],
                    "pallet_no": bucket[2] if bucket[0] == "PALLET" else None,
                    "drawing_no": bucket[2] if bucket[0] == "DRAWING" else None,
                    "item_name": bucket[2] if bucket[0] == "MANUAL" else None,
                    "material_spec": bucket[3],
                    "quantity": resolution_quantity,
                    "created_by": resolved_by,
                },
            ).fetchone()
            transfer_id = str(inserted.transfer_id)
            effective_source_note = row.delivery_note_no
            effective_target_note = target
        elif action == "REASSIGN":
            if source is None:
                raise _field_error(
                    "source_delivery_note_no", "REASSIGN 必填来源送货单号"
                )
            if source == row.delivery_note_no:
                raise _conflict(
                    "SOURCE_EXPECTED_INSUFFICIENT",
                    "不能从当前送货单自身转入，来源可用未收预期不足",
                )
            source_session = sessions.get(source)
            if source_session is not None and source_session.status == "CLOSED":
                raise _conflict(
                    "SOURCE_EXPECTED_INSUFFICIENT",
                    "来源送货单已关闭或该桶可用未收预期不足",
                    available_quantity="0",
                )
            row_for_source = SimpleRow(
                warehouse_id=warehouse_id, source_delivery_note_no=source
            )
            expected, actual, available = _available_expected_for_bucket(
                db, row=row_for_source, bucket=bucket
            )
            resolution_quantity = Decimal(row.actual_quantity)
            if available < resolution_quantity:
                raise _conflict(
                    "SOURCE_EXPECTED_INSUFFICIENT",
                    "来源送货单该桶可用未收预期不足",
                    available_quantity=_decimal_text(max(available, Decimal("0"))),
                )
            inserted = db.execute(
                text(
                    """
                    INSERT INTO shipyard_prewarehouse_inbound_expected_transfers
                        (warehouse_id, kind, source_exception_id,
                         from_delivery_note_no, to_delivery_note_no, target_kind,
                         ship_no, pallet_no, drawing_no, item_name,
                         material_spec, quantity, created_by)
                    VALUES
                        (:warehouse_id, 'REASSIGN', :source_exception_id,
                         :from_note, :to_note, :target_kind, :ship_no, :pallet_no,
                         :drawing_no, :item_name, :material_spec, :quantity,
                         :created_by)
                    RETURNING transfer_id
                    """
                ),
                {
                    "warehouse_id": warehouse_id,
                    "source_exception_id": exception_id,
                    "from_note": source,
                    "to_note": row.delivery_note_no,
                    "target_kind": bucket[0],
                    "ship_no": bucket[1],
                    "pallet_no": bucket[2] if bucket[0] == "PALLET" else None,
                    "drawing_no": bucket[2] if bucket[0] == "DRAWING" else None,
                    "item_name": bucket[2] if bucket[0] == "MANUAL" else None,
                    "material_spec": bucket[3],
                    "quantity": resolution_quantity,
                    "created_by": resolved_by,
                },
            ).fetchone()
            transfer_id = str(inserted.transfer_id)
            effective_source_note = source
            effective_target_note = row.delivery_note_no
        elif action == "ADD_EXPECTED":
            current_rows = _fetch_expected_rows(
                db, warehouse_id=warehouse_id, delivery_note_no=row.delivery_note_no
            )
            existing_expected = sum(
                (
                    Decimal(item.effective_quantity)
                    for item in current_rows
                    if _bucket_key_for_row(item) == bucket
                ),
                Decimal("0"),
            )
            if existing_expected > 0:
                raise _conflict(
                    "EXPECTED_ALREADY_EXISTS",
                    "当前送货单该桶已有有效预期，不能重复添加手工预期",
                )
            resolution_quantity = Decimal(row.actual_quantity)
            db.execute(
                text(
                    """
                    INSERT INTO shipyard_prewarehouse_inbound_manual_expectations
                        (warehouse_id, source_exception_id, delivery_note_no,
                         target_kind, ship_no, pallet_no, drawing_no, item_name,
                         material_spec, quantity, created_by, note)
                    VALUES
                        (:warehouse_id, :source_exception_id, :delivery_note_no,
                         :target_kind, :ship_no, :pallet_no, :drawing_no,
                         :item_name, :material_spec, :quantity, :created_by,
                         :note)
                    """
                ),
                {
                    "warehouse_id": warehouse_id,
                    "source_exception_id": exception_id,
                    "delivery_note_no": row.delivery_note_no,
                    "target_kind": bucket[0],
                    "ship_no": bucket[1],
                    "pallet_no": bucket[2] if bucket[0] == "PALLET" else None,
                    "drawing_no": bucket[2] if bucket[0] == "DRAWING" else None,
                    "item_name": bucket[2] if bucket[0] == "MANUAL" else None,
                    "material_spec": bucket[3],
                    "quantity": resolution_quantity,
                    "created_by": resolved_by,
                    "note": normalized["note"],
                },
            )
            effective_target_note = row.delivery_note_no
        elif action == "RETURN":
            resolution_quantity = (
                Decimal(row.difference_quantity)
                if row.type == "OVER"
                else Decimal(row.actual_quantity)
            )
            if resolution_quantity <= 0:
                raise RuntimeError("退回冲减数量必须大于 0")
            _acquire_outbound_lock(db, warehouse_id=warehouse_id)
            objects = _load_objects(db, warehouse_id=warehouse_id)
            expected_object_id = _object_id(
                warehouse_id=warehouse_id,
                target_kind=row.target_kind,
                ship_no=row.ship_no,
                pallet_no=row.pallet_no,
                drawing_no=row.drawing_no,
                item_name=row.item_name,
                delivery_note_no=(
                    row.delivery_note_no if row.target_kind != "PALLET" else None
                ),
            )
            obj = next(
                (item for item in objects if item["object_id"] == expected_object_id),
                None,
            )
            spec = next(
                (
                    item
                    for item in (obj["specifications"] if obj is not None else [])
                    if item["material_spec"] == row.material_spec
                ),
                None,
            )
            available = (
                Decimal(spec["remaining_quantity"]) if spec is not None else Decimal("0")
            )
            if available < resolution_quantity:
                raise _conflict(
                    "RETURN_EXCEEDS_AVAILABLE",
                    "当前对象×规格库存不足（可能已出库或已退回），不能确认退回",
                    available_quantity=_decimal_text(
                        max(available, Decimal("0"))
                    ),
                    required_quantity=_decimal_text(resolution_quantity),
                )
            inserted = db.execute(
                text(
                    """
                    INSERT INTO shipyard_prewarehouse_inbound_returns
                        (warehouse_id, source_exception_id, delivery_note_no,
                         target_kind, ship_no, pallet_no, drawing_no, item_name,
                         material_spec, quantity, returned_by, returned_at, note)
                    VALUES
                        (:warehouse_id, :source_exception_id, :delivery_note_no,
                         :target_kind, :ship_no, :pallet_no, :drawing_no,
                         :item_name, :material_spec, :quantity, :returned_by,
                         clock_timestamp(), :note)
                    RETURNING return_id
                    """
                ),
                {
                    "warehouse_id": warehouse_id,
                    "source_exception_id": exception_id,
                    "delivery_note_no": row.delivery_note_no,
                    "target_kind": bucket[0],
                    "ship_no": bucket[1],
                    "pallet_no": bucket[2] if bucket[0] == "PALLET" else None,
                    "drawing_no": bucket[2] if bucket[0] == "DRAWING" else None,
                    "item_name": bucket[2] if bucket[0] == "MANUAL" else None,
                    "material_spec": bucket[3],
                    "quantity": resolution_quantity,
                    "returned_by": resolved_by,
                    "note": normalized["note"],
                },
            ).fetchone()
            return_id = str(inserted.return_id)

        updated = db.execute(
            text(
                """
                UPDATE shipyard_prewarehouse_inbound_exceptions
                   SET status = 'PROCESSED',
                       resolution_action = :action,
                       source_delivery_note_no = :source_note,
                       target_delivery_note_no = :target_note,
                       note = :note,
                       resolved_by = :resolved_by,
                       resolved_at = clock_timestamp(),
                       client_request_id = :client_request_id,
                       request_fingerprint = :fingerprint,
                       resolution_audit_log_id = 0
                 WHERE exception_id = :exception_id
                   AND status = 'OPEN'
                RETURNING resolved_at
                """
            ),
            {
                "action": action,
                "source_note": effective_source_note,
                "target_note": effective_target_note,
                "note": normalized["note"],
                "resolved_by": resolved_by,
                "client_request_id": normalized["client_request_id"],
                "fingerprint": fingerprint,
                "exception_id": exception_id,
            },
        ).fetchone()
        if updated is None:
            raise _conflict(
                "EXCEPTION_ALREADY_PROCESSED", "该入库异常已处理，不能重新处理"
            )
        audit_id = write_audit_log(
            db,
            action_type=ACTION_SHIPYARD_PREWAREHOUSE_INBOUND_EXCEPTION_RESOLVED,
            entity_type="shipyard_prewarehouse_inbound_exception",
            entity_id=0,
            user_id=resolved_by,
            warehouse_id=warehouse_id,
            details={
                "exception_id": exception_id,
                "case_id": str(row.case_id),
                "session_id": str(row.session_id),
                "delivery_note_no": row.delivery_note_no,
                "type": row.type,
                "action": action,
                "quantity": _decimal_text(resolution_quantity or Decimal("0")),
                "source_delivery_note_no": effective_source_note,
                "target_delivery_note_no": effective_target_note,
                "note": normalized["note"],
                "resolved_by": resolved_by,
                "resolved_at": _iso(updated.resolved_at),
                "transfer_id": transfer_id,
                "return_id": return_id,
            },
        )
        db.execute(
            text(
                """
                UPDATE shipyard_prewarehouse_inbound_exceptions
                   SET resolution_audit_log_id = :audit_id
                 WHERE exception_id = :exception_id
                """
            ),
            {"audit_id": audit_id, "exception_id": exception_id},
        )
        detail = get_prewarehouse_inbound_exception(db, exception_id=exception_id)
        if detail is None:
            raise RuntimeError("处置入库异常后无法读取详情")
        db.commit()
        return detail, True
    except IntegrityError as exc:
        db.rollback()
        diagnostic = getattr(getattr(exc, "orig", None), "diag", None)
        constraint = getattr(diagnostic, "constraint_name", None) if diagnostic else None
        if constraint in {
            "uq_spwbie_manual_bucket",
            "uq_spwbie_manual_exception",
        }:
            raise _conflict(
                "EXPECTED_ALREADY_EXISTS", "当前送货单该桶已有手工预期，不能重复添加"
            ) from exc
        if constraint in {
            "uq_spwbie_transfer_exception",
            "uq_spwbie_return_exception",
        }:
            raise _conflict(
                "EXCEPTION_ALREADY_PROCESSED", "该入库异常已处理，不能重复处置"
            ) from exc
        if constraint == "uq_spwbie_exception_idempotency":
            raise _conflict(
                "IDEMPOTENCY_KEY_REUSED", "同一 client_request_id 已被其他请求占用"
            ) from exc
        raise
    except Exception:
        db.rollback()
        raise


class SimpleRow:
    """Small attribute holder for shared expected-balance helpers."""

    def __init__(self, **values: Any):
        self.__dict__.update(values)


def list_unexpected_receipts_for_session(
    db, *, session_id: str
) -> list[dict[str, Any]]:
    rows = db.execute(
        text(
            """
            SELECT ur.receipt_id, ur.event_id, ur.registered_by,
                   ur.registered_at, r.target_kind, r.ship_no, r.pallet_no,
                   r.drawing_no, r.item_name, r.material_spec,
                   r.actual_quantity, r.actual_storage_location
              FROM shipyard_prewarehouse_unexpected_receipts ur
              JOIN shipyard_prewarehouse_drawing_count_receipts r
                ON r.receipt_id = ur.receipt_id
               AND r.session_id = ur.session_id
             WHERE ur.session_id = :session_id
             ORDER BY ur.registered_at ASC, ur.receipt_id ASC
            """
        ),
        {"session_id": session_id},
    ).fetchall()
    return [
        {
            "receipt_id": str(row.receipt_id),
            "event_id": str(row.event_id),
            "target_kind": row.target_kind,
            "ship_no": row.ship_no,
            "pallet_no": row.pallet_no,
            "drawing_no": row.drawing_no,
            "item_name": row.item_name,
            "material_spec": row.material_spec,
            "actual_quantity": _decimal_text(row.actual_quantity),
            "actual_storage_location": row.actual_storage_location,
            "recorded_by": row.registered_by,
            "recorded_at": _iso(row.registered_at),
        }
        for row in rows
    ]


def record_prewarehouse_unexpected_receipt(
    db,
    *,
    session_id: str,
    payload: Any,
    recorded_by: str,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Register one actual receipt outside the normal expected buckets."""

    normalized = _normalize_unexpected_payload(payload)
    session_probe = _fetch_session(db, session_id=session_id)
    if session_probe is None:
        raise PreWarehouseDrawingCountSessionNotFoundError("前置仓图号清点会话不存在")
    warehouse_id = int(session_probe.warehouse_id)
    try:
        db.execute(
            text("SELECT pg_advisory_xact_lock(:namespace, :warehouse_id)"),
            {"namespace": _INBOUND_LOCK_NAMESPACE, "warehouse_id": warehouse_id},
        )
        session = _get_session_for_update(db, session_id=session_id)
        if session is None:
            raise PreWarehouseDrawingCountSessionNotFoundError("前置仓图号清点会话不存在")
        if session.status == "CLOSED":
            raise PreWarehouseDrawingCountSessionClosedError(
                "该送货单清点已结束，不能登记计划外到货",
                {
                    "session_id": session_id,
                    "delivery_note_no": session.delivery_note_no,
                    "status": "CLOSED",
                },
            )
        bucket = (
            normalized["target_kind"],
            normalized["ship_no"],
            normalized["object_key"],
            normalized["material_spec"],
        )
        expected_rows = _fetch_expected_rows(
            db,
            warehouse_id=warehouse_id,
            delivery_note_no=session.delivery_note_no,
        )
        if any(_bucket_key_for_row(row) == bucket for row in expected_rows):
            raise _conflict(
                "USE_NORMAL_REGISTRATION",
                "该桶在当前送货单已有预期，请走正常候选登记，不能从计划外入口登记",
            )
        receipts = _fetch_receipts(db, session_id=session_id)
        if any(_receipt_key_from_row(receipt) == bucket for receipt in receipts):
            raise _conflict(
                "UNEXPECTED_RECEIPT_ALREADY_EXISTS", "该计划外桶已经登记实收，不能覆盖"
            )
        photo_ids = normalized["label_photo_ids"]
        if photo_ids:
            _locked, not_usable, already_bound = (
                lock_prewarehouse_drawing_label_photos_for_registration(
                    db,
                    session_id=session_id,
                    warehouse_id=warehouse_id,
                    photo_ids=photo_ids,
                )
            )
            diagnostics: list[dict[str, Any]] = []
            for photo_id in not_usable:
                diagnostics.append(
                    {
                        "code": "LABEL_PHOTO_NOT_USABLE",
                        "message": "照片不存在、不属于本会话或当前仓库",
                        "field": "label_photo_ids",
                        "photo_id": photo_id,
                    }
                )
            for photo_id in already_bound:
                diagnostics.append(
                    {
                        "code": "LABEL_PHOTO_ALREADY_BOUND",
                        "message": "照片已经绑定到另一条登记，不能挪走",
                        "field": "label_photo_ids",
                        "photo_id": photo_id,
                    }
                )
            if diagnostics:
                raise PreWarehouseDrawingCountRegistrationValidationError(
                    "计划外到货照片校验失败，整条未写入",
                    {"diagnostics": diagnostics},
                )

        entry_mode = normalized["target_kind"]
        selection_key = normalized["object_key"]
        inserted_event = db.execute(
            text(
                """
                INSERT INTO shipyard_prewarehouse_drawing_count_events
                    (warehouse_id, session_id, entry_mode, reported_quantity,
                     ship_no, pallet_no, drawing_no, item_name,
                     recorded_by, recorded_at)
                VALUES
                    (:warehouse_id, :session_id, :entry_mode, :reported_quantity,
                     :ship_no,
                     CASE WHEN :entry_mode = 'PALLET' THEN :selection_key END,
                     CASE WHEN :entry_mode = 'DRAWING' THEN :selection_key END,
                     CASE WHEN :entry_mode = 'MANUAL' THEN :selection_key END,
                     :recorded_by, clock_timestamp())
                RETURNING event_id
                """
            ),
            {
                "warehouse_id": warehouse_id,
                "session_id": session_id,
                "entry_mode": entry_mode,
                "reported_quantity": normalized["actual_quantity"],
                "ship_no": normalized["ship_no"],
                "selection_key": selection_key,
                "recorded_by": recorded_by,
            },
        ).fetchone()
        if inserted_event is None:
            raise RuntimeError("计划外到货登记事件插入未返回 event_id")
        event_id = str(inserted_event.event_id)
        inserted_receipt = db.execute(
            text(
                """
                INSERT INTO shipyard_prewarehouse_drawing_count_receipts
                    (event_id, session_id, target_kind, ship_no,
                     pallet_no, drawing_no, item_name, material_spec,
                     actual_quantity, actual_storage_location)
                VALUES
                    (:event_id, :session_id, :target_kind, :ship_no,
                     :pallet_no, :drawing_no, :item_name, :material_spec,
                     :actual_quantity, :actual_storage_location)
                RETURNING receipt_id
                """
            ),
            {
                "event_id": event_id,
                "session_id": session_id,
                "target_kind": entry_mode,
                "ship_no": normalized["ship_no"],
                "pallet_no": normalized["pallet_no"],
                "drawing_no": normalized["drawing_no"],
                "item_name": normalized["item_name"],
                "material_spec": normalized["material_spec"],
                "actual_quantity": normalized["actual_quantity"],
                "actual_storage_location": normalized["actual_storage_location"],
            },
        ).fetchone()
        if inserted_receipt is None:
            raise RuntimeError("计划外到货实收插入未返回 receipt_id")
        receipt_id = str(inserted_receipt.receipt_id)
        db.execute(
            text(
                """
                INSERT INTO shipyard_prewarehouse_unexpected_receipts
                    (receipt_id, event_id, session_id, warehouse_id,
                     registered_by, registered_at)
                VALUES
                    (:receipt_id, :event_id, :session_id, :warehouse_id,
                     :registered_by, clock_timestamp())
                """
            ),
            {
                "receipt_id": receipt_id,
                "event_id": event_id,
                "session_id": session_id,
                "warehouse_id": warehouse_id,
                "registered_by": recorded_by,
            },
        )
        if photo_ids:
            bind_prewarehouse_drawing_label_photos(
                db,
                event_id=event_id,
                session_id=session_id,
                warehouse_id=warehouse_id,
                photo_ids=photo_ids,
            )
        allocation_payload = {
            "receipt_id": receipt_id,
            "target_kind": entry_mode,
            "pallet_no": normalized["pallet_no"],
            "drawing_no": normalized["drawing_no"],
            "item_name": normalized["item_name"],
            "material_spec": normalized["material_spec"],
            "actual_quantity": _decimal_text(normalized["actual_quantity"]),
            "actual_storage_location": normalized["actual_storage_location"],
            "source_snapshot_count": 0,
        }
        write_audit_log(
            db,
            action_type=ACTION_SHIPYARD_PREWAREHOUSE_DRAWING_COUNT_REGISTERED,
            entity_type="shipyard_prewarehouse_drawing_count_event",
            entity_id=0,
            user_id=recorded_by,
            warehouse_id=warehouse_id,
            details={
                "event_id": event_id,
                "session_id": session_id,
                "delivery_note_no": session.delivery_note_no,
                "entry_mode": entry_mode,
                "reported_quantity": _decimal_text(normalized["actual_quantity"]),
                "ship_no": normalized["ship_no"],
                "pallet_no": normalized["pallet_no"],
                "drawing_no": normalized["drawing_no"],
                "item_name": normalized["item_name"],
                "allocations": [allocation_payload],
                "source_snapshot_count": 0,
                "source_snapshots": [],
                "label_photo_ids": photo_ids,
                "unexpected": True,
            },
        )
        from services.shipyard.prewarehouse_drawing_count_service import (
            _read_session_detail,
        )

        detail = _read_session_detail(db, session_id=session_id)
        if detail is None:
            raise RuntimeError("计划外到货登记后无法读取会话状态")
        unexpected = next(
            (
                item
                for item in detail["unexpected_receipts"]
                if item["receipt_id"] == receipt_id
            ),
            None,
        )
        if unexpected is None:
            raise RuntimeError("计划外到货登记后无法读取独立登记区")
        db.commit()
        return detail, unexpected
    except IntegrityError as exc:
        db.rollback()
        diagnostic = getattr(getattr(exc, "orig", None), "diag", None)
        constraint = getattr(diagnostic, "constraint_name", None) if diagnostic else None
        if constraint == "uq_spwdc_receipt_session_bucket":
            raise _conflict(
                "UNEXPECTED_RECEIPT_ALREADY_EXISTS", "该计划外桶已经登记实收，不能覆盖"
            ) from exc
        raise
    except Exception:
        db.rollback()
        raise

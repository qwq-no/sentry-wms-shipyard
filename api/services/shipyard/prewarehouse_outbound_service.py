"""B169 prewarehouse outbound orders and object×spec allocations.

This is a new, separate aggregate. It never reads or writes the retired
``shipyard_outbound_*`` tables, legacy receipts, or receiving actual values.
Available stock is always derived from B163 receipts minus these new
allocations.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
import unicodedata
from decimal import Decimal, InvalidOperation
from typing import Any
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

from constants import ACTION_SHIPYARD_PREWAREHOUSE_OUTBOUND_WITHDRAWN
from services.audit_service import write_audit_log
from services.shipyard.errors import (
    PreWarehouseOutboundConflictError,
    PreWarehouseOutboundLineNotFoundError,
    PreWarehouseOutboundNotFoundError,
    PreWarehouseOutboundValidationError,
)
from services.shipyard.prewarehouse_in_stock_service import (
    _canonical_object_id,
    _decimal_text,
    _iso,
    _load_objects,
    _object_id,
    _valid_key,
)


ACTION_OUTBOUND_ORDER_CREATED = "SHIPYARD_PREWAREHOUSE_OUTBOUND_ORDER_CREATED"
ACTION_OUTBOUND_CONFIRMED = "SHIPYARD_PREWAREHOUSE_OUTBOUND_CONFIRMED"
ACTION_OUTBOUND_PHOTO_UPLOADED = "SHIPYARD_PREWAREHOUSE_OUTBOUND_PHOTO_UPLOADED"
ACTION_OUTBOUND_LOADED = "SHIPYARD_PREWAREHOUSE_OUTBOUND_LOADED"
ACTION_OUTBOUND_UNLOADED = "SHIPYARD_PREWAREHOUSE_OUTBOUND_UNLOADED"
ACTION_OUTBOUND_SHIPPED = "SHIPYARD_PREWAREHOUSE_OUTBOUND_SHIPPED"
ACTION_OUTBOUND_HANDED_OVER = "SHIPYARD_PREWAREHOUSE_OUTBOUND_HANDED_OVER"
ACTION_OUTBOUND_SIGNED = "SHIPYARD_PREWAREHOUSE_OUTBOUND_SIGNED"
ACTION_OUTBOUND_SHIPMENT_VOIDED = (
    "SHIPYARD_PREWAREHOUSE_OUTBOUND_SHIPMENT_VOIDED"
)
ACTION_OUTBOUND_HANDOVER_VOIDED = (
    "SHIPYARD_PREWAREHOUSE_OUTBOUND_HANDOVER_VOIDED"
)
ACTION_OUTBOUND_SIGNOFF_VOIDED = "SHIPYARD_PREWAREHOUSE_OUTBOUND_SIGNOFF_VOIDED"
ACTION_OUTBOUND_WITHDRAWN = ACTION_SHIPYARD_PREWAREHOUSE_OUTBOUND_WITHDRAWN

_ORDER_STATUSES = ("PENDING", "PARTIAL", "COMPLETED")
_ORIGIN_TYPES = ("PICKUP", "DAILY_DELIVERY")
_OBJECT_TYPES = ("PALLET", "DRAWING", "MANUAL")
_OBJECT_TYPE_ORDER = {value: index for index, value in enumerate(_OBJECT_TYPES)}
_MODES = ("PALLET", "SPEC")
_LOGISTICS_STAGES = ("SHIPPED", "HANDED_OVER", "SIGNED")
_QUANTITY_RE = re.compile(
    r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?"
)
_QUANTITY_QUANTUM = Decimal("0.0001")
_MAX_QUANTITY = Decimal("99999999999999.9999")
_CREATE_FIELDS = frozenset(
    {"warehouse_id", "source_document_no", "lines", "daily_need_ids"}
)
_LINE_FIELDS = frozenset(
    {"ship_no", "pallet_no", "material_spec", "requested_quantity"}
)
_CONFIRM_FIELDS = frozenset(
    {"client_request_id", "label_photo_ids", "mode", "allocations"}
)
_ALLOCATION_INPUT_FIELDS = frozenset({"object_id", "material_spec", "quantity"})
_LOADING_FIELDS = frozenset({"client_request_id", "notes"})
_UNLOAD_FIELDS = frozenset({"reason"})
_WITHDRAW_FIELDS = frozenset({"client_request_id", "reason", "targets"})
_WITHDRAW_TARGET_FIELDS = frozenset({"object_id", "to_location"})
_LOGISTICS_FIELDS = {
    "SHIPPED": frozenset({"client_request_id", "notes"}),
    "HANDED_OVER": frozenset({"client_request_id", "counterparty", "notes"}),
    "SIGNED": frozenset({"client_request_id", "counterparty", "notes"}),
}
_LOGISTICS_CONFIG = {
    "SHIPPED": {
        "already": "ALREADY_SHIPPED",
        "requires": "SHIPMENT_REQUIRES_LOADING",
        "not_live": "NOT_SHIPPED",
        "action": ACTION_OUTBOUND_SHIPPED,
        "void_action": ACTION_OUTBOUND_SHIPMENT_VOIDED,
    },
    "HANDED_OVER": {
        "already": "ALREADY_HANDED_OVER",
        "requires": "HANDOVER_REQUIRES_SHIPMENT",
        "not_live": "NOT_HANDED_OVER",
        "action": ACTION_OUTBOUND_HANDED_OVER,
        "void_action": ACTION_OUTBOUND_HANDOVER_VOIDED,
    },
    "SIGNED": {
        "already": "ALREADY_SIGNED",
        "requires": "SIGNOFF_REQUIRES_HANDOVER",
        "not_live": "NOT_SIGNED",
        "action": ACTION_OUTBOUND_SIGNED,
        "void_action": ACTION_OUTBOUND_SIGNOFF_VOIDED,
    },
}
_OUTBOUND_LOCK_NAMESPACE = 169000001
_MAX_IDEMPOTENCY_KEY_LENGTH = 255


def _field_error(field: str, message: str) -> PreWarehouseOutboundValidationError:
    return PreWarehouseOutboundValidationError(
        message,
        {"field": field},
    )


def _conflict(
    reason: str,
    message: str,
    **details: Any,
) -> PreWarehouseOutboundConflictError:
    return PreWarehouseOutboundConflictError(
        message,
        {"reason": reason, **details},
    )


def _parse_positive_quantity(value: Any, *, field: str) -> Decimal:
    message = (
        f"{field} 必须是有限的十进制数，大于 0、最多 4 位小数，"
        "且不超过 NUMERIC(18,4) 上限"
    )
    if value is None or isinstance(value, bool):
        raise _field_error(field, message)
    if isinstance(value, Decimal):
        number = value
    elif isinstance(value, int):
        number = Decimal(value)
    elif isinstance(value, float):
        if not math.isfinite(value):
            raise _field_error(field, message)
        number = Decimal(str(value))
    elif isinstance(value, str):
        normalized_text = unicodedata.normalize("NFKC", value).strip()
        if not normalized_text or _QUANTITY_RE.fullmatch(normalized_text) is None:
            raise _field_error(field, message)
        try:
            number = Decimal(normalized_text)
        except InvalidOperation as exc:
            raise _field_error(field, message) from exc
    else:
        raise _field_error(field, message)
    if (
        not number.is_finite()
        or number <= 0
        or number > _MAX_QUANTITY
    ):
        raise _field_error(field, message)
    if number.normalize().as_tuple().exponent < -4:
        raise _field_error(field, message)
    try:
        return number.quantize(_QUANTITY_QUANTUM)
    except InvalidOperation as exc:
        raise _field_error(field, message) from exc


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


def _reject_unknown_fields(
    payload: dict[str, Any],
    allowed: frozenset[str],
    *,
    prefix: str = "",
) -> None:
    unknown = sorted(set(payload) - allowed)
    if unknown:
        name = f"{prefix}{unknown[0]}"
        raise _field_error(name, f"不接受的字段：{name}")


def _canonical_decimal(value: Decimal) -> str:
    normalized = value.normalize()
    if normalized == normalized.to_integral_value():
        return str(normalized.quantize(Decimal("1")))
    return format(normalized, "f")


def _canonical_uuid(value: Any, *, field: str) -> str:
    if not isinstance(value, str):
        raise _field_error(field, f"{field} 必须是 UUID 字符串")
    try:
        return str(UUID(value))
    except (ValueError, AttributeError, TypeError) as exc:
        raise _field_error(field, f"{field} 必须是 UUID 字符串") from exc


def _normalize_create_payload(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise _field_error("body", "请求体必须是 JSON 对象")
    _reject_unknown_fields(payload, _CREATE_FIELDS)
    warehouse_id = payload.get("warehouse_id")
    if (
        isinstance(warehouse_id, bool)
        or not isinstance(warehouse_id, int)
        or warehouse_id <= 0
        or warehouse_id > 2147483647
    ):
        raise _field_error("warehouse_id", "warehouse_id 必须是正整数")
    raw_lines = payload.get("lines")
    if not isinstance(raw_lines, list) or not raw_lines:
        raise _field_error("lines", "lines 必须是至少一行的数组")

    normalized_lines: list[dict[str, Any]] = []
    for index, raw_line in enumerate(raw_lines):
        prefix = f"lines[{index}]."
        if not isinstance(raw_line, dict):
            raise _field_error(f"lines[{index}]", "出库行必须是 JSON 对象")
        _reject_unknown_fields(raw_line, _LINE_FIELDS, prefix=prefix)
        normalized_lines.append(
            {
                "ship_no": _required_text(
                    raw_line.get("ship_no"),
                    field=f"{prefix}ship_no",
                    max_length=255,
                ),
                "pallet_no": _optional_text(
                    raw_line.get("pallet_no"),
                    field=f"{prefix}pallet_no",
                    max_length=128,
                ),
                "material_spec": _optional_text(
                    raw_line.get("material_spec"),
                    field=f"{prefix}material_spec",
                    max_length=500,
                ),
                "requested_quantity": _parse_positive_quantity(
                    raw_line.get("requested_quantity"),
                    field=f"{prefix}requested_quantity",
                ),
            }
        )
    return {
        "warehouse_id": warehouse_id,
        "source_document_no": _optional_text(
            payload.get("source_document_no"),
            field="source_document_no",
            max_length=255,
        ),
        "lines": normalized_lines,
        "daily_need_ids": _normalize_daily_need_ids(payload.get("daily_need_ids")),
    }


def _normalize_daily_need_ids(value: Any) -> list[str]:
    if value is None:
        return []
    if not isinstance(value, list):
        raise _field_error("daily_need_ids", "daily_need_ids 必须是 UUID 数组")
    normalized: list[str] = []
    seen: set[str] = set()
    for index, raw in enumerate(value):
        field = f"daily_need_ids[{index}]"
        canonical = _canonical_uuid(raw, field=field)
        if canonical in seen:
            raise _field_error(field, "daily_need_ids 不能包含重复 UUID")
        seen.add(canonical)
        normalized.append(canonical)
    return normalized


def _conflict_constraint(exc: IntegrityError) -> str | None:
    diagnostic = getattr(getattr(exc, "orig", None), "diag", None)
    return getattr(diagnostic, "constraint_name", None) if diagnostic else None


def _line_payload(row: Any) -> dict[str, Any]:
    requested = Decimal(row.requested_quantity)
    # fulfilled_quantity is an unbounded aggregate column. PostgreSQL returns
    # an unconstrained zero as "0"; expose the same four-decimal text shape
    # as requested/remaining (including for a freshly created PENDING line).
    fulfilled = Decimal(row.fulfilled_quantity).quantize(_QUANTITY_QUANTUM)
    remaining = requested - fulfilled
    if remaining < 0:
        remaining = Decimal("0.0000")
    return {
        "line_id": str(row.line_id),
        "order_id": str(row.order_id),
        "line_no": int(row.line_no),
        "ship_no": row.ship_no,
        "pallet_no": row.pallet_no,
        "material_spec": row.material_spec,
        "requested_quantity": _decimal_text(requested),
        "fulfilled_quantity": _decimal_text(fulfilled),
        "remaining_quantity": _decimal_text(remaining),
        "status": row.status,
    }


def _allocation_payload(row: Any) -> dict[str, Any]:
    object_type = row.object_type
    delivery_note_no = (
        row.delivery_note_no if object_type != "PALLET" else None
    )
    computed_object_id = _object_id(
        warehouse_id=int(row.warehouse_id),
        target_kind=object_type,
        ship_no=row.ship_no,
        pallet_no=row.pallet_no,
        drawing_no=row.drawing_no,
        item_name=row.item_name,
        delivery_note_no=delivery_note_no,
    )
    return {
        "allocation_id": str(row.allocation_id),
        "record_id": str(row.record_id),
        "order_id": str(row.order_id),
        "line_id": str(row.line_id),
        "object_id": computed_object_id,
        "object_type": object_type,
        "ship_no": row.ship_no,
        "pallet_no": row.pallet_no if object_type == "PALLET" else None,
        "drawing_no": row.drawing_no if object_type == "DRAWING" else None,
        "item_name": row.item_name if object_type == "MANUAL" else None,
        "delivery_note_no": delivery_note_no,
        "material_spec": row.material_spec,
        "quantity": _decimal_text(row.quantity),
        "source_locations": (
            list(row.source_locations)
            if row.source_locations is not None
            else None
        ),
    }


def _photo_metadata(row: Any) -> dict[str, Any]:
    return {
        "photo_id": str(row.photo_id),
        "order_id": str(row.order_id),
        "record_id": (
            str(row.record_id) if row.record_id is not None else None
        ),
        "file_name": row.file_name,
        "content_type": row.content_type,
        "file_size": int(row.file_size),
        "created_at": _iso(row.created_at),
        "uploaded_by": row.uploaded_by,
    }


def _loading_payload(row: Any) -> dict[str, Any]:
    return {
        "loading_id": str(row.loading_id),
        "client_request_id": row.client_request_id,
        "notes": row.notes,
        "loaded_by": row.loaded_by,
        "loaded_at": _iso(row.loaded_at),
    }


def _loading_history_payload(row: Any) -> dict[str, Any]:
    return {
        **_loading_payload(row),
        "voided_by": row.voided_by,
        "voided_at": _iso(row.voided_at),
        "void_reason": row.void_reason,
    }


def _fetch_loading_rows(db, *, order_id: str):
    return db.execute(
        text(
            """
            SELECT loading_id, order_id, warehouse_id, client_request_id,
                   notes, loaded_by, loaded_at, voided_by, voided_at,
                   void_reason
              FROM shipyard_prewarehouse_outbound_loading_confirmations
             WHERE order_id = :order_id
             ORDER BY loaded_at ASC, loading_id ASC
            """
        ),
        {"order_id": order_id},
    ).fetchall()


def _logistics_payload(row: Any) -> dict[str, Any]:
    return {
        "logistics_id": str(row.logistics_id),
        "stage": row.stage,
        "client_request_id": row.client_request_id,
        "counterparty": row.counterparty,
        "notes": row.notes,
        "confirmed_by": row.confirmed_by,
        "confirmed_at": _iso(row.confirmed_at),
        "voided_by": row.voided_by,
        "voided_at": _iso(row.voided_at),
        "void_reason": row.void_reason,
    }


def _fetch_logistics_rows(db, *, order_id: str):
    return db.execute(
        text(
            """
            SELECT logistics_id, stage, client_request_id, counterparty,
                   notes, confirmed_by, confirmed_at, voided_by, voided_at,
                   void_reason
              FROM shipyard_prewarehouse_outbound_logistics_confirmations
             WHERE order_id = :order_id
             ORDER BY confirmed_at ASC, logistics_id ASC
            """
        ),
        {"order_id": order_id},
    ).fetchall()


def derive_prewarehouse_outbound_logistics_status(
    *,
    has_live_loading: bool,
    live_stages: Any,
) -> str:
    """Single source of the outbound detail ``logistics_status`` value.

    Daily-need read models call this helper with the same live facts instead
    of deriving their own status from loading state.
    """

    stage_set = set(live_stages)
    status = "LOADED" if has_live_loading else "NOT_LOADED"
    for stage in reversed(_LOGISTICS_STAGES):
        if stage in stage_set:
            status = stage
            break
    return status


def _daily_need_summary(row: Any) -> dict[str, Any]:
    return {
        "id": str(row.need_id),
        "ship_no": row.ship_no,
        "pallet_no": row.pallet_no,
        "application_status": row.application_status,
    }


def _fetch_daily_needs_for_orders(
    db, *, order_ids: list[str]
) -> dict[str, list[dict[str, Any]]]:
    if not order_ids:
        return {}
    params: dict[str, Any] = {}
    placeholders: list[str] = []
    for index, order_id in enumerate(order_ids):
        name = f"order_id_{index}"
        placeholders.append(f":{name}")
        params[name] = order_id
    rows = db.execute(
        text(
            f"""
            WITH order_needs AS (
                SELECT l.order_id, l.need_id, l.warehouse_id
                  FROM shipyard_prewarehouse_daily_need_outbound_links l
                 WHERE l.order_id IN ({", ".join(placeholders)})
                UNION
                SELECT w.order_id, released.need_id::uuid, w.warehouse_id
                  FROM shipyard_prewarehouse_outbound_withdrawals w
                  CROSS JOIN LATERAL jsonb_array_elements_text(
                      w.released_daily_need_ids
                  ) AS released(need_id)
                 WHERE w.order_id IN ({", ".join(placeholders)})
            )
            SELECT m.order_id, n.need_id, n.ship_no, n.pallet_no,
                   n.application_status
              FROM order_needs m
              JOIN shipyard_prewarehouse_daily_needs n
                ON n.need_id = m.need_id
               AND n.warehouse_id = m.warehouse_id
             ORDER BY m.order_id ASC, n.created_at ASC, n.need_id ASC
            """  # noqa: S608 - placeholders only, values are bound
        ),
        params,
    ).mappings().all()
    result: dict[str, list[dict[str, Any]]] = {order_id: [] for order_id in order_ids}
    for row in rows:
        result[str(row["order_id"])].append(_daily_need_summary(row))
    return result


def _fetch_order_row(db, *, order_id: str):
    return db.execute(
        text(
            """
            SELECT order_id, warehouse_id, source_document_no, status,
                   origin_type, created_by, created_at
              FROM shipyard_prewarehouse_outbound_orders
             WHERE order_id = :order_id
            """
        ),
        {"order_id": order_id},
    ).fetchone()


def _withdrawal_item_payload(row: Any) -> dict[str, Any]:
    object_type = row.object_type
    delivery_note_no = (
        row.delivery_note_no if object_type != "PALLET" else None
    )
    return {
        "item_id": str(row.item_id),
        "allocation_id": str(row.allocation_id),
        "object_id": _object_id(
            warehouse_id=int(row.warehouse_id),
            target_kind=object_type,
            ship_no=row.ship_no,
            pallet_no=row.pallet_no,
            drawing_no=row.drawing_no,
            item_name=row.item_name,
            delivery_note_no=delivery_note_no,
        ),
        "object_type": object_type,
        "ship_no": row.ship_no,
        "pallet_no": row.pallet_no if object_type == "PALLET" else None,
        "drawing_no": row.drawing_no if object_type == "DRAWING" else None,
        "item_name": row.item_name if object_type == "MANUAL" else None,
        "delivery_note_no": delivery_note_no,
        "material_spec": row.material_spec,
        "quantity": _decimal_text(Decimal(row.quantity)),
        "source_locations": (
            list(row.source_locations)
            if row.source_locations is not None
            else None
        ),
        "to_location": row.to_location,
    }


def _fetch_withdrawal(db, *, order_id: str) -> dict[str, Any] | None:
    header = db.execute(
        text(
            """
            SELECT withdrawal_id, order_id, warehouse_id, client_request_id,
                   reason, withdrawn_by, withdrawn_at,
                   released_daily_need_ids
              FROM shipyard_prewarehouse_outbound_withdrawals
             WHERE order_id = :order_id
            """
        ),
        {"order_id": order_id},
    ).mappings().one_or_none()
    if header is None:
        return None
    items = db.execute(
        text(
            """
            SELECT item_id, allocation_id, line_id, warehouse_id,
                   object_type, ship_no, pallet_no, drawing_no, item_name,
                   delivery_note_no, material_spec, quantity,
                   source_locations, to_location
              FROM shipyard_prewarehouse_outbound_withdrawal_items
             WHERE withdrawal_id = :withdrawal_id
               AND warehouse_id = :warehouse_id
             ORDER BY created_at ASC, item_id ASC
            """
        ),
        {
            "withdrawal_id": str(header["withdrawal_id"]),
            "warehouse_id": int(header["warehouse_id"]),
        },
    ).fetchall()
    return {
        "withdrawal_id": str(header["withdrawal_id"]),
        "client_request_id": header["client_request_id"],
        "withdrawn_by": header["withdrawn_by"],
        "withdrawn_at": _iso(header["withdrawn_at"]),
        "reason": header["reason"],
        "released_daily_need_ids": list(
            header["released_daily_need_ids"] or []
        ),
        "items": [_withdrawal_item_payload(row) for row in items],
    }


def _ensure_order_not_withdrawn(
    db, *, order_id: str, warehouse_id: int
) -> None:
    row = db.execute(
        text(
            """
            SELECT withdrawal_id
              FROM shipyard_prewarehouse_outbound_withdrawals
             WHERE order_id = :order_id
               AND warehouse_id = :warehouse_id
             LIMIT 1
            """
        ),
        {"order_id": order_id, "warehouse_id": warehouse_id},
    ).fetchone()
    if row is not None:
        raise _conflict(
            "ORDER_WITHDRAWN",
            "已撤回的出库单不能再执行写操作",
            withdrawal_id=str(row.withdrawal_id),
        )


def _build_order_detail(
    db,
    *,
    order_id: str,
    daily_needs: list[dict[str, Any]] | None = None,
) -> dict[str, Any] | None:
    order = _fetch_order_row(db, order_id=order_id)
    if order is None:
        return None
    if daily_needs is None:
        daily_needs = _fetch_daily_needs_for_orders(db, order_ids=[order_id]).get(
            order_id, []
        )
    withdrawal = _fetch_withdrawal(db, order_id=order_id)
    line_rows = db.execute(
        text(
            """
            SELECT line_id, order_id, warehouse_id, line_no, ship_no,
                   pallet_no, material_spec, requested_quantity,
                   fulfilled_quantity, status
              FROM shipyard_prewarehouse_outbound_order_lines
             WHERE order_id = :order_id
             ORDER BY line_no ASC, line_id ASC
            """
        ),
        {"order_id": order_id},
    ).fetchall()
    confirmation_rows = db.execute(
        text(
            """
            SELECT record_id, order_id, line_id, warehouse_id,
                   client_request_id, mode, created_by, created_at
              FROM shipyard_prewarehouse_outbound_confirmations
             WHERE order_id = :order_id
             ORDER BY created_at ASC, record_id ASC
            """
        ),
        {"order_id": order_id},
    ).fetchall()
    allocation_rows = db.execute(
        text(
            """
            SELECT allocation_id, record_id, order_id, line_id, warehouse_id,
                   object_type, ship_no, pallet_no, drawing_no, item_name,
                   delivery_note_no, material_spec, quantity,
                   source_locations
              FROM shipyard_prewarehouse_outbound_allocations
             WHERE order_id = :order_id
            """
        ),
        {"order_id": order_id},
    ).fetchall()
    photo_rows = db.execute(
        text(
            """
            SELECT photo_id, order_id, record_id, file_name, content_type,
                   file_size, uploaded_by, created_at
              FROM shipyard_prewarehouse_outbound_label_photos
             WHERE order_id = :order_id
             ORDER BY created_at ASC, photo_id ASC
            """
        ),
        {"order_id": order_id},
    ).fetchall()
    loading_rows = _fetch_loading_rows(db, order_id=order_id)
    loading_history = [
        _loading_history_payload(row) for row in loading_rows
    ]
    live_loading = next(
        (row for row in loading_rows if row.voided_at is None),
        None,
    )
    logistics_rows = _fetch_logistics_rows(db, order_id=order_id)
    logistics_history: dict[str, list[dict[str, Any]]] = {
        stage: [] for stage in _LOGISTICS_STAGES
    }
    live_logistics: dict[str, dict[str, Any]] = {}
    for row in logistics_rows:
        item = _logistics_payload(row)
        logistics_history[row.stage].append(item)
        if row.voided_at is None:
            live_logistics[row.stage] = item
    logistics_status = derive_prewarehouse_outbound_logistics_status(
        has_live_loading=live_loading is not None,
        live_stages=live_logistics.keys(),
    )

    allocations_by_confirmation: dict[str, list[dict[str, Any]]] = {}
    allocation_payloads: list[dict[str, Any]] = []
    for row in allocation_rows:
        payload = _allocation_payload(row)
        allocations_by_confirmation.setdefault(str(row.record_id), []).append(
            payload
        )
        allocation_payloads.append(payload)

    def allocation_sort_key(payload: dict[str, Any]) -> tuple[Any, ...]:
        return (
            _OBJECT_TYPE_ORDER[payload["object_type"]],
            payload["object_type"],
            payload["ship_no"],
            payload["pallet_no"] or "",
            payload["drawing_no"] or "",
            payload["item_name"] or "",
            payload["delivery_note_no"] or "",
            payload["material_spec"] is not None,
            payload["material_spec"] or "",
            payload["allocation_id"],
        )

    for rows in allocations_by_confirmation.values():
        rows.sort(key=allocation_sort_key)
    allocation_payloads.sort(key=allocation_sort_key)

    photo_payloads = [_photo_metadata(row) for row in photo_rows]
    photos_by_confirmation: dict[str, list[dict[str, Any]]] = {}
    for photo in photo_payloads:
        if photo["record_id"] is not None:
            photos_by_confirmation.setdefault(photo["record_id"], []).append(
                photo
            )

    confirmations: list[dict[str, Any]] = []
    confirmations_by_line: dict[str, list[dict[str, Any]]] = {}
    for row in confirmation_rows:
        confirmation = {
            "record_id": str(row.record_id),
            "order_id": str(row.order_id),
            "line_id": str(row.line_id),
            "mode": row.mode,
            "client_request_id": row.client_request_id,
            "created_by": row.created_by,
            "created_at": _iso(row.created_at),
            "allocations": allocations_by_confirmation.get(
                str(row.record_id), []
            ),
            "photos": photos_by_confirmation.get(str(row.record_id), []),
        }
        confirmations.append(confirmation)
        confirmations_by_line.setdefault(str(row.line_id), []).append(
            confirmation
        )

    line_payloads: list[dict[str, Any]] = []
    requested_total = Decimal("0")
    fulfilled_total = Decimal("0")
    remaining_total = Decimal("0")
    for row in line_rows:
        payload = _line_payload(row)
        line_id = str(row.line_id)
        line_confirmations = confirmations_by_line.get(line_id, [])
        payload["confirmations"] = line_confirmations
        payload["allocations"] = [
            allocation
            for confirmation in line_confirmations
            for allocation in confirmation["allocations"]
        ]
        line_payloads.append(payload)
        requested_total += Decimal(payload["requested_quantity"])
        fulfilled_total += Decimal(payload["fulfilled_quantity"])
        remaining_total += Decimal(payload["remaining_quantity"])

    return {
        "order_id": str(order.order_id),
        "warehouse_id": int(order.warehouse_id),
        "source_document_no": order.source_document_no,
        "origin_type": order.origin_type,
        "status": order.status,
        "loading_status": "LOADED" if live_loading is not None else "NOT_LOADED",
        "loading": (
            _loading_payload(live_loading) if live_loading is not None else None
        ),
        "loading_history": loading_history,
        "logistics_status": logistics_status,
        "shipment_status": (
            "SHIPPED" if "SHIPPED" in live_logistics else "NOT_SHIPPED"
        ),
        "shipment": live_logistics.get("SHIPPED"),
        "shipment_history": logistics_history["SHIPPED"],
        "handover_status": (
            "HANDED_OVER"
            if "HANDED_OVER" in live_logistics
            else "NOT_HANDED_OVER"
        ),
        "handover": live_logistics.get("HANDED_OVER"),
        "handover_history": logistics_history["HANDED_OVER"],
        "signoff_status": (
            "SIGNED" if "SIGNED" in live_logistics else "NOT_SIGNED"
        ),
        "signoff": live_logistics.get("SIGNED"),
        "signoff_history": logistics_history["SIGNED"],
        "requested_quantity_total": _decimal_text(requested_total),
        "fulfilled_quantity_total": _decimal_text(fulfilled_total),
        "remaining_quantity_total": _decimal_text(remaining_total),
        "created_by": order.created_by,
        "created_at": _iso(order.created_at),
        "lines": line_payloads,
        "confirmations": confirmations,
        "allocations": allocation_payloads,
        "photos": photo_payloads,
        "daily_needs": daily_needs,
        "daily_need_count": len(daily_needs),
        "withdrawn": withdrawal is not None,
        "withdrawn_at": (
            withdrawal["withdrawn_at"] if withdrawal is not None else None
        ),
        "withdrawn_by": (
            withdrawal["withdrawn_by"] if withdrawal is not None else None
        ),
        "withdraw_reason": (
            withdrawal["reason"] if withdrawal is not None else None
        ),
        "withdrawal": withdrawal,
    }


def _load_linkable_daily_needs(
    db,
    *,
    warehouse_id: int,
    need_ids: list[str],
    lines: list[dict[str, Any]],
):
    """Lock and validate every requested daily need before any order write.

    Missing, cross-warehouse and otherwise unusable needs intentionally share
    one conflict shape, so callers cannot probe other warehouses' UUIDs.
    """

    params: dict[str, Any] = {"warehouse_id": warehouse_id}
    placeholders: list[str] = []
    for index, need_id in enumerate(need_ids):
        name = f"need_id_{index}"
        placeholders.append(f":{name}")
        params[name] = need_id
    in_clause = ", ".join(placeholders)
    rows = db.execute(
        text(
            f"""
            SELECT need_id, warehouse_id, ship_no, pallet_no, application_status
              FROM shipyard_prewarehouse_daily_needs
             WHERE need_id IN ({in_clause})
               AND warehouse_id = :warehouse_id
             ORDER BY need_id ASC
               FOR UPDATE
            """  # noqa: S608 - placeholders only, values are bound
        ),
        params,
    ).mappings().all()
    if len(rows) != len(need_ids):
        raise _conflict(
            "DAILY_NEED_UNAVAILABLE",
            "所选日需不存在、不属于当前仓库或不可用",
        )
    for row in rows:
        if row["application_status"] != "APPROVED":
            raise _conflict(
                "DAILY_NEED_NOT_APPROVED",
                "只能关联已审批通过的日需",
                need_id=str(row["need_id"]),
            )
    linked = db.execute(
        text(
            f"""
            SELECT need_id
              FROM shipyard_prewarehouse_daily_need_outbound_links
             WHERE need_id IN ({in_clause})
             ORDER BY need_id ASC
            """  # noqa: S608 - placeholders only, values are bound
        ),
        {f"need_id_{index}": need_id for index, need_id in enumerate(need_ids)},
    ).fetchall()
    if linked:
        raise _conflict(
            "DAILY_NEED_ALREADY_LINKED",
            "日需已关联其他出库单，不能重复关联",
            need_id=str(linked[0].need_id),
        )
    need_pairs = {(row["ship_no"], row["pallet_no"]) for row in rows}
    line_pairs = {(line["ship_no"], line["pallet_no"]) for line in lines}
    if line_pairs != need_pairs:
        raise _field_error(
            "lines",
            "lines 的船号/托盘号必须与所链接日需一致：每条日需至少一行，且不得夹带其他托盘或货物",
        )
    by_id = {str(row["need_id"]): row for row in rows}
    return [by_id[need_id] for need_id in need_ids]


def create_prewarehouse_outbound_order(
    db,
    *,
    payload: Any,
    created_by: str,
) -> dict[str, Any]:
    normalized = _normalize_create_payload(payload)
    warehouse_id = normalized["warehouse_id"]
    daily_need_ids = normalized["daily_need_ids"]
    origin_type = "DAILY_DELIVERY" if daily_need_ids else "PICKUP"
    try:
        exists = db.execute(
            text(
                "SELECT 1 FROM warehouses WHERE warehouse_id = :warehouse_id"
            ),
            {"warehouse_id": warehouse_id},
        ).fetchone()
        if exists is None:
            raise PreWarehouseOutboundNotFoundError("仓库不存在")
        linked_needs = (
            _load_linkable_daily_needs(
                db,
                warehouse_id=warehouse_id,
                need_ids=daily_need_ids,
                lines=normalized["lines"],
            )
            if daily_need_ids
            else []
        )
        order_row = db.execute(
            text(
                """
                INSERT INTO shipyard_prewarehouse_outbound_orders
                    (warehouse_id, source_document_no, status, origin_type,
                     created_by)
                VALUES
                    (:warehouse_id, :source_document_no, 'PENDING',
                     :origin_type, :created_by)
                RETURNING order_id
                """
            ),
            {
                "warehouse_id": warehouse_id,
                "source_document_no": normalized["source_document_no"],
                "origin_type": origin_type,
                "created_by": created_by,
            },
        ).fetchone()
        if order_row is None:
            raise RuntimeError("新出库单插入后未返回 order_id")
        order_id = str(order_row.order_id)
        line_details = []
        for line_no, line in enumerate(normalized["lines"], start=1):
            line_row = db.execute(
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
                    "ship_no": line["ship_no"],
                    "pallet_no": line["pallet_no"],
                    "material_spec": line["material_spec"],
                    "requested_quantity": line["requested_quantity"],
                },
            ).fetchone()
            if line_row is None:
                raise RuntimeError("新出库行插入后未返回 line_id")
            line_details.append(
                {
                    "line_id": str(line_row.line_id),
                    "line_no": line_no,
                    "ship_no": line["ship_no"],
                    "pallet_no": line["pallet_no"],
                    "material_spec": line["material_spec"],
                    "requested_quantity": _decimal_text(
                        line["requested_quantity"]
                    ),
                }
            )
        for need in linked_needs:
            db.execute(
                text(
                    """
                    INSERT INTO shipyard_prewarehouse_daily_need_outbound_links
                        (need_id, order_id, warehouse_id, created_by)
                    VALUES
                        (:need_id, :order_id, :warehouse_id, :created_by)
                    """
                ),
                {
                    "need_id": str(need["need_id"]),
                    "order_id": order_id,
                    "warehouse_id": warehouse_id,
                    "created_by": created_by,
                },
            )
        write_audit_log(
            db,
            action_type=ACTION_OUTBOUND_ORDER_CREATED,
            entity_type="shipyard_prewarehouse_outbound_order",
            entity_id=0,
            user_id=created_by,
            warehouse_id=warehouse_id,
            details={
                "order_id": order_id,
                "warehouse_id": warehouse_id,
                "source_document_no": normalized["source_document_no"],
                "origin_type": origin_type,
                "daily_need_ids": daily_need_ids,
                "status": "PENDING",
                "created_by": created_by,
                "lines": line_details,
            },
        )
        detail = _build_order_detail(db, order_id=order_id)
        if detail is None:
            raise RuntimeError("新出库单创建后无法读取详情")
        db.commit()
        return detail
    except IntegrityError:
        db.rollback()
        raise
    except Exception:
        db.rollback()
        raise


def list_prewarehouse_outbound_orders(
    db,
    *,
    warehouse_id: int,
    status: str | None = None,
    origin_type: str | None = None,
    limit: int = 50,
    offset: int = 0,
) -> dict[str, Any]:
    if status is not None and status not in _ORDER_STATUSES:
        raise _field_error("status", "status 必须是 PENDING/PARTIAL/COMPLETED")
    if origin_type is not None and origin_type not in _ORIGIN_TYPES:
        raise _field_error(
            "origin_type", "origin_type 必须是 PICKUP 或 DAILY_DELIVERY"
        )
    where = "WHERE warehouse_id = :warehouse_id"
    params: dict[str, Any] = {"warehouse_id": warehouse_id}
    if status is not None:
        where += " AND status = :status"
        params["status"] = status
    if origin_type is not None:
        where += " AND origin_type = :origin_type"
        params["origin_type"] = origin_type
    total_row = db.execute(
        text(
            f"SELECT COUNT(*) AS total FROM shipyard_prewarehouse_outbound_orders {where}"
        ),
        params,
    ).fetchone()
    rows = db.execute(
        text(
            f"""
            SELECT order_id
              FROM shipyard_prewarehouse_outbound_orders
              {where}
             ORDER BY created_at DESC, order_id DESC
             LIMIT :limit OFFSET :offset
            """
        ),
        {**params, "limit": limit, "offset": offset},
    ).fetchall()
    order_ids = [str(row.order_id) for row in rows]
    daily_needs_by_order = _fetch_daily_needs_for_orders(db, order_ids=order_ids)
    orders: list[dict[str, Any]] = []
    for row in rows:
        order_id = str(row.order_id)
        detail = _build_order_detail(
            db,
            order_id=order_id,
            daily_needs=daily_needs_by_order.get(order_id, []),
        )
        if detail is None:
            raise RuntimeError("出库单分页列表读取详情失败")
        # Lists carry the header and every line summary. The full
        # confirmation/photo trail remains available on the detail endpoint.
        detail.pop("confirmations", None)
        detail.pop("allocations", None)
        detail.pop("photos", None)
        for line in detail["lines"]:
            line.pop("confirmations", None)
            line.pop("allocations", None)
        orders.append(detail)
    return {
        "warehouse_id": warehouse_id,
        "orders": orders,
        "total": int(total_row.total) if total_row is not None else 0,
        "limit": limit,
        "offset": offset,
    }


def get_prewarehouse_outbound_order_warehouse_id(
    db, *, order_id: str
) -> int | None:
    row = db.execute(
        text(
            """
            SELECT warehouse_id
              FROM shipyard_prewarehouse_outbound_orders
             WHERE order_id = :order_id
            """
        ),
        {"order_id": order_id},
    ).fetchone()
    return int(row.warehouse_id) if row is not None else None


def get_prewarehouse_outbound_order(
    db, *, order_id: str
) -> dict[str, Any] | None:
    return _build_order_detail(db, order_id=order_id)


def _find_pallet_object(
    objects: list[dict[str, Any]],
    *,
    ship_no: str,
    pallet_no: str | None,
) -> dict[str, Any] | None:
    valid_pallet_no = _valid_key(pallet_no)
    if valid_pallet_no is None:
        return None
    for obj in objects:
        if (
            obj["object_type"] == "PALLET"
            and obj["ship_no"] == ship_no
            and obj["pallet_no"] == valid_pallet_no
        ):
            return obj
    return None


def _spec_sort_key(spec: dict[str, Any]) -> tuple[Any, ...]:
    return (spec["material_spec"] is not None, spec["material_spec"] or "")


def _candidate_bucket(
    *,
    obj: dict[str, Any],
    spec: dict[str, Any],
) -> dict[str, Any]:
    return {
        "object_id": obj["object_id"],
        "object_type": obj["object_type"],
        "ship_no": obj["ship_no"],
        "pallet_no": obj["pallet_no"] if obj["object_type"] == "PALLET" else None,
        "drawing_no": (
            obj["drawing_no"] if obj["object_type"] == "DRAWING" else None
        ),
        "item_name": (
            obj["item_name"] if obj["object_type"] == "MANUAL" else None
        ),
        "material_spec": spec["material_spec"],
        "actual_quantity": spec["actual_quantity"],
        "outbound_quantity": spec["outbound_quantity"],
        "remaining_quantity": spec["remaining_quantity"],
    }


def _candidate_sort_key(candidate: dict[str, Any]) -> tuple[Any, ...]:
    return (
        _OBJECT_TYPE_ORDER[candidate["object_type"]],
        candidate["object_id"],
        candidate["material_spec"] is not None,
        candidate["material_spec"] or "",
    )


def get_prewarehouse_outbound_line_candidates(
    db,
    *,
    order_id: str,
    line_id: str,
) -> dict[str, Any]:
    order = _fetch_order_row(db, order_id=order_id)
    if order is None:
        raise PreWarehouseOutboundNotFoundError("新出库单不存在")
    line = db.execute(
        text(
            """
            SELECT line_id, order_id, warehouse_id, line_no, ship_no,
                   pallet_no, material_spec, requested_quantity,
                   fulfilled_quantity, status
              FROM shipyard_prewarehouse_outbound_order_lines
             WHERE order_id = :order_id AND line_id = :line_id
            """
        ),
        {"order_id": order_id, "line_id": line_id},
    ).fetchone()
    if line is None:
        raise PreWarehouseOutboundLineNotFoundError("新出库行不存在或不属于该单")

    warehouse_id = int(order.warehouse_id)
    objects = _load_objects(db, warehouse_id=warehouse_id)
    line_summary = _line_payload(line)
    pallet = _find_pallet_object(
        objects,
        ship_no=line.ship_no,
        pallet_no=line.pallet_no,
    )
    if pallet is not None:
        specifications = [
            {
                "material_spec": spec["material_spec"],
                "actual_quantity": spec["actual_quantity"],
                "outbound_quantity": spec["outbound_quantity"],
                "remaining_quantity": spec["remaining_quantity"],
                "stock_status": spec["stock_status"],
            }
            for spec in sorted(pallet["specifications"], key=_spec_sort_key)
        ]
        available = sum(
            (Decimal(spec["remaining_quantity"]) for spec in specifications),
            Decimal("0"),
        )
        return {
            "order_id": order_id,
            "line_id": line_id,
            "mode": "PALLET",
            "object_id": pallet["object_id"],
            "object_type": "PALLET",
            "ship_no": pallet["ship_no"],
            "pallet_no": pallet["pallet_no"],
            "specifications": specifications,
            "available_quantity": _decimal_text(available),
            "line": line_summary,
        }

    candidates: list[dict[str, Any]] = []
    if line.material_spec is not None:
        for obj in objects:
            if obj["ship_no"] != line.ship_no:
                continue
            for spec in obj["specifications"]:
                if spec["material_spec"] != line.material_spec:
                    continue
                if Decimal(spec["remaining_quantity"]) <= 0:
                    continue
                candidates.append(_candidate_bucket(obj=obj, spec=spec))
    candidates.sort(key=_candidate_sort_key)
    return {
        "order_id": order_id,
        "line_id": line_id,
        "mode": "SPEC",
        "candidates": candidates,
        "line": line_summary,
    }


def _normalize_confirmation_payload(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise _field_error("body", "请求体必须是 JSON 对象")
    _reject_unknown_fields(payload, _CONFIRM_FIELDS)
    client_request_id = _required_text(
        payload.get("client_request_id"),
        field="client_request_id",
        max_length=_MAX_IDEMPOTENCY_KEY_LENGTH,
    )
    mode = payload.get("mode")
    if not isinstance(mode, str) or mode not in _MODES:
        raise _field_error("mode", "mode 必须是 PALLET 或 SPEC")
    raw_photo_ids = payload.get("label_photo_ids")
    if not isinstance(raw_photo_ids, list) or not raw_photo_ids:
        raise _field_error(
            "label_photo_ids", "label_photo_ids 必须是至少一张照片的数组"
        )
    photo_ids: list[str] = []
    seen_photo_ids: set[str] = set()
    for index, raw_photo_id in enumerate(raw_photo_ids):
        photo_id = _canonical_uuid(
            raw_photo_id, field=f"label_photo_ids[{index}]"
        )
        if photo_id in seen_photo_ids:
            raise _field_error(
                f"label_photo_ids[{index}]", "label_photo_ids 不得重复"
            )
        seen_photo_ids.add(photo_id)
        photo_ids.append(photo_id)

    allocations: list[dict[str, Any]] = []
    if mode == "PALLET":
        if "allocations" in payload:
            raise _field_error("allocations", "PALLET 确认不得给 allocations")
    else:
        raw_allocations = payload.get("allocations")
        if not isinstance(raw_allocations, list) or not raw_allocations:
            raise _field_error("allocations", "SPEC 确认必须给出非空 allocations")
        seen_buckets: set[tuple[str, str | None]] = set()
        for index, raw_allocation in enumerate(raw_allocations):
            prefix = f"allocations[{index}]."
            if not isinstance(raw_allocation, dict):
                raise _field_error(f"allocations[{index}]", "分配项必须是 JSON 对象")
            _reject_unknown_fields(
                raw_allocation, _ALLOCATION_INPUT_FIELDS, prefix=prefix
            )
            object_id = _canonical_object_id(raw_allocation.get("object_id"))
            if object_id is None:
                raise _field_error(
                    f"{prefix}object_id", f"{prefix}object_id 格式不合法"
                )
            material_spec = _optional_text(
                raw_allocation.get("material_spec"),
                field=f"{prefix}material_spec",
                max_length=500,
            )
            quantity = _parse_positive_quantity(
                raw_allocation.get("quantity"),
                field=f"{prefix}quantity",
            )
            bucket_key = (object_id, material_spec)
            if bucket_key in seen_buckets:
                raise _field_error(
                    f"allocations[{index}]", "同一 object_id×material_spec 不得重复"
                )
            seen_buckets.add(bucket_key)
            allocations.append(
                {
                    "object_id": object_id,
                    "material_spec": material_spec,
                    "quantity": quantity,
                }
            )
    return {
        "client_request_id": client_request_id,
        "mode": mode,
        "label_photo_ids": photo_ids,
        "allocations": allocations,
    }


def _confirmation_fingerprint(
    *,
    order_id: str,
    line_id: str,
    normalized: dict[str, Any],
) -> str:
    canonical = {
        "version": 1,
        "order_id": order_id,
        "line_id": line_id,
        "mode": normalized["mode"],
        "label_photo_ids": sorted(normalized["label_photo_ids"]),
        "allocations": sorted(
            (
                {
                    "object_id": item["object_id"],
                    "material_spec": item["material_spec"],
                    "quantity": _canonical_decimal(item["quantity"]),
                }
                for item in normalized["allocations"]
            ),
            key=lambda item: (
                item["object_id"],
                item["material_spec"] is not None,
                item["material_spec"] or "",
                item["quantity"],
            ),
        ),
    }
    encoded = json.dumps(
        canonical, ensure_ascii=False, sort_keys=True, separators=(",", ":")
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _normalize_loading_payload(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise _field_error("body", "请求体必须是 JSON 对象")
    _reject_unknown_fields(payload, _LOADING_FIELDS)
    return {
        "client_request_id": _required_text(
            payload.get("client_request_id"),
            field="client_request_id",
            max_length=_MAX_IDEMPOTENCY_KEY_LENGTH,
        ),
        "notes": _optional_text(
            payload.get("notes"),
            field="notes",
            max_length=500,
        ),
    }


def _normalize_unload_payload(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise _field_error("body", "请求体必须是 JSON 对象")
    _reject_unknown_fields(payload, _UNLOAD_FIELDS)
    return {
        "reason": _required_text(
            payload.get("reason"),
            field="reason",
            max_length=500,
        ),
    }


def _normalize_withdraw_payload(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise _field_error("body", "请求体必须是 JSON 对象")
    _reject_unknown_fields(payload, _WITHDRAW_FIELDS)
    normalized = {
        "client_request_id": _required_text(
            payload.get("client_request_id"),
            field="client_request_id",
            max_length=_MAX_IDEMPOTENCY_KEY_LENGTH,
        ),
        "reason": _required_text(
            payload.get("reason"),
            field="reason",
            max_length=500,
        ),
        "targets": [],
    }
    raw_targets = payload.get("targets", [])
    if not isinstance(raw_targets, list):
        raise _field_error("targets", "targets 必须是数组")
    seen: set[str] = set()
    for index, raw_target in enumerate(raw_targets):
        prefix = f"targets[{index}]"
        if not isinstance(raw_target, dict):
            raise _field_error(prefix, "target 必须是对象")
        unknown = sorted(set(raw_target) - _WITHDRAW_TARGET_FIELDS)
        if unknown:
            name = f"{prefix}.{unknown[0]}"
            raise _field_error(name, f"不接受的字段：{name}")
        object_id = raw_target.get("object_id")
        if (
            not isinstance(object_id, str)
            or _canonical_object_id(object_id) is None
        ):
            raise _field_error(
                f"{prefix}.object_id",
                "object_id 必须是规范库存对象 ID",
            )
        if object_id in seen:
            raise _field_error(
                f"{prefix}.object_id", "targets 中 object_id 不能重复"
            )
        seen.add(object_id)
        normalized["targets"].append(
            {
                "object_id": object_id,
                "to_location": _required_text(
                    raw_target.get("to_location"),
                    field=f"{prefix}.to_location",
                    max_length=255,
                ),
            }
        )
    return normalized


def _withdraw_fingerprint(
    *,
    order_id: str,
    normalized: dict[str, Any],
) -> str:
    canonical = {
        "version": 1,
        "order_id": order_id,
        "reason": normalized["reason"],
        "targets": sorted(
            (
                {
                    "object_id": target["object_id"],
                    "to_location": target["to_location"],
                }
                for target in normalized["targets"]
            ),
            key=lambda target: target["object_id"],
        ),
    }
    encoded = json.dumps(
        canonical, ensure_ascii=False, sort_keys=True, separators=(",", ":")
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _loading_fingerprint(
    *,
    order_id: str,
    normalized: dict[str, Any],
) -> str:
    canonical = {
        "version": 1,
        "order_id": order_id,
        "notes": normalized["notes"],
    }
    encoded = json.dumps(
        canonical, ensure_ascii=False, sort_keys=True, separators=(",", ":")
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _normalize_logistics_payload(stage: str, payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise _field_error("body", "请求体必须是 JSON 对象")
    _reject_unknown_fields(payload, _LOGISTICS_FIELDS[stage])
    normalized = {
        "client_request_id": _required_text(
            payload.get("client_request_id"),
            field="client_request_id",
            max_length=_MAX_IDEMPOTENCY_KEY_LENGTH,
        ),
        "counterparty": None,
        "notes": _optional_text(
            payload.get("notes"),
            field="notes",
            max_length=500,
        ),
    }
    if stage != "SHIPPED":
        normalized["counterparty"] = _required_text(
            payload.get("counterparty"),
            field="counterparty",
            max_length=100,
        )
    return normalized


def _normalize_logistics_void_payload(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise _field_error("body", "请求体必须是 JSON 对象")
    _reject_unknown_fields(payload, _UNLOAD_FIELDS)
    return {
        "reason": _required_text(
            payload.get("reason"),
            field="reason",
            max_length=500,
        ),
    }


def _logistics_fingerprint(
    *,
    order_id: str,
    stage: str,
    normalized: dict[str, Any],
) -> str:
    canonical = {
        "version": 1,
        "order_id": order_id,
        "stage": stage,
        "counterparty": normalized["counterparty"],
        "notes": normalized["notes"],
    }
    encoded = json.dumps(
        canonical, ensure_ascii=False, sort_keys=True, separators=(",", ":")
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _delivery_note_for_object(obj: dict[str, Any]) -> str | None:
    if obj["object_type"] == "PALLET":
        return None
    notes = {receipt.delivery_note_no for receipt in obj["_receipts"]}
    if len(notes) != 1:
        raise RuntimeError("DRAWING/MANUAL 对象的送货单归属不唯一")
    return next(iter(notes))


def _allocation_from_object(
    *,
    obj: dict[str, Any],
    material_spec: str | None,
    quantity: Decimal,
) -> dict[str, Any]:
    return {
        "object_id": obj["object_id"],
        "object_type": obj["object_type"],
        "ship_no": obj["ship_no"],
        "pallet_no": obj["pallet_no"] if obj["object_type"] == "PALLET" else None,
        "drawing_no": obj["drawing_no"] if obj["object_type"] == "DRAWING" else None,
        "item_name": obj["item_name"] if obj["object_type"] == "MANUAL" else None,
        "delivery_note_no": _delivery_note_for_object(obj),
        "material_spec": material_spec,
        "quantity": quantity,
        "source_locations": sorted(
            {
                location
                for location in obj.get("actual_storage_locations", [])
                if isinstance(location, str) and location
            }
        ),
    }


def _lock_confirmation_photos(
    db,
    *,
    order_id: str,
    warehouse_id: int,
    photo_ids: list[str],
) -> None:
    for photo_id in sorted(photo_ids):
        row = db.execute(
            text(
                """
                SELECT photo_id, order_id, warehouse_id, record_id
                  FROM shipyard_prewarehouse_outbound_label_photos
                 WHERE photo_id = :photo_id
                 FOR UPDATE
                """
            ),
            {"photo_id": photo_id},
        ).fetchone()
        if (
            row is None
            or str(row.order_id) != order_id
            or int(row.warehouse_id) != int(warehouse_id)
            or row.record_id is not None
        ):
            raise _conflict(
                "PHOTO_UNAVAILABLE",
                "照片不存在、不属于本单，或已经绑定",
                photo_id=photo_id,
            )


def _insert_confirmation_allocations(
    db,
    *,
    record_id: str,
    order_id: str,
    line_id: str,
    warehouse_id: int,
    allocations: list[dict[str, Any]],
) -> None:
    for allocation in allocations:
        db.execute(
            text(
                """
                INSERT INTO shipyard_prewarehouse_outbound_allocations
                    (record_id, order_id, line_id, warehouse_id, object_type,
                     ship_no, pallet_no, drawing_no, item_name,
                     delivery_note_no, material_spec, quantity,
                     source_locations)
                VALUES
                    (:record_id, :order_id, :line_id, :warehouse_id,
                     :object_type, :ship_no, :pallet_no, :drawing_no,
                     :item_name, :delivery_note_no, :material_spec, :quantity,
                     CAST(:source_locations AS jsonb))
                """
            ),
            {
                "record_id": record_id,
                "order_id": order_id,
                "line_id": line_id,
                "warehouse_id": warehouse_id,
                "object_type": allocation["object_type"],
                "ship_no": allocation["ship_no"],
                "pallet_no": allocation["pallet_no"],
                "drawing_no": allocation["drawing_no"],
                "item_name": allocation["item_name"],
                "delivery_note_no": allocation["delivery_note_no"],
                "material_spec": allocation["material_spec"],
                "quantity": allocation["quantity"],
                "source_locations": json.dumps(
                    allocation["source_locations"],
                    ensure_ascii=False,
                    separators=(",", ":"),
                ),
            },
        )


def _bind_confirmation_photos(
    db,
    *,
    record_id: str,
    order_id: str,
    warehouse_id: int,
    photo_ids: list[str],
) -> None:
    for photo_id in sorted(photo_ids):
        result = db.execute(
            text(
                """
                UPDATE shipyard_prewarehouse_outbound_label_photos
                   SET record_id = :record_id
                 WHERE photo_id = :photo_id
                   AND order_id = :order_id
                   AND warehouse_id = :warehouse_id
                   AND record_id IS NULL
                """
            ),
            {
                "record_id": record_id,
                "photo_id": photo_id,
                "order_id": order_id,
                "warehouse_id": warehouse_id,
            },
        )
        if result.rowcount != 1:
            raise RuntimeError("出库照片绑定条件已失效，整条确认未提交")


def _line_status_for_total(
    *, requested: Decimal, fulfilled: Decimal
) -> str:
    if fulfilled <= 0:
        return "PENDING"
    if fulfilled >= requested:
        return "COMPLETED"
    return "PARTIAL"


def _refresh_order_statuses(
    db,
    *,
    order_id: str,
    line_id: str,
    warehouse_id: int,
) -> tuple[str, str, Decimal]:
    total_row = db.execute(
        text(
            """
            SELECT COALESCE(SUM(quantity), 0) AS fulfilled_quantity
              FROM shipyard_prewarehouse_outbound_allocations
             WHERE line_id = :line_id
            """
        ),
        {"line_id": line_id},
    ).fetchone()
    fulfilled = (
        Decimal(total_row.fulfilled_quantity) if total_row is not None else Decimal("0")
    )
    requested_row = db.execute(
        text(
            """
            SELECT requested_quantity
              FROM shipyard_prewarehouse_outbound_order_lines
             WHERE line_id = :line_id
            """
        ),
        {"line_id": line_id},
    ).fetchone()
    if requested_row is None:
        raise RuntimeError("确认后无法读取出库行需求")
    requested = Decimal(requested_row.requested_quantity)
    line_status = _line_status_for_total(
        requested=requested, fulfilled=fulfilled
    )
    updated_line = db.execute(
        text(
            """
            UPDATE shipyard_prewarehouse_outbound_order_lines
               SET fulfilled_quantity = :fulfilled_quantity,
                   status = :status
             WHERE line_id = :line_id
               AND order_id = :order_id
               AND warehouse_id = :warehouse_id
            RETURNING line_id
            """
        ),
        {
            "fulfilled_quantity": fulfilled,
            "status": line_status,
            "line_id": line_id,
            "order_id": order_id,
            "warehouse_id": warehouse_id,
        },
    ).fetchone()
    if updated_line is None:
        raise RuntimeError("确认后更新出库行状态失败")

    status_rows = db.execute(
        text(
            """
            SELECT status, fulfilled_quantity
              FROM shipyard_prewarehouse_outbound_order_lines
             WHERE order_id = :order_id
            """
        ),
        {"order_id": order_id},
    ).fetchall()
    if status_rows and all(row.status == "COMPLETED" for row in status_rows):
        order_status = "COMPLETED"
    elif any(Decimal(row.fulfilled_quantity) > 0 for row in status_rows):
        order_status = "PARTIAL"
    else:
        order_status = "PENDING"
    db.execute(
        text(
            """
            UPDATE shipyard_prewarehouse_outbound_orders
               SET status = :status
             WHERE order_id = :order_id
            """
        ),
        {"status": order_status, "order_id": order_id},
    )
    return line_status, order_status, fulfilled


def confirm_prewarehouse_outbound_line(
    db,
    *,
    order_id: str,
    line_id: str,
    payload: Any,
    created_by: str,
) -> tuple[dict[str, Any], bool]:
    """Confirm one line or replay the same warehouse-global idempotency key.

    Confirmation writers for one warehouse serialize on a transaction-scoped
    advisory lock. Balance and mode are re-read only after that lock is held,
    so two transactions cannot both spend the same remaining quantity.
    """

    try:
        order_probe = db.execute(
            text(
                """
                SELECT warehouse_id
                  FROM shipyard_prewarehouse_outbound_orders
                 WHERE order_id = :order_id
                """
            ),
            {"order_id": order_id},
        ).fetchone()
        if order_probe is None:
            raise PreWarehouseOutboundNotFoundError("新出库单不存在")
        warehouse_id = int(order_probe.warehouse_id)
        db.execute(
            text(
                "SELECT pg_advisory_xact_lock(:namespace, :warehouse_id)"
            ),
            {
                "namespace": _OUTBOUND_LOCK_NAMESPACE,
                "warehouse_id": warehouse_id,
            },
        )
        order = db.execute(
            text(
                """
                SELECT order_id, warehouse_id, status
                  FROM shipyard_prewarehouse_outbound_orders
                 WHERE order_id = :order_id
                 FOR UPDATE
                """
            ),
            {"order_id": order_id},
        ).fetchone()
        if order is None:
            raise PreWarehouseOutboundNotFoundError("新出库单不存在")
        _ensure_order_not_withdrawn(
            db, order_id=order_id, warehouse_id=int(order.warehouse_id)
        )
        line = db.execute(
            text(
                """
                SELECT line_id, order_id, warehouse_id, line_no, ship_no,
                       pallet_no, material_spec, requested_quantity,
                       fulfilled_quantity, status
                  FROM shipyard_prewarehouse_outbound_order_lines
                 WHERE order_id = :order_id AND line_id = :line_id
                 FOR UPDATE
                """
            ),
            {"order_id": order_id, "line_id": line_id},
        ).fetchone()
        if line is None:
            raise PreWarehouseOutboundLineNotFoundError(
                "新出库行不存在或不属于该单"
            )

        normalized = _normalize_confirmation_payload(payload)
        fingerprint = _confirmation_fingerprint(
            order_id=order_id,
            line_id=line_id,
            normalized=normalized,
        )
        existing = db.execute(
            text(
                """
                SELECT record_id, order_id, line_id, request_fingerprint
                  FROM shipyard_prewarehouse_outbound_confirmations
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
            existing_fingerprint = str(existing.request_fingerprint).strip()
            if (
                existing_fingerprint != fingerprint
                or str(existing.order_id) != order_id
                or str(existing.line_id) != line_id
            ):
                raise _conflict(
                    "IDEMPOTENCY_KEY_REUSED",
                    "同一 client_request_id 已用于不同的出库单、行或确认内容",
                )
            detail = _build_order_detail(db, order_id=order_id)
            if detail is None:
                raise RuntimeError("幂等重试无法读取原出库单")
            confirmation = next(
                (
                    item
                    for item in detail["confirmations"]
                    if item["record_id"] == str(existing.record_id)
                ),
                None,
            )
            if confirmation is None:
                raise RuntimeError("幂等重试无法读取原确认记录")
            detail["confirmation"] = confirmation
            db.commit()
            return detail, False

        if line.status == "COMPLETED":
            raise _conflict("LINE_COMPLETED", "该出库行已完成，不能重复确认")

        objects = _load_objects(db, warehouse_id=warehouse_id)
        pallet = _find_pallet_object(
            objects,
            ship_no=line.ship_no,
            pallet_no=line.pallet_no,
        )
        current_mode = "PALLET" if pallet is not None else "SPEC"
        if normalized["mode"] != current_mode:
            raise _conflict(
                "CANDIDATE_MODE_CHANGED",
                "候选模式已变化，请重新读取候选后再确认",
                expected_mode=current_mode,
                requested_mode=normalized["mode"],
            )

        requested = Decimal(line.requested_quantity)
        already_fulfilled = Decimal(line.fulfilled_quantity)
        demand_remaining = requested - already_fulfilled
        if demand_remaining < 0:
            demand_remaining = Decimal("0")

        allocations_to_insert: list[dict[str, Any]] = []
        if current_mode == "PALLET":
            if pallet is None:
                raise RuntimeError("PALLET 候选在锁定后消失")
            for spec in sorted(pallet["specifications"], key=_spec_sort_key):
                remaining = Decimal(spec["remaining_quantity"])
                if remaining <= 0:
                    continue
                allocations_to_insert.append(
                    _allocation_from_object(
                        obj=pallet,
                        material_spec=spec["material_spec"],
                        quantity=remaining,
                    )
                )
            if not allocations_to_insert:
                raise _conflict(
                    "PALLET_EXHAUSTED",
                    "该托盘当前已无剩余可出数量",
                )
        else:
            candidate_map: dict[tuple[str, str | None], dict[str, Any]] = {}
            if line.material_spec is not None:
                for obj in objects:
                    if obj["ship_no"] != line.ship_no:
                        continue
                    for spec in obj["specifications"]:
                        if spec["material_spec"] != line.material_spec:
                            continue
                        if Decimal(spec["remaining_quantity"]) <= 0:
                            continue
                        candidate_map[(obj["object_id"], spec["material_spec"])] = {
                            "obj": obj,
                            "spec": spec,
                        }
            total_to_allocate = Decimal("0")
            for index, allocation in enumerate(normalized["allocations"]):
                key = (allocation["object_id"], allocation["material_spec"])
                found = candidate_map.get(key)
                if found is None:
                    raise _conflict(
                        "NOT_A_CANDIDATE",
                        "分配项未命中本行当前 SPEC 候选",
                        allocation_index=index,
                        object_id=allocation["object_id"],
                    )
                remaining = Decimal(found["spec"]["remaining_quantity"])
                if allocation["quantity"] > remaining:
                    raise _conflict(
                        "INSUFFICIENT_STOCK",
                        "分配数量超过该候选对象×规格的当前剩余",
                        allocation_index=index,
                        object_id=allocation["object_id"],
                    )
                total_to_allocate += allocation["quantity"]
                allocations_to_insert.append(
                    _allocation_from_object(
                        obj=found["obj"],
                        material_spec=allocation["material_spec"],
                        quantity=allocation["quantity"],
                    )
                )
            if total_to_allocate > demand_remaining:
                raise _conflict(
                    "DEMAND_EXCEEDED",
                    "本次分配合计超过该行需求剩余",
                )

        _lock_confirmation_photos(
            db,
            order_id=order_id,
            warehouse_id=warehouse_id,
            photo_ids=normalized["label_photo_ids"],
        )
        confirmation_row = db.execute(
            text(
                """
                INSERT INTO shipyard_prewarehouse_outbound_confirmations
                    (order_id, line_id, warehouse_id, client_request_id,
                     request_fingerprint, mode, created_by)
                VALUES
                    (:order_id, :line_id, :warehouse_id, :client_request_id,
                     :request_fingerprint, :mode, :created_by)
                RETURNING record_id
                """
            ),
            {
                "order_id": order_id,
                "line_id": line_id,
                "warehouse_id": warehouse_id,
                "client_request_id": normalized["client_request_id"],
                "request_fingerprint": fingerprint,
                "mode": normalized["mode"],
                "created_by": created_by,
            },
        ).fetchone()
        if confirmation_row is None:
            raise RuntimeError("出库确认插入后未返回 record_id")
        record_id = str(confirmation_row.record_id)
        _insert_confirmation_allocations(
            db,
            record_id=record_id,
            order_id=order_id,
            line_id=line_id,
            warehouse_id=warehouse_id,
            allocations=allocations_to_insert,
        )
        _bind_confirmation_photos(
            db,
            record_id=record_id,
            order_id=order_id,
            warehouse_id=warehouse_id,
            photo_ids=normalized["label_photo_ids"],
        )
        line_status, order_status, fulfilled = _refresh_order_statuses(
            db,
            order_id=order_id,
            line_id=line_id,
            warehouse_id=warehouse_id,
        )
        write_audit_log(
            db,
            action_type=ACTION_OUTBOUND_CONFIRMED,
            entity_type="shipyard_prewarehouse_outbound_confirmation",
            entity_id=0,
            user_id=created_by,
            warehouse_id=warehouse_id,
            details={
                "record_id": record_id,
                "order_id": order_id,
                "line_id": line_id,
                "mode": normalized["mode"],
                "created_by": created_by,
                "client_request_id": normalized["client_request_id"],
                "allocations": [
                    {
                        "object_id": allocation["object_id"],
                        "object_type": allocation["object_type"],
                        "material_spec": allocation["material_spec"],
                        "quantity": _decimal_text(allocation["quantity"]),
                        "ship_no": allocation["ship_no"],
                        "pallet_no": allocation["pallet_no"],
                        "drawing_no": allocation["drawing_no"],
                        "item_name": allocation["item_name"],
                        "delivery_note_no": allocation["delivery_note_no"],
                        "source_locations": allocation["source_locations"],
                    }
                    for allocation in allocations_to_insert
                ],
                "label_photo_ids": sorted(normalized["label_photo_ids"]),
                "line_fulfilled_quantity": _decimal_text(fulfilled),
                "line_status": line_status,
                "order_status": order_status,
            },
        )
        detail = _build_order_detail(db, order_id=order_id)
        if detail is None:
            raise RuntimeError("出库确认后无法读取新单详情")
        confirmation = next(
            (
                item
                for item in detail["confirmations"]
                if item["record_id"] == record_id
            ),
            None,
        )
        if confirmation is None:
            raise RuntimeError("出库确认后无法读取确认记录")
        detail["confirmation"] = confirmation
        db.commit()
        return detail, True
    except IntegrityError as exc:
        db.rollback()
        constraint = _conflict_constraint(exc)
        if constraint == "uq_spwout_conf_idempotency":
            raise _conflict(
                "IDEMPOTENCY_KEY_REUSED",
                "该 client_request_id 已被并发确认使用",
            ) from exc
        raise
    except Exception:
        db.rollback()
        raise


def load_prewarehouse_outbound_order(
    db,
    *,
    order_id: str,
    payload: Any,
    loaded_by: str,
) -> tuple[dict[str, Any], bool]:
    """Load one whole COMPLETED order, or replay an earlier loading key.

    The order row lock serializes loading/unloading and every other loading
    writer for this order. The warehouse-global idempotency key is checked
    only after that lock, so a key for another order is always rejected and a
    voided confirmation is never silently recreated. This function never
    reads or writes stock, receipts, allocations, confirmations or photos.
    """

    try:
        order = db.execute(
            text(
                """
                SELECT order_id, warehouse_id, status
                  FROM shipyard_prewarehouse_outbound_orders
                 WHERE order_id = :order_id
                 FOR UPDATE
                """
            ),
            {"order_id": order_id},
        ).fetchone()
        if order is None:
            raise PreWarehouseOutboundNotFoundError("新出库单不存在")
        warehouse_id = int(order.warehouse_id)
        _ensure_order_not_withdrawn(
            db, order_id=order_id, warehouse_id=warehouse_id
        )
        normalized = _normalize_loading_payload(payload)
        fingerprint = _loading_fingerprint(
            order_id=str(order.order_id),
            normalized=normalized,
        )
        existing = db.execute(
            text(
                """
                SELECT loading_id, order_id, request_fingerprint
                  FROM shipyard_prewarehouse_outbound_loading_confirmations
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
                str(existing.order_id) != str(order.order_id)
                or str(existing.request_fingerprint).strip() != fingerprint
            ):
                raise _conflict(
                    "IDEMPOTENCY_KEY_REUSED",
                    "同一 client_request_id 已用于不同的出库单或装车备注",
                )
            detail = _build_order_detail(db, order_id=order_id)
            if detail is None:
                raise RuntimeError("装车幂等重试无法读取原出库单")
            db.commit()
            return detail, False

        live = db.execute(
            text(
                """
                SELECT loading_id, client_request_id
                  FROM shipyard_prewarehouse_outbound_loading_confirmations
                 WHERE order_id = :order_id
                   AND voided_at IS NULL
                 FOR UPDATE
                """
            ),
            {"order_id": order_id},
        ).fetchone()
        if live is not None:
            raise _conflict(
                "ALREADY_LOADED",
                "该出库单已有有效的装车确认",
                loading_id=str(live.loading_id),
                client_request_id=live.client_request_id,
            )

        line_stats = db.execute(
            text(
                """
                SELECT COUNT(*) AS line_count,
                       COUNT(*) FILTER (WHERE status <> 'COMPLETED')
                           AS incomplete_line_count
                  FROM shipyard_prewarehouse_outbound_order_lines
                 WHERE order_id = :order_id
                """
            ),
            {"order_id": order_id},
        ).fetchone()
        line_count = int(line_stats.line_count) if line_stats is not None else 0
        incomplete_line_count = (
            int(line_stats.incomplete_line_count)
            if line_stats is not None
            else 0
        )
        if (
            order.status != "COMPLETED"
            or line_count < 1
            or incomplete_line_count != 0
        ):
            raise _conflict(
                "ORDER_NOT_COMPLETED",
                "仅全部行已完成的非空出库单可以装车",
                order_status=order.status,
                line_count=line_count,
                incomplete_line_count=incomplete_line_count,
            )

        row = db.execute(
            text(
                """
                INSERT INTO shipyard_prewarehouse_outbound_loading_confirmations
                    (warehouse_id, order_id, client_request_id,
                     request_fingerprint, notes, loaded_by)
                VALUES
                    (:warehouse_id, :order_id, :client_request_id,
                     :request_fingerprint, :notes, :loaded_by)
                RETURNING loading_id, order_id, warehouse_id,
                          client_request_id, notes, loaded_by, loaded_at,
                          voided_by, voided_at, void_reason
                """
            ),
            {
                "warehouse_id": warehouse_id,
                "order_id": order_id,
                "client_request_id": normalized["client_request_id"],
                "request_fingerprint": fingerprint,
                "notes": normalized["notes"],
                "loaded_by": loaded_by,
            },
        ).fetchone()
        if row is None:
            raise RuntimeError("装车确认插入后未返回 loading_id")
        loading = _loading_payload(row)
        write_audit_log(
            db,
            action_type=ACTION_OUTBOUND_LOADED,
            entity_type="shipyard_prewarehouse_outbound_loading",
            entity_id=0,
            user_id=loaded_by,
            warehouse_id=warehouse_id,
            details={
                "loading_id": loading["loading_id"],
                "order_id": order_id,
                "warehouse_id": warehouse_id,
                "client_request_id": normalized["client_request_id"],
                "notes": normalized["notes"],
                "loaded_by": loaded_by,
                "loaded_at": loading["loaded_at"],
            },
        )
        detail = _build_order_detail(db, order_id=order_id)
        if detail is None:
            raise RuntimeError("装车成功后无法读取新出库单详情")
        db.commit()
        return detail, True
    except IntegrityError as exc:
        db.rollback()
        constraint = _conflict_constraint(exc)
        if constraint == "uq_spwload_warehouse_request":
            raise _conflict(
                "IDEMPOTENCY_KEY_REUSED",
                "同一 client_request_id 已被同仓并发装车请求使用",
            ) from exc
        if constraint == "uq_spwload_live_order":
            raise _conflict(
                "ALREADY_LOADED",
                "该出库单已有有效的装车确认",
            ) from exc
        raise
    except Exception:
        db.rollback()
        raise


def unload_prewarehouse_outbound_order(
    db,
    *,
    order_id: str,
    payload: Any,
    voided_by: str,
) -> dict[str, Any]:
    """Void the current live loading confirmation and retain its history."""

    try:
        order = db.execute(
            text(
                """
                SELECT order_id, warehouse_id
                  FROM shipyard_prewarehouse_outbound_orders
                 WHERE order_id = :order_id
                 FOR UPDATE
                """
            ),
            {"order_id": order_id},
        ).fetchone()
        if order is None:
            raise PreWarehouseOutboundNotFoundError("新出库单不存在")
        warehouse_id = int(order.warehouse_id)
        _ensure_order_not_withdrawn(
            db, order_id=order_id, warehouse_id=warehouse_id
        )
        normalized = _normalize_unload_payload(payload)
        blocking_later_stage = db.execute(
            text(
                """
                SELECT stage
                  FROM shipyard_prewarehouse_outbound_logistics_confirmations
                 WHERE order_id = :order_id
                   AND warehouse_id = :warehouse_id
                   AND voided_at IS NULL
                 ORDER BY CASE stage
                     WHEN 'SHIPPED' THEN 1
                     WHEN 'HANDED_OVER' THEN 2
                     ELSE 3
                 END
                 LIMIT 1
                """
            ),
            {"order_id": order_id, "warehouse_id": warehouse_id},
        ).fetchone()
        if blocking_later_stage is not None:
            raise _conflict(
                "ORDER_ALREADY_SHIPPED",
                "该出库单已有有效的后续物流阶段，不能直接卸车",
                blocking_stage=str(blocking_later_stage.stage),
            )
        live = db.execute(
            text(
                """
                SELECT loading_id
                  FROM shipyard_prewarehouse_outbound_loading_confirmations
                 WHERE order_id = :order_id
                   AND warehouse_id = :warehouse_id
                   AND voided_at IS NULL
                 FOR UPDATE
                """
            ),
            {"order_id": order_id, "warehouse_id": warehouse_id},
        ).fetchone()
        if live is None:
            raise _conflict(
                "NOT_LOADED",
                "该出库单当前没有可撤销的装车确认",
            )
        row = db.execute(
            text(
                """
                UPDATE shipyard_prewarehouse_outbound_loading_confirmations
                   SET voided_by = :voided_by,
                       voided_at = clock_timestamp(),
                       void_reason = :void_reason
                 WHERE loading_id = :loading_id
                   AND order_id = :order_id
                   AND warehouse_id = :warehouse_id
                   AND voided_at IS NULL
                RETURNING loading_id, order_id, warehouse_id,
                          client_request_id, notes, loaded_by, loaded_at,
                          voided_by, voided_at, void_reason
                """
            ),
            {
                "loading_id": str(live.loading_id),
                "order_id": order_id,
                "warehouse_id": warehouse_id,
                "voided_by": voided_by,
                "void_reason": normalized["reason"],
            },
        ).fetchone()
        if row is None:
            raise _conflict(
                "NOT_LOADED",
                "该出库单当前没有可撤销的装车确认",
            )
        history = _loading_history_payload(row)
        write_audit_log(
            db,
            action_type=ACTION_OUTBOUND_UNLOADED,
            entity_type="shipyard_prewarehouse_outbound_loading",
            entity_id=0,
            user_id=voided_by,
            warehouse_id=warehouse_id,
            details={
                "loading_id": history["loading_id"],
                "order_id": order_id,
                "warehouse_id": warehouse_id,
                "client_request_id": history["client_request_id"],
                "voided_by": voided_by,
                "voided_at": history["voided_at"],
                "void_reason": normalized["reason"],
            },
        )
        detail = _build_order_detail(db, order_id=order_id)
        if detail is None:
            raise RuntimeError("卸车成功后无法读取新出库单详情")
        db.commit()
        return detail
    except Exception:
        db.rollback()
        raise


def _confirm_prewarehouse_outbound_logistics(
    db,
    *,
    order_id: str,
    stage: str,
    payload: Any,
    confirmed_by: str,
) -> tuple[dict[str, Any], bool]:
    """Append one whole-order logistics fact, or replay its request key.

    The order row lock serializes every loading/unloading and logistics writer
    for one order. Idempotency is checked before state; an existing key is
    always replayed as the current detail, even after its row was voided.
    Only the new logistics row and its audit are written; stock, allocations,
    line confirmations and photos are untouched.
    """

    cfg = _LOGISTICS_CONFIG[stage]
    try:
        order = db.execute(
            text(
                """
                SELECT order_id, warehouse_id
                  FROM shipyard_prewarehouse_outbound_orders
                 WHERE order_id = :order_id
                 FOR UPDATE
                """
            ),
            {"order_id": order_id},
        ).fetchone()
        if order is None:
            raise PreWarehouseOutboundNotFoundError("新出库单不存在")
        warehouse_id = int(order.warehouse_id)
        _ensure_order_not_withdrawn(
            db, order_id=order_id, warehouse_id=warehouse_id
        )
        normalized = _normalize_logistics_payload(stage, payload)
        fingerprint = _logistics_fingerprint(
            order_id=str(order.order_id),
            stage=stage,
            normalized=normalized,
        )
        existing = db.execute(
            text(
                """
                SELECT logistics_id, order_id, stage, request_fingerprint
                  FROM shipyard_prewarehouse_outbound_logistics_confirmations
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
                str(existing.order_id) != str(order.order_id)
                or existing.stage != stage
                or str(existing.request_fingerprint).strip() != fingerprint
            ):
                raise _conflict(
                    "IDEMPOTENCY_KEY_REUSED",
                    "同一 client_request_id 已用于不同的出库单、物流阶段或内容",
                )
            detail = _build_order_detail(db, order_id=order_id)
            if detail is None:
                raise RuntimeError("物流幂等重试无法读取原出库单")
            db.commit()
            return detail, False

        live = db.execute(
            text(
                """
                SELECT logistics_id, client_request_id
                  FROM shipyard_prewarehouse_outbound_logistics_confirmations
                 WHERE order_id = :order_id
                   AND warehouse_id = :warehouse_id
                   AND stage = :stage
                   AND voided_at IS NULL
                 FOR UPDATE
                """
            ),
            {
                "order_id": order_id,
                "warehouse_id": warehouse_id,
                "stage": stage,
            },
        ).fetchone()
        if live is not None:
            raise _conflict(
                cfg["already"],
                "该出库单当前阶段已有有效确认",
                logistics_id=str(live.logistics_id),
                client_request_id=live.client_request_id,
                stage=stage,
            )

        if stage == "SHIPPED":
            predecessor = db.execute(
                text(
                    """
                    SELECT loading_id
                      FROM shipyard_prewarehouse_outbound_loading_confirmations
                     WHERE order_id = :order_id
                       AND warehouse_id = :warehouse_id
                       AND voided_at IS NULL
                    """
                ),
                {"order_id": order_id, "warehouse_id": warehouse_id},
            ).fetchone()
            predecessor_stage = "LOADED"
        else:
            predecessor_stage = (
                "HANDED_OVER" if stage == "SIGNED" else "SHIPPED"
            )
            predecessor = db.execute(
                text(
                    """
                    SELECT logistics_id
                      FROM shipyard_prewarehouse_outbound_logistics_confirmations
                     WHERE order_id = :order_id
                       AND warehouse_id = :warehouse_id
                       AND stage = :stage
                       AND voided_at IS NULL
                    """
                ),
                {
                    "order_id": order_id,
                    "warehouse_id": warehouse_id,
                    "stage": predecessor_stage,
                },
            ).fetchone()
        if predecessor is None:
            raise _conflict(
                cfg["requires"],
                "该出库单缺少当前阶段所需的前置有效确认",
                required_stage=predecessor_stage,
            )

        row = db.execute(
            text(
                """
                INSERT INTO shipyard_prewarehouse_outbound_logistics_confirmations
                    (warehouse_id, order_id, stage, client_request_id,
                     request_fingerprint, counterparty, notes, confirmed_by)
                VALUES
                    (:warehouse_id, :order_id, :stage, :client_request_id,
                     :request_fingerprint, :counterparty, :notes, :confirmed_by)
                RETURNING logistics_id, stage, client_request_id, counterparty,
                          notes, confirmed_by, confirmed_at, voided_by,
                          voided_at, void_reason
                """
            ),
            {
                "warehouse_id": warehouse_id,
                "order_id": order_id,
                "stage": stage,
                "client_request_id": normalized["client_request_id"],
                "request_fingerprint": fingerprint,
                "counterparty": normalized["counterparty"],
                "notes": normalized["notes"],
                "confirmed_by": confirmed_by,
            },
        ).fetchone()
        if row is None:
            raise RuntimeError("物流确认插入后未返回 logistics_id")
        logistics = _logistics_payload(row)
        write_audit_log(
            db,
            action_type=cfg["action"],
            entity_type="shipyard_prewarehouse_outbound_logistics",
            entity_id=0,
            user_id=confirmed_by,
            warehouse_id=warehouse_id,
            details={
                "logistics_id": logistics["logistics_id"],
                "order_id": order_id,
                "warehouse_id": warehouse_id,
                "stage": stage,
                "client_request_id": normalized["client_request_id"],
                "counterparty": normalized["counterparty"],
                "notes": normalized["notes"],
                "confirmed_by": confirmed_by,
                "confirmed_at": logistics["confirmed_at"],
            },
        )
        detail = _build_order_detail(db, order_id=order_id)
        if detail is None:
            raise RuntimeError("物流确认成功后无法读取新出库单详情")
        db.commit()
        return detail, True
    except IntegrityError as exc:
        db.rollback()
        constraint = _conflict_constraint(exc)
        if constraint == "uq_spwlog_warehouse_request":
            raise _conflict(
                "IDEMPOTENCY_KEY_REUSED",
                "同一 client_request_id 已被同仓并发物流请求使用",
            ) from exc
        if constraint == "uq_spwlog_live_order_stage":
            raise _conflict(
                cfg["already"],
                "该出库单当前阶段已有有效确认",
                stage=stage,
            ) from exc
        raise
    except Exception:
        db.rollback()
        raise


def confirm_prewarehouse_outbound_shipment(
    db,
    *,
    order_id: str,
    payload: Any,
    confirmed_by: str,
) -> tuple[dict[str, Any], bool]:
    return _confirm_prewarehouse_outbound_logistics(
        db,
        order_id=order_id,
        stage="SHIPPED",
        payload=payload,
        confirmed_by=confirmed_by,
    )


def confirm_prewarehouse_outbound_handover(
    db,
    *,
    order_id: str,
    payload: Any,
    confirmed_by: str,
) -> tuple[dict[str, Any], bool]:
    return _confirm_prewarehouse_outbound_logistics(
        db,
        order_id=order_id,
        stage="HANDED_OVER",
        payload=payload,
        confirmed_by=confirmed_by,
    )


def confirm_prewarehouse_outbound_signoff(
    db,
    *,
    order_id: str,
    payload: Any,
    confirmed_by: str,
) -> tuple[dict[str, Any], bool]:
    return _confirm_prewarehouse_outbound_logistics(
        db,
        order_id=order_id,
        stage="SIGNED",
        payload=payload,
        confirmed_by=confirmed_by,
    )


def _void_prewarehouse_outbound_logistics(
    db,
    *,
    order_id: str,
    stage: str,
    payload: Any,
    voided_by: str,
) -> dict[str, Any]:
    """Void only the current last live stage and retain its history row."""

    cfg = _LOGISTICS_CONFIG[stage]
    try:
        order = db.execute(
            text(
                """
                SELECT order_id, warehouse_id
                  FROM shipyard_prewarehouse_outbound_orders
                 WHERE order_id = :order_id
                 FOR UPDATE
                """
            ),
            {"order_id": order_id},
        ).fetchone()
        if order is None:
            raise PreWarehouseOutboundNotFoundError("新出库单不存在")
        warehouse_id = int(order.warehouse_id)
        _ensure_order_not_withdrawn(
            db, order_id=order_id, warehouse_id=warehouse_id
        )
        # Once SIGNED is live the order is sealed: reject before validating
        # the body so even an invalid reason cannot turn the answer into 422.
        normalized = (
            None
            if stage == "SIGNED"
            else _normalize_logistics_void_payload(payload)
        )
        live = db.execute(
            text(
                """
                SELECT logistics_id, client_request_id
                  FROM shipyard_prewarehouse_outbound_logistics_confirmations
                 WHERE order_id = :order_id
                   AND warehouse_id = :warehouse_id
                   AND stage = :stage
                   AND voided_at IS NULL
                 FOR UPDATE
                """
            ),
            {
                "order_id": order_id,
                "warehouse_id": warehouse_id,
                "stage": stage,
            },
        ).fetchone()
        if stage == "SIGNED" and live is not None:
            raise _conflict(
                "SIGNED_IS_FINAL",
                "已签收的出库单已封口，不能撤销签收",
            )
        if normalized is None:
            normalized = _normalize_logistics_void_payload(payload)
        if live is None:
            raise _conflict(
                cfg["not_live"],
                "该出库单当前没有可撤销的此物流阶段确认",
            )
        later_live_rows = db.execute(
            text(
                """
                SELECT stage
                  FROM shipyard_prewarehouse_outbound_logistics_confirmations
                 WHERE order_id = :order_id
                   AND warehouse_id = :warehouse_id
                   AND stage <> :stage
                   AND voided_at IS NULL
                """
            ),
            {
                "order_id": order_id,
                "warehouse_id": warehouse_id,
                "stage": stage,
            },
        ).fetchall()
        later_stages = {str(row.stage) for row in later_live_rows}
        stage_index = _LOGISTICS_STAGES.index(stage)
        blocking_stage = next(
            (
                candidate
                for candidate in _LOGISTICS_STAGES[stage_index + 1 :]
                if candidate in later_stages
            ),
            None,
        )
        if blocking_stage is not None:
            raise _conflict(
                "LATER_LOGISTICS_STAGE_EXISTS",
                "后续物流阶段仍有效，必须先撤销最后一步",
                stage=stage,
                blocking_stage=blocking_stage,
            )
        row = db.execute(
            text(
                """
                UPDATE shipyard_prewarehouse_outbound_logistics_confirmations
                   SET voided_by = :voided_by,
                       voided_at = clock_timestamp(),
                       void_reason = :void_reason
                 WHERE logistics_id = :logistics_id
                   AND order_id = :order_id
                   AND warehouse_id = :warehouse_id
                   AND stage = :stage
                   AND voided_at IS NULL
                RETURNING logistics_id, stage, client_request_id, counterparty,
                          notes, confirmed_by, confirmed_at, voided_by,
                          voided_at, void_reason
                """
            ),
            {
                "logistics_id": str(live.logistics_id),
                "order_id": order_id,
                "warehouse_id": warehouse_id,
                "stage": stage,
                "voided_by": voided_by,
                "void_reason": normalized["reason"],
            },
        ).fetchone()
        if row is None:
            raise _conflict(
                cfg["not_live"],
                "该出库单当前没有可撤销的此物流阶段确认",
            )
        history = _logistics_payload(row)
        write_audit_log(
            db,
            action_type=cfg["void_action"],
            entity_type="shipyard_prewarehouse_outbound_logistics",
            entity_id=0,
            user_id=voided_by,
            warehouse_id=warehouse_id,
            details={
                "logistics_id": history["logistics_id"],
                "order_id": order_id,
                "warehouse_id": warehouse_id,
                "stage": stage,
                "client_request_id": history["client_request_id"],
                "voided_by": voided_by,
                "voided_at": history["voided_at"],
                "void_reason": normalized["reason"],
            },
        )
        detail = _build_order_detail(db, order_id=order_id)
        if detail is None:
            raise RuntimeError("物流作废成功后无法读取新出库单详情")
        db.commit()
        return detail
    except Exception:
        db.rollback()
        raise


def void_prewarehouse_outbound_shipment(
    db,
    *,
    order_id: str,
    payload: Any,
    voided_by: str,
) -> dict[str, Any]:
    return _void_prewarehouse_outbound_logistics(
        db,
        order_id=order_id,
        stage="SHIPPED",
        payload=payload,
        voided_by=voided_by,
    )


def void_prewarehouse_outbound_handover(
    db,
    *,
    order_id: str,
    payload: Any,
    voided_by: str,
) -> dict[str, Any]:
    return _void_prewarehouse_outbound_logistics(
        db,
        order_id=order_id,
        stage="HANDED_OVER",
        payload=payload,
        voided_by=voided_by,
    )


def void_prewarehouse_outbound_signoff(
    db,
    *,
    order_id: str,
    payload: Any,
    voided_by: str,
) -> dict[str, Any]:
    return _void_prewarehouse_outbound_logistics(
        db,
        order_id=order_id,
        stage="SIGNED",
        payload=payload,
        voided_by=voided_by,
    )


def withdraw_prewarehouse_outbound_order(
    db,
    *,
    order_id: str,
    payload: Any,
    withdrawn_by: str,
) -> tuple[dict[str, Any], bool]:
    """Withdraw every allocated quantity of one pre-signoff order.

    The order row lock serializes withdrawals with confirmations, loading and
    logistics writers. The withdrawal header/items and audit are appended and
    the order's daily-need links are released in the same transaction; the
    original order, confirmations, allocations, loading and logistics history
    are never updated or deleted.
    """

    try:
        order = db.execute(
            text(
                """
                SELECT order_id, warehouse_id
                  FROM shipyard_prewarehouse_outbound_orders
                 WHERE order_id = :order_id
                 FOR UPDATE
                """
            ),
            {"order_id": order_id},
        ).fetchone()
        if order is None:
            raise PreWarehouseOutboundNotFoundError("新出库单不存在")
        warehouse_id = int(order.warehouse_id)

        live_signed = db.execute(
            text(
                """
                SELECT logistics_id
                  FROM shipyard_prewarehouse_outbound_logistics_confirmations
                 WHERE order_id = :order_id
                   AND warehouse_id = :warehouse_id
                   AND stage = 'SIGNED'
                   AND voided_at IS NULL
                 LIMIT 1
                """
            ),
            {"order_id": order_id, "warehouse_id": warehouse_id},
        ).fetchone()
        if live_signed is not None:
            raise _conflict(
                "SIGNED_IS_FINAL",
                "已签收的出库单已封口，不能撤回入库",
            )

        current = db.execute(
            text(
                """
                SELECT withdrawal_id, order_id, client_request_id,
                       request_fingerprint
                  FROM shipyard_prewarehouse_outbound_withdrawals
                 WHERE order_id = :order_id
                   AND warehouse_id = :warehouse_id
                """
            ),
            {"order_id": order_id, "warehouse_id": warehouse_id},
        ).fetchone()
        if current is not None:
            # An exact replay of the original key is still a 200; otherwise
            # the order is already withdrawn. A malformed body on an already
            # withdrawn order is reported as ALREADY_WITHDRAWN, not 422.
            try:
                normalized = _normalize_withdraw_payload(payload)
            except PreWarehouseOutboundValidationError:
                raise _conflict(
                    "ALREADY_WITHDRAWN", "该出库单已撤回入库"
                )
            fingerprint = _withdraw_fingerprint(
                order_id=order_id, normalized=normalized
            )
            existing_by_key = db.execute(
                text(
                    """
                    SELECT withdrawal_id, order_id, request_fingerprint
                      FROM shipyard_prewarehouse_outbound_withdrawals
                     WHERE warehouse_id = :warehouse_id
                       AND client_request_id = :client_request_id
                    """
                ),
                {
                    "warehouse_id": warehouse_id,
                    "client_request_id": normalized["client_request_id"],
                },
            ).fetchone()
            if (
                existing_by_key is not None
                and str(existing_by_key.order_id) == order_id
                and str(existing_by_key.request_fingerprint).strip()
                == fingerprint
            ):
                detail = _build_order_detail(db, order_id=order_id)
                if detail is None:
                    raise RuntimeError("撤回幂等重试无法读取原出库单")
                db.commit()
                return detail, False
            if existing_by_key is not None:
                raise _conflict(
                    "IDEMPOTENCY_KEY_REUSED",
                    "同一 client_request_id 已用于不同的出库单或撤回内容",
                )
            raise _conflict(
                "ALREADY_WITHDRAWN", "该出库单已撤回入库"
            )

        normalized = _normalize_withdraw_payload(payload)
        fingerprint = _withdraw_fingerprint(
            order_id=order_id, normalized=normalized
        )
        existing_by_key = db.execute(
            text(
                """
                SELECT withdrawal_id, order_id, request_fingerprint
                  FROM shipyard_prewarehouse_outbound_withdrawals
                 WHERE warehouse_id = :warehouse_id
                   AND client_request_id = :client_request_id
                """
            ),
            {
                "warehouse_id": warehouse_id,
                "client_request_id": normalized["client_request_id"],
            },
        ).fetchone()
        if existing_by_key is not None:
            raise _conflict(
                "IDEMPOTENCY_KEY_REUSED",
                "同一 client_request_id 已用于不同的出库单或撤回内容",
            )

        allocations = db.execute(
            text(
                """
                SELECT allocation_id, line_id, warehouse_id, object_type,
                       ship_no, pallet_no, drawing_no, item_name,
                       delivery_note_no, material_spec, quantity,
                       source_locations
                  FROM shipyard_prewarehouse_outbound_allocations
                 WHERE order_id = :order_id
                   AND warehouse_id = :warehouse_id
                 ORDER BY allocation_id ASC
                """
            ),
            {"order_id": order_id, "warehouse_id": warehouse_id},
        ).fetchall()
        if not allocations:
            raise _conflict(
                "NOTHING_TO_WITHDRAW",
                "该出库单没有已确认出库数量，不能撤回",
            )

        groups: dict[str, list[Any]] = {}
        allocation_object_ids: list[str] = []
        for row in allocations:
            delivery_note_no = (
                row.delivery_note_no if row.object_type != "PALLET" else None
            )
            object_id = _object_id(
                warehouse_id=warehouse_id,
                target_kind=row.object_type,
                ship_no=row.ship_no,
                pallet_no=row.pallet_no,
                drawing_no=row.drawing_no,
                item_name=row.item_name,
                delivery_note_no=delivery_note_no,
            )
            allocation_object_ids.append(object_id)
            groups.setdefault(object_id, []).append(row)

        target_by_object: dict[str, str] = {}
        for index, target in enumerate(normalized["targets"]):
            if target["object_id"] not in groups:
                raise _field_error(
                    f"targets[{index}].object_id",
                    "target 对象不属于该出库单",
                )
            target_by_object[target["object_id"]] = target["to_location"]

        resolved_targets: dict[str, str] = {}
        missing_object_ids: list[str] = []
        for object_id, rows in groups.items():
            explicit = target_by_object.get(object_id)
            if explicit is not None:
                resolved_targets[object_id] = explicit
                continue
            source_values: set[str] = set()
            for row in rows:
                if row.source_locations is not None:
                    source_values.update(row.source_locations)
            if len(source_values) == 1:
                resolved_targets[object_id] = next(iter(source_values))
            else:
                missing_object_ids.append(object_id)
        if missing_object_ids:
            raise _conflict(
                "WITHDRAWAL_LOCATION_REQUIRED",
                "部分库存对象缺少唯一来源库位，请显式指定 target",
                object_ids=sorted(missing_object_ids),
            )

        released_rows = db.execute(
            text(
                """
                SELECT need_id
                  FROM shipyard_prewarehouse_daily_need_outbound_links
                 WHERE order_id = :order_id
                   AND warehouse_id = :warehouse_id
                 ORDER BY need_id ASC
                """
            ),
            {"order_id": order_id, "warehouse_id": warehouse_id},
        ).fetchall()
        released_ids = [str(row.need_id) for row in released_rows]

        header = db.execute(
            text(
                """
                INSERT INTO shipyard_prewarehouse_outbound_withdrawals
                    (order_id, warehouse_id, client_request_id,
                     request_fingerprint, reason, withdrawn_by,
                     released_daily_need_ids)
                VALUES
                    (:order_id, :warehouse_id, :client_request_id,
                     :request_fingerprint, :reason, :withdrawn_by,
                     CAST(:released_daily_need_ids AS jsonb))
                RETURNING withdrawal_id, withdrawn_at
                """
            ),
            {
                "order_id": order_id,
                "warehouse_id": warehouse_id,
                "client_request_id": normalized["client_request_id"],
                "request_fingerprint": fingerprint,
                "reason": normalized["reason"],
                "withdrawn_by": withdrawn_by,
                "released_daily_need_ids": json.dumps(
                    released_ids, ensure_ascii=False, separators=(",", ":")
                ),
            },
        ).fetchone()
        if header is None:
            raise RuntimeError("撤回写入后未返回 withdrawal_id")
        withdrawal_id = str(header.withdrawal_id)
        withdrawn_at = header.withdrawn_at

        audit_items: list[dict[str, Any]] = []
        for row, object_id in zip(allocations, allocation_object_ids):
            to_location = resolved_targets[object_id]
            source_locations = (
                list(row.source_locations)
                if row.source_locations is not None
                else None
            )
            db.execute(
                text(
                    """
                    INSERT INTO shipyard_prewarehouse_outbound_withdrawal_items
                        (withdrawal_id, allocation_id, line_id, warehouse_id,
                         object_type, ship_no, pallet_no, drawing_no,
                         item_name, delivery_note_no, material_spec, quantity,
                         source_locations, to_location, created_at)
                    VALUES
                        (:withdrawal_id, :allocation_id, :line_id,
                         :warehouse_id, :object_type, :ship_no, :pallet_no,
                         :drawing_no, :item_name, :delivery_note_no,
                         :material_spec, :quantity,
                         CAST(:source_locations AS jsonb), :to_location,
                         :created_at)
                    """
                ),
                {
                    "withdrawal_id": withdrawal_id,
                    "allocation_id": str(row.allocation_id),
                    "line_id": str(row.line_id),
                    "warehouse_id": warehouse_id,
                    "object_type": row.object_type,
                    "ship_no": row.ship_no,
                    "pallet_no": row.pallet_no,
                    "drawing_no": row.drawing_no,
                    "item_name": row.item_name,
                    "delivery_note_no": row.delivery_note_no,
                    "material_spec": row.material_spec,
                    "quantity": row.quantity,
                    "source_locations": (
                        json.dumps(
                            source_locations,
                            ensure_ascii=False,
                            separators=(",", ":"),
                        )
                        if source_locations is not None
                        else None
                    ),
                    "to_location": to_location,
                    "created_at": withdrawn_at,
                },
            )
            audit_items.append(
                {
                    "allocation_id": str(row.allocation_id),
                    "object_id": object_id,
                    "object_type": row.object_type,
                    "ship_no": row.ship_no,
                    "pallet_no": row.pallet_no,
                    "drawing_no": row.drawing_no,
                    "item_name": row.item_name,
                    "delivery_note_no": row.delivery_note_no,
                    "material_spec": row.material_spec,
                    "quantity": _decimal_text(Decimal(row.quantity)),
                    "source_locations": source_locations,
                    "to_location": to_location,
                }
            )

        db.execute(
            text(
                """
                DELETE FROM shipyard_prewarehouse_daily_need_outbound_links
                 WHERE order_id = :order_id
                   AND warehouse_id = :warehouse_id
                """
            ),
            {"order_id": order_id, "warehouse_id": warehouse_id},
        )
        write_audit_log(
            db,
            action_type=ACTION_OUTBOUND_WITHDRAWN,
            entity_type="shipyard_prewarehouse_outbound_withdrawal",
            entity_id=0,
            user_id=withdrawn_by,
            warehouse_id=warehouse_id,
            details={
                "order_id": order_id,
                "withdrawal_id": withdrawal_id,
                "warehouse_id": warehouse_id,
                "items": audit_items,
                "released_daily_need_ids": released_ids,
                "withdrawn_by": withdrawn_by,
                "reason": normalized["reason"],
                "client_request_id": normalized["client_request_id"],
            },
        )
        detail = _build_order_detail(db, order_id=order_id)
        if detail is None:
            raise RuntimeError("撤回成功后无法读取新出库单详情")
        db.commit()
        return detail, True
    except IntegrityError as exc:
        db.rollback()
        constraint = _conflict_constraint(exc)
        if constraint == "uq_spwout_withdrawal_idempotency":
            raise _conflict(
                "IDEMPOTENCY_KEY_REUSED",
                "该 client_request_id 已被并发撤回使用",
            ) from exc
        if constraint in (
            "uq_spwout_withdrawal_order",
            "uq_spwout_withdrawal_item_allocation",
        ):
            raise _conflict(
                "ALREADY_WITHDRAWN", "该出库单已撤回入库"
            ) from exc
        raise
    except Exception:
        db.rollback()
        raise


def upload_prewarehouse_outbound_label_photo(
    db,
    *,
    order_id: str,
    file_name: str,
    content_type: str,
    content: bytes,
    uploaded_by: str,
) -> dict[str, Any]:
    try:
        order = db.execute(
            text(
                """
                SELECT warehouse_id
                  FROM shipyard_prewarehouse_outbound_orders
                 WHERE order_id = :order_id
                 FOR SHARE
                """
            ),
            {"order_id": order_id},
        ).fetchone()
        if order is None:
            raise PreWarehouseOutboundNotFoundError("新出库单不存在")
        row = db.execute(
            text(
                """
                INSERT INTO shipyard_prewarehouse_outbound_label_photos
                    (warehouse_id, order_id, record_id, file_name,
                     content_type, file_size, file_sha256, file_bytes,
                     uploaded_by)
                VALUES
                    (:warehouse_id, :order_id, NULL, :file_name,
                     :content_type, :file_size, :file_sha256, :file_bytes,
                     :uploaded_by)
                RETURNING photo_id, order_id, record_id, file_name,
                          content_type, file_size, uploaded_by, created_at
                """
            ),
            {
                "warehouse_id": int(order.warehouse_id),
                "order_id": order_id,
                "file_name": file_name,
                "content_type": content_type,
                "file_size": len(content),
                "file_sha256": hashlib.sha256(content).hexdigest(),
                "file_bytes": content,
                "uploaded_by": uploaded_by,
            },
        ).fetchone()
        if row is None:
            raise RuntimeError("出库照片保存后未返回照片编号")
        photo = _photo_metadata(row)
        write_audit_log(
            db,
            action_type=ACTION_OUTBOUND_PHOTO_UPLOADED,
            entity_type="shipyard_prewarehouse_outbound_label_photo",
            entity_id=0,
            user_id=uploaded_by,
            warehouse_id=int(order.warehouse_id),
            details={
                "photo_id": photo["photo_id"],
                "order_id": order_id,
                "record_id": None,
                "file_name": file_name,
                "content_type": content_type,
                "file_size": len(content),
                "uploaded_by": uploaded_by,
            },
        )
        db.commit()
        return {"photo": photo}
    except Exception:
        db.rollback()
        raise


def get_prewarehouse_outbound_label_photo_warehouse_id(
    db, *, photo_id: str
) -> int | None:
    row = db.execute(
        text(
            """
            SELECT warehouse_id
              FROM shipyard_prewarehouse_outbound_label_photos
             WHERE photo_id = :photo_id
            """
        ),
        {"photo_id": photo_id},
    ).fetchone()
    return int(row.warehouse_id) if row is not None else None


def get_prewarehouse_outbound_label_photo(
    db, *, photo_id: str
) -> dict[str, Any] | None:
    row = db.execute(
        text(
            """
            SELECT photo_id, warehouse_id, order_id, record_id, file_name,
                   content_type, file_size, file_sha256, file_bytes,
                   uploaded_by, created_at
              FROM shipyard_prewarehouse_outbound_label_photos
             WHERE photo_id = :photo_id
            """
        ),
        {"photo_id": photo_id},
    ).fetchone()
    if row is None:
        return None
    return {
        **_photo_metadata(row),
        "warehouse_id": int(row.warehouse_id),
        "file_sha256": row.file_sha256,
        "file_bytes": bytes(row.file_bytes),
    }

"""B207 whole-object prewarehouse stock location moves.

One move changes the current effective location of the complete in-stock
object. Receipts, specifications, quantities, allocations and audit history are
preserved; the append-only move ledger is the only new write.
"""

from __future__ import annotations

import json
from decimal import Decimal
from typing import Any

from sqlalchemy import text

from constants import ACTION_SHIPYARD_PREWAREHOUSE_STOCK_MOVED
from services.audit_service import write_audit_log
from services.shipyard.errors import (
    PreWarehouseStockMoveNoRemainingError,
    PreWarehouseStockMoveNotFoundError,
    PreWarehouseStockMoveSameLocationError,
    PreWarehouseStockMoveValidationError,
)
from services.shipyard.prewarehouse_in_stock_service import (
    get_prewarehouse_in_stock_object,
    parse_prewarehouse_in_stock_object_id,
)


_STOCK_MOVE_LOCK_NAMESPACE = 207000001
_ALLOWED_FIELDS = frozenset({"to_location", "note"})


def _invalid(field: str, message: str) -> PreWarehouseStockMoveValidationError:
    return PreWarehouseStockMoveValidationError(message, {"field": field})


def _parse_move_payload(payload: Any) -> tuple[str, str]:
    if not isinstance(payload, dict):
        raise _invalid("body", "请求体必须是 JSON 对象")
    unknown = sorted(set(payload) - _ALLOWED_FIELDS)
    if unknown:
        field = unknown[0]
        raise _invalid(field, f"不接受的字段：{field}")

    raw_location = payload.get("to_location")
    if not isinstance(raw_location, str):
        raise _invalid("to_location", "to_location 必须是字符串")
    to_location = raw_location.strip()
    if not to_location:
        raise _invalid("to_location", "to_location 不能为空或纯空白")
    if len(to_location) > 255:
        raise _invalid("to_location", "to_location 最多 255 个字符")
    if "\x00" in to_location:
        raise _invalid("to_location", "to_location 不能包含 NUL 字符")

    raw_note = payload.get("note")
    if raw_note is None:
        note = ""
    elif not isinstance(raw_note, str):
        raise _invalid("note", "note 必须是字符串或 null")
    else:
        note = raw_note.strip()
    if len(note) > 500:
        raise _invalid("note", "note 最多 500 个字符")
    if "\x00" in note:
        raise _invalid("note", "note 不能包含 NUL 字符")
    return to_location, note


def _move_payload(row: Any) -> dict[str, Any]:
    return {
        "move_id": str(row.move_id),
        "object_id": row.object_id,
        "warehouse_id": int(row.warehouse_id),
        "from_locations": list(row.from_locations or []),
        "to_location": row.to_location,
        "note": row.note,
        "moved_by": row.moved_by,
        "moved_at": row.moved_at.isoformat(),
    }


def _insert_stock_move(
    db,
    *,
    warehouse_id: int,
    object_id: str,
    from_locations: list[str],
    to_location: str,
    note: str,
    moved_by: str,
) -> Any:
    return db.execute(
        text(
            """
            INSERT INTO shipyard_prewarehouse_stock_moves
                (warehouse_id, object_id, from_locations, to_location, note,
                 moved_by)
            VALUES
                (:warehouse_id, :object_id, CAST(:from_locations AS jsonb),
                 :to_location, :note, :moved_by)
            RETURNING move_id, warehouse_id, object_id, from_locations,
                      to_location, note, moved_by, moved_at
            """
        ),
        {
            "warehouse_id": warehouse_id,
            "object_id": object_id,
            "from_locations": json.dumps(
                from_locations, ensure_ascii=False, separators=(",", ":")
            ),
            "to_location": to_location,
            "note": note,
            "moved_by": moved_by,
        },
    ).fetchone()


def move_prewarehouse_in_stock_object(
    db,
    *,
    object_id: str,
    payload: Any,
    moved_by: str,
) -> dict[str, Any]:
    """Move one complete in-stock object and append its move/audit records.

    The transaction-scoped advisory lock serializes moves of the same object.
    Existence is checked only in the object's own warehouse, so an unknown and
    a foreign-warehouse object produce the same 404 from the caller.
    """

    parsed = parse_prewarehouse_in_stock_object_id(object_id)
    canonical_object_id = object_id if parsed is not None else None
    to_location, note = _parse_move_payload(payload)
    if canonical_object_id is None:
        raise PreWarehouseStockMoveNotFoundError("前置仓库存对象不存在")
    _kind, warehouse_id = parsed

    try:
        db.execute(
            text("SELECT pg_advisory_xact_lock(:namespace, hashtext(:object_id))"),
            {
                "namespace": _STOCK_MOVE_LOCK_NAMESPACE,
                "object_id": canonical_object_id,
            },
        )
        detail_before = get_prewarehouse_in_stock_object(
            db, object_id=canonical_object_id
        )
        if detail_before is None:
            raise PreWarehouseStockMoveNotFoundError("前置仓库存对象不存在")
        obj = detail_before["object"]
        if Decimal(obj["remaining_quantity_total"]) <= 0:
            raise PreWarehouseStockMoveNoRemainingError(
                "该库存对象已无剩余库存，不能移库"
            )

        current_locations = obj["actual_storage_locations"]
        if current_locations == [to_location]:
            raise PreWarehouseStockMoveSameLocationError(
                "目标库位与该对象当前唯一库位相同"
            )
        # Missing receipt locations are not location texts; moving such an
        # object starts from no recorded source location ([]).
        from_locations = sorted(
            {location for location in current_locations if location}
        )
        move_row = _insert_stock_move(
            db,
            warehouse_id=warehouse_id,
            object_id=canonical_object_id,
            from_locations=from_locations,
            to_location=to_location,
            note=note,
            moved_by=moved_by,
        )
        if move_row is None:
            raise RuntimeError("移库流水写入后未能读取")
        move = _move_payload(move_row)

        write_audit_log(
            db,
            action_type=ACTION_SHIPYARD_PREWAREHOUSE_STOCK_MOVED,
            entity_type="shipyard_prewarehouse_stock_move",
            entity_id=0,
            user_id=moved_by,
            warehouse_id=warehouse_id,
            details={
                "move_id": move["move_id"],
                "object_id": canonical_object_id,
                "warehouse_id": warehouse_id,
                "from_locations": from_locations,
                "to_location": to_location,
                "note": note,
                "moved_by": moved_by,
            },
        )
        object_detail = get_prewarehouse_in_stock_object(
            db, object_id=canonical_object_id
        )
        if object_detail is None:
            raise RuntimeError("移库后未能读取库存对象详情")
        db.commit()
        return {"move": move, "object": object_detail}
    except Exception:
        db.rollback()
        raise

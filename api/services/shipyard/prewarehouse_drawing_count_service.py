"""Prewarehouse receiving by inventory object × material specification (B163).

A registration is an immutable event. Each allocation under the event is a
receipt for one candidate object/spec bucket; the event's reported total must
equal the sum of those allocations. Source-line snapshots cover only the
buckets actually allocated and never copy the actual quantity back to a source
row. The old B152 records/lines tables are not read or written.
"""

from __future__ import annotations

import math
import re
import unicodedata
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from types import SimpleNamespace
from typing import Any
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

from constants import (
    ACTION_SHIPYARD_PREWAREHOUSE_DRAWING_COUNT_REGISTERED,
    ACTION_SHIPYARD_PREWAREHOUSE_DRAWING_COUNT_SESSION_CLOSED,
    ACTION_SHIPYARD_PREWAREHOUSE_DRAWING_COUNT_SESSION_OPENED,
)
from services.audit_service import write_audit_log
from services.shipyard.prewarehouse_drawing_label_photo_service import (
    bind_prewarehouse_drawing_label_photos,
    list_prewarehouse_drawing_label_photos_for_session,
    lock_prewarehouse_drawing_label_photos_for_registration,
)
from services.shipyard.errors import (
    PreWarehouseDeliveryNoteNotFoundError,
    PreWarehouseDrawingCountAlreadyRegisteredError,
    PreWarehouseDrawingCountRegistrationValidationError,
    PreWarehouseDrawingCountRequestValidationError,
    PreWarehouseDrawingCountSessionClosedError,
    PreWarehouseDrawingCountSessionNotFoundError,
    PreWarehouseDrawingGroupNotFoundError,
)


_QUANTITY_RE = re.compile(
    r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?"
)
_QUANTITY_QUANTUM = Decimal("0.0001")
_MAX_QUANTITY = Decimal("99999999999999.9999")
_ENTRY_MODES = ("PALLET", "DRAWING", "MANUAL")
_TARGET_KINDS = ("PALLET", "DRAWING", "MANUAL")
_TARGET_ORDER = {"PALLET": 0, "DRAWING": 1, "MANUAL": 2}
_REGISTRATION_FIELDS = frozenset(
    {
        "entry_mode",
        "ship_no",
        "pallet_no",
        "drawing_no",
        "item_name",
        "reported_quantity",
        "allocations",
        "label_photo_ids",
    }
)
_ALLOCATION_FIELDS = frozenset(
    {
        "target_kind",
        "pallet_no",
        "material_spec",
        "actual_quantity",
        "actual_storage_location",
    }
)
_RECEIPT_UNIQUE_CONSTRAINTS = {"uq_spwdc_receipt_session_bucket"}
_INBOUND_LOCK_NAMESPACE = 186000001


# Every source row is normalised into one of three target shapes. A valid
# pallet always wins (even when that pallet has several drawing numbers). A
# DRAWING bucket exists only where the same note/ship/drawing has no valid
# pallet row anywhere. Rows with neither valid key are MANUAL by ship+item.
_EXPECTED_CTE = """
WITH base_rows AS (
    SELECT
        i.import_id,
        g.warehouse_id,
        i.delivery_note_no,
        'PALLET_ITEM'::text AS line_kind,
        i.item_id AS line_id,
        i.group_id AS pallet_group_id,
        NULL::uuid AS pool_id,
        btrim(g.ship_no) AS ship_no,
        g.pallet_no AS pallet_no,
        i.pallet_description AS pallet_description,
        i.drawing_no AS drawing_no,
        btrim(i.item_name) AS item_name,
        i.unit,
        i.listed_quantity,
        i.source_row_no,
        NULLIF(btrim(i.pallet_description), '') AS material_spec
      FROM shipyard_prewarehouse_items i
      JOIN shipyard_prewarehouse_pallet_groups g
        ON g.group_id = i.group_id

    UNION ALL

    SELECT
        l.import_id,
        p.warehouse_id,
        l.delivery_note_no,
        'POOL_LINE'::text AS line_kind,
        l.line_id AS line_id,
        NULL::uuid AS pallet_group_id,
        p.pool_id AS pool_id,
        btrim(p.ship_no) AS ship_no,
        NULL::varchar(128) AS pallet_no,
        p.specification AS pallet_description,
        l.drawing_no AS drawing_no,
        btrim(p.item_name) AS item_name,
        l.unit,
        l.listed_quantity,
        l.source_row_no,
        NULLIF(btrim(p.specification), '') AS material_spec
      FROM shipyard_prewarehouse_pool_lines l
      JOIN shipyard_prewarehouse_pools p
        ON p.pool_id = l.pool_id
),
prepared AS (
    SELECT
        br.*,
        NULLIF(btrim(br.pallet_no), '') AS pallet_trim,
        NULLIF(btrim(br.drawing_no), '') AS drawing_trim
      FROM base_rows br
),
flags AS (
    SELECT
        p.*,
        (
            p.pallet_trim IS NOT NULL
            AND p.pallet_trim NOT IN ('/', '／')
        ) AS has_valid_pallet,
        (
            p.drawing_trim IS NOT NULL
            AND p.drawing_trim NOT IN ('/', '／')
        ) AS has_valid_drawing
      FROM prepared p
),
pallet_drawing_keys AS (
    SELECT DISTINCT
        warehouse_id,
        delivery_note_no,
        ship_no,
        drawing_trim
      FROM flags
     WHERE has_valid_pallet
       AND has_valid_drawing
),
classified AS (
    SELECT
        f.*,
        (pd.drawing_trim IS NOT NULL) AS drawing_has_pallet
      FROM flags f
      LEFT JOIN pallet_drawing_keys pd
        ON f.has_valid_drawing
       AND pd.warehouse_id = f.warehouse_id
       AND pd.delivery_note_no = f.delivery_note_no
       AND pd.ship_no = f.ship_no
       AND pd.drawing_trim = f.drawing_trim
),
expected AS (
    SELECT
        c.*,
        CASE WHEN c.has_valid_pallet THEN c.pallet_trim END
            AS pallet_no_key,
        CASE WHEN c.has_valid_drawing THEN c.drawing_trim END
            AS drawing_no_key,
        CASE
            WHEN c.has_valid_pallet THEN 'PALLET'
            WHEN c.has_valid_drawing
             AND NOT COALESCE(c.drawing_has_pallet, FALSE)
                THEN 'DRAWING'
            WHEN NOT c.has_valid_drawing THEN 'MANUAL'
            ELSE NULL
        END AS target_kind,
        CASE
            WHEN c.has_valid_pallet THEN c.pallet_trim
            WHEN c.has_valid_drawing
             AND NOT COALESCE(c.drawing_has_pallet, FALSE)
                THEN c.drawing_trim
            WHEN NOT c.has_valid_drawing THEN c.item_name
            ELSE NULL
        END AS target_key
      FROM classified c
)
"""


_EXPECTED_COLUMNS = """
    import_id,
    warehouse_id,
    delivery_note_no,
    line_kind,
    line_id,
    pallet_group_id,
    pool_id,
    ship_no,
    pallet_no,
    pallet_description,
    drawing_no,
    drawing_no_key,
    item_name,
    unit,
    listed_quantity,
    source_row_no,
    material_spec,
    pallet_no_key,
    target_kind,
    target_key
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


def _conflict_constraint(exc: IntegrityError) -> str | None:
    diagnostic = getattr(getattr(exc, "orig", None), "diag", None)
    return getattr(diagnostic, "constraint_name", None) if diagnostic else None


def _parse_quantity(value: Any) -> Decimal:
    message = (
        "数量必须是有限的非负十进制数，最多 4 位小数，"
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
        if not normalized_text or _QUANTITY_RE.fullmatch(normalized_text) is None:
            raise ValueError(message)
        try:
            number = Decimal(normalized_text)
        except InvalidOperation as exc:
            raise ValueError(message) from exc
    else:
        raise ValueError(message)
    if not number.is_finite() or number < 0 or number > _MAX_QUANTITY:
        raise ValueError(message)
    if number == 0:
        number = Decimal("0")
    if number.normalize().as_tuple().exponent < -4:
        raise ValueError(message)
    try:
        return number.quantize(_QUANTITY_QUANTUM)
    except InvalidOperation as exc:
        raise ValueError(message) from exc


def _normalize_delivery_note_no(value: Any) -> str:
    if not isinstance(value, str):
        raise PreWarehouseDrawingCountRequestValidationError(
            "delivery_note_no 必须是字符串"
        )
    note = value.strip()
    if not note:
        raise PreWarehouseDrawingCountRequestValidationError(
            "delivery_note_no 不能为空或纯空白"
        )
    if len(note) > 128:
        raise PreWarehouseDrawingCountRequestValidationError(
            "delivery_note_no 最多 128 个字符"
        )
    if "\x00" in note:
        raise PreWarehouseDrawingCountRequestValidationError(
            "delivery_note_no 不能包含 NUL 字符"
        )
    return note


def _lock_inbound_warehouse(db, *, warehouse_id: int) -> None:
    """Serialize B186 expected-ledger writers in one warehouse."""

    db.execute(
        text("SELECT pg_advisory_xact_lock(:namespace, :warehouse_id)"),
        {"namespace": _INBOUND_LOCK_NAMESPACE, "warehouse_id": warehouse_id},
    )


def _fetch_raw_expected_rows(
    db,
    *,
    warehouse_id: int,
    delivery_note_no: str | None = None,
) -> list[Any]:
    where = "WHERE e.warehouse_id = :warehouse_id"
    params: dict[str, Any] = {"warehouse_id": warehouse_id}
    if delivery_note_no is not None:
        where += " AND e.delivery_note_no = :delivery_note_no"
        params["delivery_note_no"] = delivery_note_no
    return db.execute(
        text(
            _EXPECTED_CTE
            + f"""
            SELECT {_EXPECTED_COLUMNS}
              FROM expected e
              {where}
             ORDER BY e.delivery_note_no ASC,
                      e.ship_no ASC,
                      e.target_kind ASC NULLS LAST,
                      e.target_key ASC NULLS LAST,
                      e.source_row_no ASC,
                      e.line_kind ASC,
                      e.line_id ASC
            """
        ),
        params,
    ).fetchall()


def _expected_bucket_from_adjustment(row: Any) -> tuple[str, str, str, str | None]:
    key = {
        "PALLET": row.pallet_no,
        "DRAWING": row.drawing_no,
        "MANUAL": row.item_name,
    }[row.target_kind]
    return (row.target_kind, row.ship_no, key, row.material_spec)


def _synthetic_expected_row(
    *,
    warehouse_id: int,
    delivery_note_no: str,
    target_kind: str,
    ship_no: str,
    pallet_no: str | None,
    drawing_no: str | None,
    item_name: str | None,
    material_spec: str | None,
    quantity: Decimal,
    line_kind: str,
    line_id: str,
    synthetic_source: dict[str, Any],
) -> SimpleNamespace:
    target_key = {
        "PALLET": pallet_no,
        "DRAWING": drawing_no,
        "MANUAL": item_name,
    }[target_kind]
    return SimpleNamespace(
        import_id=None,
        warehouse_id=warehouse_id,
        delivery_note_no=delivery_note_no,
        line_kind=line_kind,
        line_id=line_id,
        pallet_group_id=None,
        pool_id=None,
        ship_no=ship_no,
        pallet_no=pallet_no,
        pallet_description=material_spec,
        drawing_no=drawing_no,
        drawing_no_key=drawing_no,
        item_name=item_name,
        unit=None,
        listed_quantity=quantity,
        source_row_no=0,
        material_spec=material_spec,
        pallet_no_key=pallet_no,
        target_kind=target_kind,
        target_key=target_key,
        effective_quantity=quantity,
        _synthetic_source=synthetic_source,
    )


def _fetch_expected_rows(
    db,
    *,
    warehouse_id: int,
    delivery_note_no: str | None = None,
) -> list[Any]:
    """Return raw imports plus B186 adjustments, minus used-out expectations.

    A RESHIP/REASSIGN/ADD_EXPECTED target can be a note with no import at all.
    Incoming RESHIP expectations and outgoing REASSIGN deductions are separate
    ledger entries; a RESHIP from an already CLOSED source never subtracts
    from that source's frozen history. Row copies keep the original
    ``listed_quantity`` for source snapshots and carry a separate
    ``effective_quantity`` for all new calculations.
    """

    raw_rows = _fetch_raw_expected_rows(
        db, warehouse_id=warehouse_id, delivery_note_no=delivery_note_no
    )
    rows: list[Any] = []
    for raw in raw_rows:
        data = dict(raw._mapping)
        data["effective_quantity"] = Decimal(data["listed_quantity"])
        rows.append(SimpleNamespace(**data))

    params: dict[str, Any] = {"warehouse_id": warehouse_id}
    transfer_where = "WHERE warehouse_id = :warehouse_id"
    manual_where = "WHERE warehouse_id = :warehouse_id"
    outgoing_where = "WHERE warehouse_id = :warehouse_id"
    if delivery_note_no is not None:
        params["delivery_note_no"] = delivery_note_no
        transfer_where += " AND to_delivery_note_no = :delivery_note_no"
        manual_where += " AND delivery_note_no = :delivery_note_no"
        outgoing_where += " AND from_delivery_note_no = :delivery_note_no"

    incoming_transfers = db.execute(
        text(
            f"""
            SELECT transfer_id, warehouse_id, kind, source_exception_id,
                   from_delivery_note_no, to_delivery_note_no, target_kind,
                   ship_no, pallet_no, drawing_no, item_name, material_spec,
                   quantity, created_by, created_at
              FROM shipyard_prewarehouse_inbound_expected_transfers
              {transfer_where}
             ORDER BY created_at ASC, transfer_id ASC
            """
        ),
        params,
    ).fetchall()
    for transfer in incoming_transfers:
        rows.append(
            _synthetic_expected_row(
                warehouse_id=int(transfer.warehouse_id),
                delivery_note_no=transfer.to_delivery_note_no,
                target_kind=transfer.target_kind,
                ship_no=transfer.ship_no,
                pallet_no=transfer.pallet_no,
                drawing_no=transfer.drawing_no,
                item_name=transfer.item_name,
                material_spec=transfer.material_spec,
                quantity=Decimal(transfer.quantity),
                line_kind="EXPECTED_TRANSFER",
                line_id=str(transfer.transfer_id),
                synthetic_source={
                    "source_kind": "EXPECTED_TRANSFER",
                    "transfer_id": str(transfer.transfer_id),
                    "kind": transfer.kind,
                    "source_exception_id": str(transfer.source_exception_id),
                    "from_delivery_note_no": transfer.from_delivery_note_no,
                    "to_delivery_note_no": transfer.to_delivery_note_no,
                    "quantity": _decimal_text(Decimal(transfer.quantity)),
                    "created_by": transfer.created_by,
                    "created_at": _iso(transfer.created_at),
                },
            )
        )

    manual_rows = db.execute(
        text(
            f"""
            SELECT manual_expectation_id, warehouse_id, delivery_note_no,
                   source_exception_id, target_kind, ship_no, pallet_no,
                   drawing_no, item_name, material_spec, quantity,
                   created_by, created_at, note
              FROM shipyard_prewarehouse_inbound_manual_expectations
              {manual_where}
             ORDER BY created_at ASC, manual_expectation_id ASC
            """
        ),
        params,
    ).fetchall()
    for manual in manual_rows:
        rows.append(
            _synthetic_expected_row(
                warehouse_id=int(manual.warehouse_id),
                delivery_note_no=manual.delivery_note_no,
                target_kind=manual.target_kind,
                ship_no=manual.ship_no,
                pallet_no=manual.pallet_no,
                drawing_no=manual.drawing_no,
                item_name=manual.item_name,
                material_spec=manual.material_spec,
                quantity=Decimal(manual.quantity),
                line_kind="MANUAL_EXPECTATION",
                line_id=str(manual.manual_expectation_id),
                synthetic_source={
                    "source_kind": "MANUAL_EXPECTATION",
                    "manual_expectation_id": str(manual.manual_expectation_id),
                    "source_exception_id": str(manual.source_exception_id),
                    "delivery_note_no": manual.delivery_note_no,
                    "quantity": _decimal_text(Decimal(manual.quantity)),
                    "created_by": manual.created_by,
                    "created_at": _iso(manual.created_at),
                    "note": manual.note,
                },
            )
        )

    outgoing = db.execute(
        text(
            f"""
            SELECT transfer_id, from_delivery_note_no, target_kind,
                   ship_no, pallet_no, drawing_no, item_name, material_spec,
                   quantity
              FROM shipyard_prewarehouse_inbound_expected_transfers
              {outgoing_where}
               AND kind = 'REASSIGN'
             ORDER BY created_at ASC, transfer_id ASC
            """
        ),
        params,
    ).fetchall()
    for transfer in outgoing:
        bucket_key = _expected_bucket_from_adjustment(transfer)
        remaining = Decimal(transfer.quantity)
        for row in rows:
            if remaining <= 0:
                break
            if _bucket_key_for_row(row) != bucket_key:
                continue
            available = Decimal(row.effective_quantity)
            if available <= 0:
                continue
            taken = min(available, remaining)
            row.effective_quantity = available - taken
            remaining -= taken
        if remaining > 0:
            raise RuntimeError(
                "前置仓入库预期台账不一致：改单号转出超过有效预期"
            )
    return [row for row in rows if Decimal(row.effective_quantity) > 0]


def _receipt_key_from_row(row: Any) -> tuple[str, str, str, str | None]:
    key = {
        "PALLET": row.pallet_no,
        "DRAWING": row.drawing_no,
        "MANUAL": row.item_name,
    }[row.target_kind]
    return (row.target_kind, row.ship_no, key, row.material_spec)


def _fetch_receipts(db, *, session_id: str) -> list[Any]:
    return db.execute(
        text(
            """
            SELECT receipt_id, event_id, session_id, target_kind, ship_no,
                   pallet_no, drawing_no, item_name, material_spec,
                   actual_quantity, actual_storage_location
              FROM shipyard_prewarehouse_drawing_count_receipts
             WHERE session_id = :session_id
             ORDER BY event_id ASC, target_kind ASC, ship_no ASC,
                      COALESCE(pallet_no, '') ASC,
                      COALESCE(drawing_no, '') ASC,
                      COALESCE(item_name, '') ASC,
                      COALESCE(material_spec, '') ASC,
                      receipt_id ASC
            """
        ),
        {"session_id": session_id},
    ).fetchall()


def _fetch_all_receipt_keys_by_note(
    db, *, warehouse_id: int
) -> dict[str, set[tuple[str, str, str, str | None]]]:
    rows = db.execute(
        text(
            """
            SELECT s.delivery_note_no,
                   r.target_kind, r.ship_no, r.pallet_no, r.drawing_no,
                   r.item_name, r.material_spec
              FROM shipyard_prewarehouse_drawing_count_receipts r
              JOIN shipyard_prewarehouse_drawing_count_sessions s
                ON s.session_id = r.session_id
             WHERE s.warehouse_id = :warehouse_id
            """
        ),
        {"warehouse_id": warehouse_id},
    ).fetchall()
    result: dict[str, set[tuple[str, str, str, str | None]]] = {}
    for row in rows:
        result.setdefault(row.delivery_note_no, set()).add(
            _receipt_key_from_row(row)
        )
    return result


def _fetch_all_sessions(db, *, warehouse_id: int) -> dict[str, Any]:
    rows = db.execute(
        text(
            """
            SELECT session_id, warehouse_id, delivery_note_no, status,
                   opened_by, opened_at, closed_by, closed_at
              FROM shipyard_prewarehouse_drawing_count_sessions
             WHERE warehouse_id = :warehouse_id
            """
        ),
        {"warehouse_id": warehouse_id},
    ).fetchall()
    return {row.delivery_note_no: row for row in rows}


def _target_bucket_key_from_target(
    target_kind: str,
    ship_no: str,
    key: str,
    material_spec: str | None,
) -> tuple[str, str, str, str | None]:
    return (target_kind, ship_no, key, material_spec)


def _bucket_key_for_row(row: Any) -> tuple[str, str, str, str | None]:
    return (row.target_kind, row.ship_no, row.target_key, row.material_spec)


def _build_targets(
    rows: list[Any],
    receipts: list[Any],
) -> list[dict[str, Any]]:
    receipt_by_bucket = {
        _receipt_key_from_row(receipt): receipt for receipt in receipts
    }
    groups: dict[tuple[str, str, str], dict[str, Any]] = {}
    bucket_meta: dict[
        tuple[str, str, str, str | None], dict[str, Any]
    ] = {}
    for row in rows:
        if row.target_kind is None or row.target_kind not in _TARGET_ORDER:
            continue
        target_key = (row.target_kind, row.ship_no, row.target_key)
        target = groups.get(target_key)
        if target is None:
            target = {
                "target_kind": row.target_kind,
                "ship_no": row.ship_no,
                "pallet_no": (
                    row.target_key if row.target_kind == "PALLET" else None
                ),
                "drawing_no": (
                    row.target_key if row.target_kind == "DRAWING" else None
                ),
                "item_name": (
                    row.target_key if row.target_kind == "MANUAL" else None
                ),
                "_full_quantity": Decimal("0"),
                "_buckets": {},
            }
            groups[target_key] = target
        bucket_key = _bucket_key_for_row(row)
        bucket = bucket_meta.get(bucket_key)
        if bucket is None:
            bucket = {
                "material_spec": row.material_spec,
                "_listed_quantity": Decimal("0"),
                "_item_names": set(),
                "_drawing_nos": set(),
            }
            bucket_meta[bucket_key] = bucket
            target["_buckets"][row.material_spec] = bucket
        bucket["_listed_quantity"] += Decimal(row.effective_quantity)
        if row.item_name is not None:
            bucket["_item_names"].add(row.item_name)
        if row.drawing_no_key is not None:
            bucket["_drawing_nos"].add(row.drawing_no_key)

    result: list[dict[str, Any]] = []
    for (target_kind, ship_no, target_key), target in groups.items():
        buckets: list[dict[str, Any]] = []
        for spec in sorted(
            target["_buckets"].keys(),
            key=lambda value: (value is not None, value or ""),
        ):
            bucket = target["_buckets"][spec]
            listed = bucket["_listed_quantity"]
            payload = {
                "material_spec": spec,
                "listed_quantity": _decimal_text(listed),
                "item_names": sorted(bucket["_item_names"]),
                "drawing_nos": sorted(bucket["_drawing_nos"]),
                "registered": False,
            }
            receipt = receipt_by_bucket.get(
                _target_bucket_key_from_target(
                    target_kind, ship_no, target_key, spec
                )
            )
            if receipt is not None:
                payload["registered"] = True
                payload["receipt_id"] = str(receipt.receipt_id)
                payload["registered_quantity"] = _decimal_text(
                    receipt.actual_quantity
                )
            buckets.append(payload)
            target["_full_quantity"] += listed
        target["buckets"] = buckets
        target["full_quantity"] = _decimal_text(target["_full_quantity"])
        del target["_full_quantity"]
        del target["_buckets"]
        result.append(target)
    result.sort(
        key=lambda target: (
            _TARGET_ORDER[target["target_kind"]],
            target["ship_no"],
            target["pallet_no"]
            or target["drawing_no"]
            or target["item_name"]
            or "",
        )
    )
    return result


def _note_stats(
    rows: list[Any], registered_keys: set[tuple[str, str, str, str | None]]
) -> dict[str, Any]:
    bucket_keys = {
        _bucket_key_for_row(row)
        for row in rows
        if row.target_kind is not None
    }
    return {
        "ship_nos": sorted({row.ship_no for row in rows}),
        "bucket_total": len(bucket_keys),
        "bucket_registered": len(bucket_keys & registered_keys),
        "line_total": len(rows),
    }


def _note_payload(
    *,
    warehouse_id: int,
    delivery_note_no: str,
    stats: dict[str, Any],
    session: Any | None,
) -> dict[str, Any]:
    return {
        "session_id": str(session.session_id) if session is not None else None,
        "warehouse_id": warehouse_id,
        "delivery_note_no": delivery_note_no,
        "status": session.status if session is not None else "NOT_STARTED",
        "ship_nos": stats["ship_nos"],
        "bucket_total": stats["bucket_total"],
        "bucket_registered": stats["bucket_registered"],
        "bucket_unregistered": (
            stats["bucket_total"] - stats["bucket_registered"]
        ),
        "line_total": stats["line_total"],
        "opened_by": session.opened_by if session is not None else None,
        "opened_at": _iso(session.opened_at) if session is not None else None,
        "closed_by": session.closed_by if session is not None else None,
        "closed_at": _iso(session.closed_at) if session is not None else None,
    }


def list_prewarehouse_drawing_delivery_notes(
    db,
    *,
    warehouse_id: int,
    limit: int = 200,
    offset: int = 0,
) -> dict[str, Any]:
    """List delivery notes with object×spec bucket counts and status."""

    rows = _fetch_expected_rows(db, warehouse_id=warehouse_id)
    receipt_keys = _fetch_all_receipt_keys_by_note(
        db, warehouse_id=warehouse_id
    )
    sessions = _fetch_all_sessions(db, warehouse_id=warehouse_id)
    rows_by_note: dict[str, list[Any]] = {}
    for row in rows:
        note = row.delivery_note_no
        if note is None or not str(note).strip():
            continue
        rows_by_note.setdefault(note, []).append(row)
    notes: list[dict[str, Any]] = []
    for note in sorted(rows_by_note):
        note_rows = rows_by_note[note]
        stats = _note_stats(note_rows, receipt_keys.get(note, set()))
        notes.append(
            _note_payload(
                warehouse_id=warehouse_id,
                delivery_note_no=note,
                stats=stats,
                session=sessions.get(note),
            )
        )
    return {
        "warehouse_id": warehouse_id,
        "delivery_notes": notes[offset : offset + limit],
        "total": len(notes),
        "limit": limit,
        "offset": offset,
    }


def get_prewarehouse_drawing_count_session_warehouse_id(
    db, *, session_id: str
) -> int | None:
    row = db.execute(
        text(
            """
            SELECT warehouse_id
              FROM shipyard_prewarehouse_drawing_count_sessions
             WHERE session_id = :session_id
            """
        ),
        {"session_id": session_id},
    ).fetchone()
    return int(row.warehouse_id) if row is not None else None


def _fetch_session(db, *, session_id: str) -> Any | None:
    return db.execute(
        text(
            """
            SELECT session_id, warehouse_id, delivery_note_no, status,
                   opened_by, opened_at, closed_by, closed_at
              FROM shipyard_prewarehouse_drawing_count_sessions
             WHERE session_id = :session_id
            """
        ),
        {"session_id": session_id},
    ).fetchone()


def _fetch_events(db, *, session_id: str) -> list[Any]:
    return db.execute(
        text(
            """
            SELECT e.event_id, e.warehouse_id, e.session_id, e.entry_mode,
                   e.reported_quantity, e.ship_no, e.pallet_no, e.drawing_no,
                   e.item_name, e.recorded_by, e.recorded_at
              FROM shipyard_prewarehouse_drawing_count_events e
             WHERE e.session_id = :session_id
               AND NOT EXISTS (
                   SELECT 1
                     FROM shipyard_prewarehouse_unexpected_receipts ur
                    WHERE ur.event_id = e.event_id
               )
             ORDER BY e.recorded_at ASC, e.event_id ASC
            """
        ),
        {"session_id": session_id},
    ).fetchall()


def _registration_payloads(
    db,
    *,
    session_id: str,
    events: list[Any],
    receipts: list[Any],
) -> list[dict[str, Any]]:
    photos_by_event = list_prewarehouse_drawing_label_photos_for_session(
        db, session_id=session_id
    )
    receipts_by_event: dict[str, list[Any]] = {}
    for receipt in receipts:
        receipts_by_event.setdefault(str(receipt.event_id), []).append(receipt)
    result: list[dict[str, Any]] = []
    for event in events:
        event_id = str(event.event_id)
        allocations = [
            {
                "receipt_id": str(receipt.receipt_id),
                "target_kind": receipt.target_kind,
                "pallet_no": receipt.pallet_no,
                "drawing_no": receipt.drawing_no,
                "item_name": receipt.item_name,
                "material_spec": receipt.material_spec,
                "actual_quantity": _decimal_text(receipt.actual_quantity),
                "actual_storage_location": receipt.actual_storage_location,
            }
            for receipt in receipts_by_event.get(event_id, [])
        ]
        result.append(
            {
                "event_id": event_id,
                "entry_mode": event.entry_mode,
                "reported_quantity": _decimal_text(event.reported_quantity),
                "ship_no": event.ship_no,
                "pallet_no": event.pallet_no,
                "drawing_no": event.drawing_no,
                "item_name": event.item_name,
                "recorded_by": event.recorded_by,
                "recorded_at": _iso(event.recorded_at),
                "allocations": allocations,
                "label_photos": photos_by_event.get(event_id, []),
            }
        )
    return result


def _read_session_detail(db, *, session_id: str) -> dict[str, Any] | None:
    session = _fetch_session(db, session_id=session_id)
    if session is None:
        return None
    from services.shipyard.prewarehouse_inbound_exception_service import (
        list_unexpected_receipts_for_session,
    )

    warehouse_id = int(session.warehouse_id)
    rows = _fetch_expected_rows(
        db,
        warehouse_id=warehouse_id,
        delivery_note_no=session.delivery_note_no,
    )
    receipts = _fetch_receipts(db, session_id=session_id)
    registered_keys = {
        _receipt_key_from_row(receipt) for receipt in receipts
    }
    stats = _note_stats(rows, registered_keys)
    events = _fetch_events(db, session_id=session_id)
    return {
        "session": _note_payload(
            warehouse_id=warehouse_id,
            delivery_note_no=session.delivery_note_no,
            stats=stats,
            session=session,
        ),
        "targets": _build_targets(rows, receipts),
        "registrations": _registration_payloads(
            db, session_id=session_id, events=events, receipts=receipts
        ),
        "unexpected_receipts": list_unexpected_receipts_for_session(
            db, session_id=session_id
        ),
    }


def get_prewarehouse_drawing_count_session(
    db, *, session_id: str
) -> dict[str, Any] | None:
    return _read_session_detail(db, session_id=session_id)


def open_prewarehouse_drawing_count_session(
    db,
    *,
    warehouse_id: int,
    delivery_note_no: Any,
    opened_by: str,
) -> tuple[dict[str, Any], bool, str]:
    """Create one OPEN session per warehouse+note, or return the existing one."""

    note = _normalize_delivery_note_no(delivery_note_no)
    expected_rows = _fetch_expected_rows(
        db, warehouse_id=warehouse_id, delivery_note_no=note
    )
    if not expected_rows:
        raise PreWarehouseDeliveryNoteNotFoundError(
            "该仓没有此送货单的待清点物资行",
            {"warehouse_id": warehouse_id, "delivery_note_no": note},
        )

    try:
        inserted = db.execute(
            text(
                """
                INSERT INTO shipyard_prewarehouse_drawing_count_sessions
                    (warehouse_id, delivery_note_no, status, opened_by)
                VALUES
                    (:warehouse_id, :delivery_note_no, 'OPEN', :opened_by)
                ON CONFLICT (warehouse_id, delivery_note_no) DO NOTHING
                RETURNING session_id
                """
            ),
            {
                "warehouse_id": warehouse_id,
                "delivery_note_no": note,
                "opened_by": opened_by,
            },
        ).fetchone()
        if inserted is not None:
            session_id = str(inserted.session_id)
            detail = _read_session_detail(db, session_id=session_id)
            if detail is None:
                raise RuntimeError("新建图号清点会话后无法读取会话状态")
            write_audit_log(
                db,
                action_type=ACTION_SHIPYARD_PREWAREHOUSE_DRAWING_COUNT_SESSION_OPENED,
                entity_type="shipyard_prewarehouse_drawing_count_session",
                entity_id=0,
                user_id=opened_by,
                warehouse_id=warehouse_id,
                details={
                    "session_id": session_id,
                    "delivery_note_no": note,
                    "status": "OPEN",
                },
            )
            db.commit()
            return detail, True, "created"

        existing = db.execute(
            text(
                """
                SELECT session_id, status
                  FROM shipyard_prewarehouse_drawing_count_sessions
                 WHERE warehouse_id = :warehouse_id
                   AND delivery_note_no = :delivery_note_no
                """
            ),
            {"warehouse_id": warehouse_id, "delivery_note_no": note},
        ).fetchone()
        if existing is None:
            raise RuntimeError("图号清点会话并发创建后未能读取既有会话")
        if existing.status == "CLOSED":
            raise PreWarehouseDrawingCountSessionClosedError(
                "该送货单清点已结束，不能重新打开",
                {
                    "session_id": str(existing.session_id),
                    "delivery_note_no": note,
                    "status": "CLOSED",
                },
            )
        detail = _read_session_detail(db, session_id=str(existing.session_id))
        if detail is None:
            raise RuntimeError("既有图号清点会话无法读取状态")
        return detail, False, "already_open"
    except IntegrityError:
        db.rollback()
        raise
    except Exception:
        db.rollback()
        raise


def _diagnostic(code: str, message: str, **extra: Any) -> dict[str, Any]:
    return {"code": code, "message": message, **extra}


def _read_bounded_text(
    payload: dict[str, Any],
    *,
    field: str,
    diagnostic_code: str,
    max_length: int,
    diagnostics: list[dict[str, Any]],
    allow_blank: bool = False,
) -> str | None:
    value = payload.get(field)
    if not isinstance(value, str):
        diagnostics.append(
            _diagnostic(diagnostic_code, f"{field} 必须是字符串", field=field)
        )
        return None
    normalized = value.strip()
    if not normalized:
        if not allow_blank:
            diagnostics.append(
                _diagnostic(diagnostic_code, f"{field} 不能为空或纯空白", field=field)
            )
        return None
    if len(normalized) > max_length:
        diagnostics.append(
            _diagnostic(diagnostic_code, f"{field} 最多 {max_length} 个字符", field=field)
        )
        return None
    if "\x00" in normalized:
        diagnostics.append(
            _diagnostic(diagnostic_code, f"{field} 不能包含 NUL 字符", field=field)
        )
        return None
    return normalized


def _read_optional_bounded_text(
    payload: dict[str, Any],
    *,
    field: str,
    diagnostic_code: str,
    max_length: int,
    diagnostics: list[dict[str, Any]],
) -> str | None:
    value = payload.get(field)
    if value is None:
        return None
    if not isinstance(value, str):
        diagnostics.append(
            _diagnostic(diagnostic_code, f"{field} 必须是字符串或 null", field=field)
        )
        return None
    normalized = value.strip()
    if not normalized:
        return None
    if len(normalized) > max_length:
        diagnostics.append(
            _diagnostic(diagnostic_code, f"{field} 最多 {max_length} 个字符", field=field)
        )
        return None
    if "\x00" in normalized:
        diagnostics.append(
            _diagnostic(diagnostic_code, f"{field} 不能包含 NUL 字符", field=field)
        )
        return None
    return normalized


def _normalize_registration_payload(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise PreWarehouseDrawingCountRegistrationValidationError(
            "入库登记请求体必须是 JSON 对象，整条未写入",
            {
                "diagnostics": [
                    _diagnostic(
                        "INVALID_REGISTRATION_BODY", "请求体必须是 JSON 对象"
                    )
                ]
            },
        )

    diagnostics: list[dict[str, Any]] = []
    for field in sorted(set(payload) - _REGISTRATION_FIELDS):
        diagnostics.append(
            _diagnostic(
                "UNKNOWN_FIELD",
                "登记请求只接受 entry_mode、ship_no、pallet_no、drawing_no、"
                "item_name、reported_quantity、allocations、label_photo_ids",
                field=field,
            )
        )

    entry_mode = payload.get("entry_mode")
    if entry_mode not in _ENTRY_MODES:
        diagnostics.append(
            _diagnostic(
                "INVALID_ENTRY_MODE",
                "entry_mode 必须是 PALLET、DRAWING 或 MANUAL",
                field="entry_mode",
            )
        )

    ship_no = _read_bounded_text(
        payload,
        field="ship_no",
        diagnostic_code="INVALID_SHIP_NO",
        max_length=255,
        diagnostics=diagnostics,
    )

    selection_key: str | None = None
    if entry_mode == "PALLET":
        for other in ("drawing_no", "item_name"):
            if payload.get(other) is not None:
                diagnostics.append(
                    _diagnostic(
                        "WRONG_KIND_FIELD",
                        "PALLET 登记不能夹带 drawing_no 或 item_name",
                        field=other,
                    )
                )
        selection_key = _read_bounded_text(
            payload,
            field="pallet_no",
            diagnostic_code="INVALID_PALLET_NO",
            max_length=128,
            diagnostics=diagnostics,
        )
        if selection_key in ("/", "／"):
            diagnostics.append(
                _diagnostic(
                    "INVALID_PALLET_NO",
                    "PALLET 的 pallet_no 不能是斜杠占位符",
                    field="pallet_no",
                )
            )
            selection_key = None
    elif entry_mode == "DRAWING":
        for other in ("pallet_no", "item_name"):
            if payload.get(other) is not None:
                diagnostics.append(
                    _diagnostic(
                        "WRONG_KIND_FIELD",
                        "DRAWING 登记不能夹带 pallet_no 或 item_name",
                        field=other,
                    )
                )
        selection_key = _read_bounded_text(
            payload,
            field="drawing_no",
            diagnostic_code="INVALID_DRAWING_NO",
            max_length=255,
            diagnostics=diagnostics,
        )
        if selection_key in ("/", "／"):
            diagnostics.append(
                _diagnostic(
                    "INVALID_DRAWING_NO",
                    "DRAWING 的 drawing_no 不能是斜杠占位符",
                    field="drawing_no",
                )
            )
            selection_key = None
    elif entry_mode == "MANUAL":
        for other in ("pallet_no", "drawing_no"):
            if payload.get(other) is not None:
                diagnostics.append(
                    _diagnostic(
                        "WRONG_KIND_FIELD",
                        "MANUAL 登记不能夹带 pallet_no 或 drawing_no",
                        field=other,
                    )
                )
        selection_key = _read_bounded_text(
            payload,
            field="item_name",
            diagnostic_code="INVALID_ITEM_NAME",
            max_length=500,
            diagnostics=diagnostics,
        )

    reported_quantity: Decimal | None = None
    try:
        reported_quantity = _parse_quantity(payload.get("reported_quantity"))
    except ValueError as exc:
        diagnostics.append(
            _diagnostic(
                "INVALID_REPORTED_QUANTITY", str(exc), field="reported_quantity"
            )
        )

    raw_allocations = payload.get("allocations")
    if not isinstance(raw_allocations, list) or not raw_allocations:
        diagnostics.append(
            _diagnostic(
                "INVALID_ALLOCATIONS",
                "allocations 必须是非空数组，每个对象×规格桶一项",
                field="allocations",
            )
        )
        raw_allocations = raw_allocations if isinstance(raw_allocations, list) else []

    allocations: list[dict[str, Any]] = []
    for index, raw in enumerate(raw_allocations):
        prefix = f"allocations[{index}]"
        if not isinstance(raw, dict):
            diagnostics.append(
                _diagnostic(
                    "INVALID_ALLOCATION",
                    "allocation 必须是 JSON 对象",
                    field=prefix,
                )
            )
            continue
        for field in sorted(set(raw) - _ALLOCATION_FIELDS):
            diagnostics.append(
                _diagnostic(
                    "UNKNOWN_FIELD",
                    "allocation 只接受 target_kind、pallet_no、material_spec、"
                    "actual_quantity、actual_storage_location",
                    field=f"{prefix}.{field}",
                )
            )
        target_kind = raw.get("target_kind")
        if target_kind not in _TARGET_KINDS:
            diagnostics.append(
                _diagnostic(
                    "INVALID_TARGET_KIND",
                    "target_kind 必须是 PALLET、DRAWING 或 MANUAL",
                    field=f"{prefix}.target_kind",
                )
            )
        if entry_mode in ("PALLET", "MANUAL") and target_kind != entry_mode:
            diagnostics.append(
                _diagnostic(
                    "ALLOCATION_KIND_MISMATCH",
                    "该 entry_mode 下 allocation.target_kind 必须与 entry_mode 一致",
                    field=f"{prefix}.target_kind",
                )
            )
        elif entry_mode == "DRAWING" and target_kind == "MANUAL":
            diagnostics.append(
                _diagnostic(
                    "ALLOCATION_KIND_MISMATCH",
                    "DRAWING 登记不能分到 MANUAL 桶",
                    field=f"{prefix}.target_kind",
                )
            )

        raw_pallet_no = raw.get("pallet_no")
        allocation_pallet_no: str | None = None
        if target_kind == "PALLET":
            if raw_pallet_no is None:
                if entry_mode == "PALLET":
                    allocation_pallet_no = selection_key
                else:
                    diagnostics.append(
                        _diagnostic(
                            "INVALID_PALLET_NO",
                            "PALLET allocation 必须给出 pallet_no",
                            field=f"{prefix}.pallet_no",
                        )
                    )
            else:
                allocation_pallet_no = _read_bounded_text(
                    raw,
                    field="pallet_no",
                    diagnostic_code="INVALID_PALLET_NO",
                    max_length=128,
                    diagnostics=diagnostics,
                )
                if allocation_pallet_no in ("/", "／"):
                    diagnostics.append(
                        _diagnostic(
                            "INVALID_PALLET_NO",
                            "PALLET allocation 的 pallet_no 不能是斜杠占位符",
                            field=f"{prefix}.pallet_no",
                        )
                    )
                    allocation_pallet_no = None
            if (
                entry_mode == "PALLET"
                and allocation_pallet_no is not None
                and selection_key is not None
                and allocation_pallet_no != selection_key
            ):
                diagnostics.append(
                    _diagnostic(
                        "PALLET_SELECTION_MISMATCH",
                        "PALLET 登记只能分到选中托盘",
                        field=f"{prefix}.pallet_no",
                    )
                )
        elif raw_pallet_no is not None:
            diagnostics.append(
                _diagnostic(
                    "WRONG_KIND_FIELD",
                    "非 PALLET allocation 不能夹带 pallet_no",
                    field=f"{prefix}.pallet_no",
                )
            )

        if "material_spec" not in raw:
            diagnostics.append(
                _diagnostic(
                    "INVALID_MATERIAL_SPEC",
                    "allocation 必须包含 material_spec（可为 null）",
                    field=f"{prefix}.material_spec",
                )
            )
            material_spec = None
        else:
            material_spec = _read_optional_bounded_text(
                raw,
                field="material_spec",
                diagnostic_code="INVALID_MATERIAL_SPEC",
                max_length=500,
                diagnostics=diagnostics,
            )

        actual_quantity: Decimal | None = None
        try:
            actual_quantity = _parse_quantity(raw.get("actual_quantity"))
        except ValueError as exc:
            diagnostics.append(
                _diagnostic(
                    "INVALID_ACTUAL_QUANTITY",
                    str(exc),
                    field=f"{prefix}.actual_quantity",
                )
            )

        location = _read_bounded_text(
            raw,
            field="actual_storage_location",
            diagnostic_code="INVALID_ACTUAL_STORAGE_LOCATION",
            max_length=255,
            diagnostics=diagnostics,
        )
        allocations.append(
            {
                "target_kind": target_kind,
                "pallet_no": allocation_pallet_no,
                "material_spec": material_spec,
                "actual_quantity": actual_quantity,
                "actual_storage_location": location,
                "_index": index,
            }
        )

    if (
        reported_quantity is not None
        and allocations
        and all(item["actual_quantity"] is not None for item in allocations)
    ):
        allocated_total = sum(
            (item["actual_quantity"] for item in allocations), Decimal("0")
        )
        if allocated_total != reported_quantity:
            diagnostics.append(
                _diagnostic(
                    "REPORTED_QUANTITY_MISMATCH",
                    "allocations 实收数量之和必须等于 reported_quantity",
                    field="reported_quantity",
                )
            )

    seen_buckets: set[tuple[str, str | None, str | None]] = set()
    for item in allocations:
        if item["target_kind"] not in _TARGET_KINDS:
            continue
        bucket_key = (
            item["target_kind"],
            item["pallet_no"] if item["target_kind"] == "PALLET" else None,
            item["material_spec"],
        )
        if bucket_key in seen_buckets:
            diagnostics.append(
                _diagnostic(
                    "DUPLICATE_BUCKET",
                    "同一对象×规格桶不能在本次登记中重复出现",
                    field=f"allocations[{item['_index']}]",
                )
            )
        seen_buckets.add(bucket_key)

    label_photo_ids: list[str] = []
    raw_label_photo_ids = payload.get("label_photo_ids", [])
    if not isinstance(raw_label_photo_ids, list):
        diagnostics.append(
            _diagnostic(
                "INVALID_LABEL_PHOTO_IDS",
                "label_photo_ids 必须是照片 id 数组",
                field="label_photo_ids",
            )
        )
    else:
        seen_photo_ids: set[str] = set()
        for index, raw_photo_id in enumerate(raw_label_photo_ids):
            field = f"label_photo_ids[{index}]"
            if not isinstance(raw_photo_id, str) or not raw_photo_id.strip():
                diagnostics.append(
                    _diagnostic(
                        "INVALID_LABEL_PHOTO_ID",
                        "label_photo_ids 中每项必须是 UUID 字符串",
                        field=field,
                    )
                )
                continue
            try:
                photo_id = str(UUID(raw_photo_id.strip()))
            except (ValueError, AttributeError):
                diagnostics.append(
                    _diagnostic(
                        "INVALID_LABEL_PHOTO_ID",
                        "label_photo_ids 中每项必须是 UUID 字符串",
                        field=field,
                    )
                )
                continue
            if photo_id in seen_photo_ids:
                diagnostics.append(
                    _diagnostic(
                        "DUPLICATE_LABEL_PHOTO_ID",
                        "同一张照片不能在登记中重复出现",
                        field=field,
                        photo_id=photo_id,
                    )
                )
                continue
            seen_photo_ids.add(photo_id)
            label_photo_ids.append(photo_id)

    if diagnostics:
        raise PreWarehouseDrawingCountRegistrationValidationError(
            "入库登记数据校验失败，整条未写入",
            {"diagnostics": diagnostics},
        )
    assert entry_mode in _ENTRY_MODES
    assert ship_no is not None
    assert selection_key is not None
    assert reported_quantity is not None
    return {
        "entry_mode": entry_mode,
        "ship_no": ship_no,
        "selection_key": selection_key,
        "reported_quantity": reported_quantity,
        "allocations": [
            {key: value for key, value in item.items() if key != "_index"}
            for item in allocations
        ],
        "label_photo_ids": label_photo_ids,
    }


def _get_session_for_update(db, *, session_id: str):
    return db.execute(
        text(
            """
            SELECT session_id,
                   warehouse_id,
                   delivery_note_no,
                   status,
                   opened_by,
                   opened_at,
                   closed_by,
                   closed_at
              FROM shipyard_prewarehouse_drawing_count_sessions
             WHERE session_id = :session_id
             FOR UPDATE
            """
        ),
        {"session_id": session_id},
    ).fetchone()


def _already_registered_error(
    *,
    session_id: str,
    target_kind: str,
    ship_no: str,
    object_key: str,
    material_spec: str | None,
    receipt_id: str | None = None,
) -> PreWarehouseDrawingCountAlreadyRegisteredError:
    details: dict[str, Any] = {
        "session_id": session_id,
        "target_kind": target_kind,
        "ship_no": ship_no,
        "material_spec": material_spec,
    }
    if target_kind == "PALLET":
        details["pallet_no"] = object_key
    elif target_kind == "DRAWING":
        details["drawing_no"] = object_key
    else:
        details["item_name"] = object_key
    if receipt_id is not None:
        details["receipt_id"] = receipt_id
    return PreWarehouseDrawingCountAlreadyRegisteredError(
        "该会话的对象×规格桶已经登记，不能再次覆盖",
        details,
    )


def _bucket_for_target(
    target: dict[str, Any], material_spec: str | None
) -> dict[str, Any] | None:
    return next(
        (
            bucket
            for bucket in target["buckets"]
            if bucket["material_spec"] == material_spec
        ),
        None,
    )


def _find_target(
    targets: list[dict[str, Any]],
    *,
    target_kind: str,
    ship_no: str,
    object_key: str,
) -> dict[str, Any] | None:
    field = {
        "PALLET": "pallet_no",
        "DRAWING": "drawing_no",
        "MANUAL": "item_name",
    }[target_kind]
    return next(
        (
            target
            for target in targets
            if target["target_kind"] == target_kind
            and target["ship_no"] == ship_no
            and target[field] == object_key
        ),
        None,
    )


def _validation_error(diagnostics: list[dict[str, Any]]) -> Exception:
    return PreWarehouseDrawingCountRegistrationValidationError(
        "入库登记分桶不在本会话候选中，整条未写入",
        {"diagnostics": diagnostics},
    )


def record_prewarehouse_drawing_count_registration(
    db,
    *,
    session_id: str,
    payload: Any,
    recorded_by: str,
) -> dict[str, Any]:
    """Register one event of object×spec allocations atomically."""

    session_probe = _fetch_session(db, session_id=session_id)
    if session_probe is None:
        raise PreWarehouseDrawingCountSessionNotFoundError("前置仓图号清点会话不存在")
    _lock_inbound_warehouse(db, warehouse_id=int(session_probe.warehouse_id))
    session = _get_session_for_update(db, session_id=session_id)
    if session is None:
        raise PreWarehouseDrawingCountSessionNotFoundError("前置仓图号清点会话不存在")
    if session.status == "CLOSED":
        raise PreWarehouseDrawingCountSessionClosedError(
            "该送货单清点已结束，不能继续登记",
            {
                "session_id": str(session.session_id),
                "delivery_note_no": session.delivery_note_no,
                "status": "CLOSED",
            },
        )

    try:
        normalized = _normalize_registration_payload(payload)
        entry_mode = normalized["entry_mode"]
        ship_no = normalized["ship_no"]
        selection_key = normalized["selection_key"]
        reported_quantity = normalized["reported_quantity"]
        label_photo_ids = normalized["label_photo_ids"]

        rows = _fetch_expected_rows(
            db,
            warehouse_id=int(session.warehouse_id),
            delivery_note_no=session.delivery_note_no,
        )
        receipts = _fetch_receipts(db, session_id=session_id)
        targets = _build_targets(rows, receipts)

        if entry_mode == "PALLET":
            selected = _find_target(
                targets,
                target_kind="PALLET",
                ship_no=ship_no,
                object_key=selection_key,
            )
            if selected is None:
                raise PreWarehouseDrawingGroupNotFoundError(
                    "登记对象不属于本会话当前送货单的候选托盘",
                    {"target_kind": "PALLET", "ship_no": ship_no, "pallet_no": selection_key},
                )
            allowed_kind = "PALLET"
        elif entry_mode == "MANUAL":
            selected = _find_target(
                targets,
                target_kind="MANUAL",
                ship_no=ship_no,
                object_key=selection_key,
            )
            if selected is None:
                raise PreWarehouseDrawingGroupNotFoundError(
                    "登记对象不属于本会话当前送货单的人工候选",
                    {"target_kind": "MANUAL", "ship_no": ship_no, "item_name": selection_key},
                )
            allowed_kind = "MANUAL"
        else:
            candidate_pallets = sorted(
                {
                    row.pallet_no_key
                    for row in rows
                    if row.target_kind == "PALLET"
                    and row.ship_no == ship_no
                    and row.drawing_no_key == selection_key
                }
            )
            if candidate_pallets:
                allowed_kind = "PALLET"
                selected = None
            else:
                selected = _find_target(
                    targets,
                    target_kind="DRAWING",
                    ship_no=ship_no,
                    object_key=selection_key,
                )
                if selected is None:
                    raise PreWarehouseDrawingGroupNotFoundError(
                        "该图号在本会话当前送货单没有候选托盘或无托盘 DRAWING 桶",
                        {"target_kind": "DRAWING", "ship_no": ship_no, "drawing_no": selection_key},
                    )
                allowed_kind = "DRAWING"

        resolved: list[dict[str, Any]] = []
        diagnostics: list[dict[str, Any]] = []
        for index, allocation in enumerate(normalized["allocations"]):
            target_kind = allocation["target_kind"]
            if target_kind != allowed_kind:
                diagnostics.append(
                    _diagnostic(
                        "NOT_A_CANDIDATE",
                        "该登记只能分到本会话允许的候选桶",
                        field=f"allocations[{index}].target_kind",
                        target_kind=target_kind,
                    )
                )
                continue
            if target_kind == "PALLET":
                pallet_no = allocation["pallet_no"]
                if entry_mode == "PALLET":
                    if pallet_no != selection_key:
                        diagnostics.append(
                            _diagnostic(
                                "NOT_A_CANDIDATE",
                                "PALLET 登记只能分到选中托盘",
                                field=f"allocations[{index}].pallet_no",
                                pallet_no=pallet_no,
                            )
                        )
                        continue
                    target = selected
                else:
                    if pallet_no not in candidate_pallets:
                        diagnostics.append(
                            _diagnostic(
                                "NOT_A_CANDIDATE",
                                "该托盘不是选中图号的候选托盘",
                                field=f"allocations[{index}].pallet_no",
                                pallet_no=pallet_no,
                            )
                        )
                        continue
                    target = _find_target(
                        targets,
                        target_kind="PALLET",
                        ship_no=ship_no,
                        object_key=pallet_no,
                    )
            else:
                target = selected
            if target is None:
                diagnostics.append(
                    _diagnostic(
                        "NOT_A_CANDIDATE",
                        "该对象不是本会话的候选对象",
                        field=f"allocations[{index}]",
                    )
                )
                continue
            bucket = _bucket_for_target(target, allocation["material_spec"])
            if bucket is None:
                diagnostics.append(
                    _diagnostic(
                        "NOT_A_CANDIDATE",
                        "该物资规格不是此对象的候选规格桶",
                        field=f"allocations[{index}].material_spec",
                        material_spec=allocation["material_spec"],
                    )
                )
                continue
            object_key = (
                target["pallet_no"]
                or target["drawing_no"]
                or target["item_name"]
            )
            resolved.append(
                {
                    **allocation,
                    "object_key": object_key,
                    "target": target,
                    "bucket": bucket,
                    "receipt_id": bucket.get("receipt_id"),
                }
            )
        if diagnostics:
            raise _validation_error(diagnostics)

        duplicate = next(
            (item for item in resolved if item["bucket"]["registered"]), None
        )
        if duplicate is not None:
            raise _already_registered_error(
                session_id=session_id,
                target_kind=duplicate["target_kind"],
                ship_no=ship_no,
                object_key=duplicate["object_key"],
                material_spec=duplicate["material_spec"],
                receipt_id=duplicate["receipt_id"],
            )

        if label_photo_ids:
            _locked_photos, not_usable, already_bound = (
                lock_prewarehouse_drawing_label_photos_for_registration(
                    db,
                    session_id=session_id,
                    warehouse_id=int(session.warehouse_id),
                    photo_ids=label_photo_ids,
                )
            )
            photo_diagnostics = [
                _diagnostic(
                    "LABEL_PHOTO_NOT_USABLE",
                    "照片不存在、不属于本会话或当前仓库",
                    field="label_photo_ids",
                    photo_id=photo_id,
                )
                for photo_id in not_usable
            ]
            photo_diagnostics.extend(
                _diagnostic(
                    "LABEL_PHOTO_ALREADY_BOUND",
                    "照片已经绑定到另一条登记，不能挪走",
                    field="label_photo_ids",
                    photo_id=photo_id,
                )
                for photo_id in already_bound
            )
            if photo_diagnostics:
                raise _validation_error(photo_diagnostics)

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
                "warehouse_id": int(session.warehouse_id),
                "session_id": session_id,
                "entry_mode": entry_mode,
                "reported_quantity": reported_quantity,
                "ship_no": ship_no,
                "selection_key": selection_key,
                "recorded_by": recorded_by,
            },
        ).fetchone()
        if inserted_event is None:
            raise RuntimeError("入库登记事件插入未返回 event_id")
        event_id = str(inserted_event.event_id)

        rows_by_bucket: dict[
            tuple[str, str, str, str | None], list[Any]
        ] = {}
        for row in rows:
            if (
                row.target_kind is None
                or row.line_kind not in ("PALLET_ITEM", "POOL_LINE")
            ):
                continue
            rows_by_bucket.setdefault(_bucket_key_for_row(row), []).append(row)

        receipt_payloads: list[dict[str, Any]] = []
        snapshot_details: list[dict[str, Any]] = []
        source_snapshot_count = 0
        for allocation in resolved:
            target_kind = allocation["target_kind"]
            object_key = allocation["object_key"]
            inserted_receipt = db.execute(
                text(
                    """
                    INSERT INTO shipyard_prewarehouse_drawing_count_receipts
                        (event_id, session_id, target_kind, ship_no,
                         pallet_no, drawing_no, item_name, material_spec,
                         actual_quantity, actual_storage_location)
                    VALUES
                        (:event_id, :session_id, :target_kind, :ship_no,
                         CASE WHEN :target_kind = 'PALLET' THEN :object_key END,
                         CASE WHEN :target_kind = 'DRAWING' THEN :object_key END,
                         CASE WHEN :target_kind = 'MANUAL' THEN :object_key END,
                         :material_spec, :actual_quantity,
                         :actual_storage_location)
                    RETURNING receipt_id
                    """
                ),
                {
                    "event_id": event_id,
                    "session_id": session_id,
                    "target_kind": target_kind,
                    "ship_no": ship_no,
                    "object_key": object_key,
                    "material_spec": allocation["material_spec"],
                    "actual_quantity": allocation["actual_quantity"],
                    "actual_storage_location": allocation["actual_storage_location"],
                },
            ).fetchone()
            if inserted_receipt is None:
                raise RuntimeError("入库实收插入未返回 receipt_id")
            receipt_id = str(inserted_receipt.receipt_id)
            bucket_rows = sorted(
                rows_by_bucket.get(
                    (
                        target_kind,
                        ship_no,
                        object_key,
                        allocation["material_spec"],
                    ),
                    [],
                ),
                key=lambda row: (
                    int(row.source_row_no),
                    row.line_kind,
                    str(row.line_id),
                ),
            )
            receipt_payloads.append(
                {
                    "receipt_id": receipt_id,
                    "target_kind": target_kind,
                    "pallet_no": (
                        object_key if target_kind == "PALLET" else None
                    ),
                    "drawing_no": (
                        object_key if target_kind == "DRAWING" else None
                    ),
                    "item_name": (
                        object_key if target_kind == "MANUAL" else None
                    ),
                    "material_spec": allocation["material_spec"],
                    "actual_quantity": _decimal_text(
                        allocation["actual_quantity"]
                    ),
                    "actual_storage_location": allocation[
                        "actual_storage_location"
                    ],
                    "source_snapshot_count": len(bucket_rows),
                }
            )
            for row in bucket_rows:
                inserted_snapshot = db.execute(
                    text(
                        """
                        INSERT INTO shipyard_prewarehouse_drawing_count_receipt_sources
                            (receipt_id, session_id, line_kind,
                             pallet_item_id, pool_line_id, pallet_group_id,
                             pool_id, import_id, source_row_no, pallet_no,
                             pallet_description, drawing_no, item_name, unit,
                             listed_quantity, delivery_note_no)
                        VALUES
                            (:receipt_id, :session_id, :line_kind,
                             CAST(:pallet_item_id AS uuid),
                             CAST(:pool_line_id AS uuid),
                             CAST(:pallet_group_id AS uuid),
                             CAST(:pool_id AS uuid),
                             :import_id, :source_row_no, :pallet_no,
                             :pallet_description, :drawing_no, :item_name,
                             :unit, :listed_quantity, :delivery_note_no)
                        RETURNING snapshot_id
                        """
                    ),
                    {
                        "receipt_id": receipt_id,
                        "session_id": session_id,
                        "line_kind": row.line_kind,
                        "pallet_item_id": (
                            row.line_id
                            if row.line_kind == "PALLET_ITEM"
                            else None
                        ),
                        "pool_line_id": (
                            row.line_id
                            if row.line_kind == "POOL_LINE"
                            else None
                        ),
                        "pallet_group_id": row.pallet_group_id,
                        "pool_id": row.pool_id,
                        "import_id": row.import_id,
                        "source_row_no": int(row.source_row_no),
                        "pallet_no": row.pallet_no,
                        "pallet_description": row.pallet_description,
                        "drawing_no": row.drawing_no,
                        "item_name": row.item_name,
                        "unit": row.unit,
                        "listed_quantity": row.listed_quantity,
                        "delivery_note_no": row.delivery_note_no,
                    },
                ).fetchone()
                if inserted_snapshot is None:
                    raise RuntimeError("实收来源快照插入未返回 snapshot_id")
                snapshot_details.append(
                    {
                        "snapshot_id": str(inserted_snapshot.snapshot_id),
                        "receipt_id": receipt_id,
                        "line_kind": row.line_kind,
                        "line_id": str(row.line_id),
                        "import_id": str(row.import_id),
                        "source_row_no": int(row.source_row_no),
                        "pallet_no": row.pallet_no,
                        "drawing_no": row.drawing_no,
                        "item_name": row.item_name,
                        "listed_quantity": _decimal_text(row.listed_quantity),
                        "delivery_note_no": row.delivery_note_no,
                    }
                )
                source_snapshot_count += 1

        if label_photo_ids:
            bind_prewarehouse_drawing_label_photos(
                db,
                event_id=event_id,
                session_id=session_id,
                warehouse_id=int(session.warehouse_id),
                photo_ids=label_photo_ids,
            )

        write_audit_log(
            db,
            action_type=ACTION_SHIPYARD_PREWAREHOUSE_DRAWING_COUNT_REGISTERED,
            entity_type="shipyard_prewarehouse_drawing_count_event",
            entity_id=0,
            user_id=recorded_by,
            warehouse_id=int(session.warehouse_id),
            details={
                "event_id": event_id,
                "session_id": session_id,
                "delivery_note_no": session.delivery_note_no,
                "entry_mode": entry_mode,
                "reported_quantity": _decimal_text(reported_quantity),
                "ship_no": ship_no,
                "pallet_no": (
                    selection_key if entry_mode == "PALLET" else None
                ),
                "drawing_no": (
                    selection_key if entry_mode == "DRAWING" else None
                ),
                "item_name": (
                    selection_key if entry_mode == "MANUAL" else None
                ),
                "allocations": receipt_payloads,
                "source_snapshot_count": source_snapshot_count,
                "source_snapshots": snapshot_details,
                "label_photo_ids": label_photo_ids,
            },
        )
        detail = _read_session_detail(db, session_id=session_id)
        if detail is None:
            raise RuntimeError("入库登记后无法读取会话状态")
        registration = next(
            (
                item
                for item in detail["registrations"]
                if item["event_id"] == event_id
            ),
            None,
        )
        if registration is None:
            raise RuntimeError("入库登记后无法读取登记事件")
        detail["registration"] = registration
        db.commit()
        return detail
    except IntegrityError as exc:
        db.rollback()
        constraint = _conflict_constraint(exc)
        if constraint in _RECEIPT_UNIQUE_CONSTRAINTS:
            raise PreWarehouseDrawingCountAlreadyRegisteredError(
                "该会话的对象×规格桶已经登记，不能再次覆盖",
                {"session_id": session_id},
            ) from exc
        raise
    except Exception:
        db.rollback()
        raise


def close_prewarehouse_drawing_count_session(
    db,
    *,
    session_id: str,
    closed_by: str,
) -> tuple[dict[str, Any], str]:
    """Close an OPEN session once; repeating on CLOSED changes nothing."""

    session_probe = _fetch_session(db, session_id=session_id)
    if session_probe is None:
        raise PreWarehouseDrawingCountSessionNotFoundError("前置仓图号清点会话不存在")
    _lock_inbound_warehouse(db, warehouse_id=int(session_probe.warehouse_id))
    session = _get_session_for_update(db, session_id=session_id)
    if session is None:
        raise PreWarehouseDrawingCountSessionNotFoundError("前置仓图号清点会话不存在")
    if session.status == "CLOSED":
        detail = _read_session_detail(db, session_id=session_id)
        if detail is None:
            raise RuntimeError("已关闭图号清点会话无法读取状态")
        return detail, "already_closed"

    try:
        db.execute(
            text(
                """
                UPDATE shipyard_prewarehouse_drawing_count_sessions
                   SET status = 'CLOSED',
                       closed_by = :closed_by,
                       closed_at = clock_timestamp()
                 WHERE session_id = :session_id
                   AND status = 'OPEN'
                """
            ),
            {"session_id": session_id, "closed_by": closed_by},
        )
        from services.shipyard.prewarehouse_inbound_exception_service import (
            generate_prewarehouse_inbound_exceptions,
        )

        generated = generate_prewarehouse_inbound_exceptions(
            db, session=session, closed_by=closed_by
        )
        write_audit_log(
            db,
            action_type=ACTION_SHIPYARD_PREWAREHOUSE_DRAWING_COUNT_SESSION_CLOSED,
            entity_type="shipyard_prewarehouse_drawing_count_session",
            entity_id=0,
            user_id=closed_by,
            warehouse_id=int(session.warehouse_id),
            details={
                "session_id": session_id,
                "delivery_note_no": session.delivery_note_no,
                "status": "CLOSED",
                "inbound_exception_count": len(generated),
            },
        )
        detail = _read_session_detail(db, session_id=session_id)
        if detail is None:
            raise RuntimeError("关闭图号清点会话后无法读取状态")
        db.commit()
        return detail, "closed"
    except Exception:
        db.rollback()
        raise

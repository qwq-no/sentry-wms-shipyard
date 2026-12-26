"""Drawing-group prewarehouse counting (B152).

This is a separate write domain from the line-level counting service. A
DRAWING group is all source rows of one delivery note + ship + trimmed
drawing number across pallets, pools, descriptions and item names. A MANUAL
group is one delivery note + ship + trimmed item name for rows without a
usable drawing number. Each group receives one actual total on its header.

The registration child table is an immutable source-line snapshot. It stores
no per-line actual quantity and never touches the legacy receipt/count tables,
item actual quantity, inventory or exceptions.
"""

from __future__ import annotations

import math
import re
import unicodedata
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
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
_GROUP_KINDS = ("DRAWING", "MANUAL")
_REGISTRATION_FIELDS = frozenset(
    {
        "group_kind",
        "ship_no",
        "drawing_no",
        "item_name",
        "actual_quantity",
        "actual_storage_location",
        "label_photo_ids",
    }
)
_RECORD_UNIQUE_CONSTRAINTS = {
    "uq_shipyard_prewarehouse_drawing_count_record_group",
    "uq_shipyard_prewarehouse_drawing_count_line_item",
    "uq_shipyard_prewarehouse_drawing_count_line_pool",
}


# Both expected source kinds are normalised into one projection. The group
# classification is based only on trimmed values: whitespace or a slash (ASCII
# or full-width) is not a drawing number and goes to the manual ship+item key.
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
        g.ship_no,
        g.pallet_no,
        COALESCE(i.pallet_description, g.pallet_description) AS pallet_description,
        i.drawing_no AS raw_drawing_no,
        btrim(i.drawing_no) AS drawing_trimmed,
        btrim(i.item_name) AS item_name,
        i.unit,
        i.listed_quantity,
        i.source_row_no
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
        p.ship_no,
        NULL::varchar(128) AS pallet_no,
        p.specification AS pallet_description,
        l.drawing_no AS raw_drawing_no,
        btrim(l.drawing_no) AS drawing_trimmed,
        btrim(p.item_name) AS item_name,
        l.unit,
        l.listed_quantity,
        l.source_row_no
      FROM shipyard_prewarehouse_pool_lines l
      JOIN shipyard_prewarehouse_pools p
        ON p.pool_id = l.pool_id
),
expected AS (
    SELECT
        br.*,
        CASE
            WHEN br.drawing_trimmed IS NOT NULL
             AND br.drawing_trimmed <> ''
             AND br.drawing_trimmed NOT IN ('/', '／')
                THEN 'DRAWING'
            ELSE 'MANUAL'
        END AS group_kind,
        CASE
            WHEN br.drawing_trimmed IS NOT NULL
             AND br.drawing_trimmed <> ''
             AND br.drawing_trimmed NOT IN ('/', '／')
                THEN br.drawing_trimmed
            ELSE br.item_name
        END AS group_key
      FROM base_rows br
)
"""


_NOTE_STATS_CTE = (
    _EXPECTED_CTE
    + """
, grouped AS (
    SELECT
        warehouse_id,
        delivery_note_no,
        group_kind,
        ship_no,
        group_key,
        COUNT(*)::int AS line_count
      FROM expected
     WHERE delivery_note_no IS NOT NULL
       AND btrim(delivery_note_no) <> ''
     GROUP BY warehouse_id, delivery_note_no, group_kind, ship_no, group_key
),
note_stats AS (
    SELECT
        g.warehouse_id,
        g.delivery_note_no,
        ARRAY_AGG(DISTINCT g.ship_no ORDER BY g.ship_no) AS ship_nos,
        COUNT(*) FILTER (WHERE g.group_kind = 'DRAWING')::int
            AS drawing_total,
        COUNT(*) FILTER (
            WHERE g.group_kind = 'DRAWING' AND r.record_id IS NOT NULL
        )::int AS drawing_registered,
        COUNT(*) FILTER (WHERE g.group_kind = 'MANUAL')::int
            AS manual_total,
        COUNT(*) FILTER (
            WHERE g.group_kind = 'MANUAL' AND r.record_id IS NOT NULL
        )::int AS manual_registered,
        SUM(g.line_count)::int AS line_total
      FROM grouped g
      LEFT JOIN shipyard_prewarehouse_drawing_count_sessions s
        ON s.warehouse_id = g.warehouse_id
       AND s.delivery_note_no = g.delivery_note_no
      LEFT JOIN shipyard_prewarehouse_drawing_count_records r
        ON r.session_id = s.session_id
       AND r.group_kind = g.group_kind
       AND r.ship_no = g.ship_no
       AND r.drawing_key = g.group_key
     GROUP BY g.warehouse_id, g.delivery_note_no
)
"""
)


_NOTE_SELECT = """
SELECT ns.*,
       s.session_id,
       s.status,
       s.opened_by,
       s.opened_at,
       s.closed_by,
       s.closed_at
  FROM note_stats ns
  LEFT JOIN shipyard_prewarehouse_drawing_count_sessions s
    ON s.warehouse_id = ns.warehouse_id
   AND s.delivery_note_no = ns.delivery_note_no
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


def _parse_actual_quantity(value: Any) -> Decimal:
    message = (
        "actual_quantity 必须是有限的非负十进制数，最多 4 位小数，"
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
    if (
        not number.is_finite()
        or number < 0
        or number > _MAX_QUANTITY
    ):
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


def _note_payload(row: Any) -> dict[str, Any]:
    drawing_total = int(row.drawing_total)
    drawing_registered = int(row.drawing_registered or 0)
    manual_total = int(row.manual_total)
    manual_registered = int(row.manual_registered or 0)
    return {
        "session_id": str(row.session_id) if row.session_id is not None else None,
        "warehouse_id": int(row.warehouse_id),
        "delivery_note_no": row.delivery_note_no,
        "status": row.status or "NOT_STARTED",
        "ship_nos": list(row.ship_nos or []),
        "drawing_total": drawing_total,
        "drawing_registered": drawing_registered,
        "drawing_unregistered": drawing_total - drawing_registered,
        "manual_total": manual_total,
        "manual_registered": manual_registered,
        "manual_unregistered": manual_total - manual_registered,
        "line_total": int(row.line_total),
        "opened_by": row.opened_by,
        "opened_at": _iso(row.opened_at),
        "closed_by": row.closed_by,
        "closed_at": _iso(row.closed_at),
    }


def list_prewarehouse_drawing_delivery_notes(
    db,
    *,
    warehouse_id: int,
    limit: int = 200,
    offset: int = 0,
) -> dict[str, Any]:
    """List delivery notes with drawing/manual group counts and status."""

    total = int(
        db.execute(
            text(
                _NOTE_STATS_CTE
                + """
                SELECT COUNT(*)::int
                  FROM note_stats ns
                 WHERE ns.warehouse_id = :warehouse_id
                """
            ),
            {"warehouse_id": warehouse_id},
        ).scalar_one()
    )
    rows = db.execute(
        text(
            _NOTE_STATS_CTE
            + _NOTE_SELECT
            + """
             WHERE ns.warehouse_id = :warehouse_id
             ORDER BY ns.delivery_note_no ASC
             LIMIT :limit OFFSET :offset
            """
        ),
        {
            "warehouse_id": warehouse_id,
            "limit": limit,
            "offset": offset,
        },
    ).fetchall()
    return {
        "warehouse_id": warehouse_id,
        "delivery_notes": [_note_payload(row) for row in rows],
        "total": total,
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


def _get_session_summary(db, *, session_id: str) -> tuple[Any, Any]:
    identity = db.execute(
        text(
            """
            SELECT warehouse_id, delivery_note_no
              FROM shipyard_prewarehouse_drawing_count_sessions
             WHERE session_id = :session_id
            """
        ),
        {"session_id": session_id},
    ).fetchone()
    if identity is None:
        return None, None
    summary = db.execute(
        text(
            _NOTE_STATS_CTE
            + _NOTE_SELECT
            + """
             WHERE ns.warehouse_id = :warehouse_id
               AND ns.delivery_note_no = :delivery_note_no
            """
        ),
        {
            "warehouse_id": int(identity.warehouse_id),
            "delivery_note_no": identity.delivery_note_no,
        },
    ).fetchone()
    return identity, summary


def _add_distinct(values: set[str], value: Any, *, skip_placeholders: bool = False) -> None:
    if not isinstance(value, str):
        return
    text_value = value.strip()
    if not text_value:
        return
    if skip_placeholders and text_value in ("/", "／"):
        return
    values.add(text_value)


def _read_session_groups(
    db,
    *,
    session_id: str,
    warehouse_id: int,
    delivery_note_no: str,
) -> list[dict[str, Any]]:
    rows = db.execute(
        text(
            _EXPECTED_CTE
            + """
            SELECT
                e.group_kind,
                e.group_key,
                e.ship_no,
                e.line_kind,
                e.line_id,
                e.pallet_group_id,
                e.pool_id,
                e.import_id,
                e.source_row_no,
                e.pallet_no,
                e.pallet_description,
                e.raw_drawing_no,
                e.item_name,
                e.unit,
                e.listed_quantity,
                e.delivery_note_no,
                r.record_id,
                r.actual_quantity AS registration_actual_quantity,
                r.actual_storage_location,
                r.recorded_by,
                r.recorded_at
              FROM expected e
              LEFT JOIN shipyard_prewarehouse_drawing_count_sessions s
                ON s.warehouse_id = e.warehouse_id
               AND s.delivery_note_no = e.delivery_note_no
              LEFT JOIN shipyard_prewarehouse_drawing_count_records r
                ON r.session_id = s.session_id
               AND r.group_kind = e.group_kind
               AND r.ship_no = e.ship_no
               AND r.drawing_key = e.group_key
             WHERE e.warehouse_id = :warehouse_id
               AND e.delivery_note_no = :delivery_note_no
             ORDER BY e.ship_no ASC,
                      e.group_kind ASC,
                      e.group_key ASC,
                      e.source_row_no ASC,
                      e.line_kind ASC,
                      e.line_id ASC
            """
        ),
        {
            "warehouse_id": warehouse_id,
            "delivery_note_no": delivery_note_no,
        },
    ).fetchall()

    groups: dict[tuple[str, str, str], dict[str, Any]] = {}
    labels: dict[int, dict[str, set[str]]] = {}
    for row in rows:
        key = (row.group_kind, row.ship_no, row.group_key)
        obj = groups.get(key)
        if obj is None:
            obj = {
                "group_kind": row.group_kind,
                "ship_no": row.ship_no,
                "drawing_no": row.group_key if row.group_kind == "DRAWING" else None,
                "item_name": row.group_key if row.group_kind == "MANUAL" else None,
                "pallet_nos": [],
                "pallet_descriptions": [],
                "item_names": [],
                "line_count": 0,
                "listed_quantity_total": Decimal("0"),
                "registered": row.record_id is not None,
                "lines": [],
            }
            if row.record_id is not None:
                obj["registration"] = {
                    "record_id": str(row.record_id),
                    "actual_quantity": _decimal_text(row.registration_actual_quantity),
                    "actual_storage_location": row.actual_storage_location,
                    "recorded_by": row.recorded_by,
                    "recorded_at": _iso(row.recorded_at),
                }
            groups[key] = obj
            labels[id(obj)] = {
                "pallet_nos": set(),
                "pallet_descriptions": set(),
                "item_names": set(),
            }

        line = {
            "line_kind": row.line_kind,
            "line_id": str(row.line_id),
            "pallet_group_id": (
                str(row.pallet_group_id) if row.pallet_group_id is not None else None
            ),
            "pool_id": str(row.pool_id) if row.pool_id is not None else None,
            "import_id": str(row.import_id),
            "source_row_no": int(row.source_row_no),
            "pallet_no": row.pallet_no,
            "pallet_description": row.pallet_description,
            "drawing_no": row.raw_drawing_no,
            "item_name": row.item_name,
            "unit": row.unit,
            "listed_quantity": _decimal_text(row.listed_quantity),
            "delivery_note_no": row.delivery_note_no,
        }
        obj["lines"].append(line)
        obj["line_count"] += 1
        obj["listed_quantity_total"] += row.listed_quantity
        group_labels = labels[id(obj)]
        _add_distinct(group_labels["pallet_nos"], row.pallet_no, skip_placeholders=True)
        _add_distinct(group_labels["pallet_descriptions"], row.pallet_description)
        _add_distinct(group_labels["item_names"], row.item_name)

    result: list[dict[str, Any]] = []
    for obj in groups.values():
        group_labels = labels[id(obj)]
        obj["pallet_nos"] = sorted(group_labels["pallet_nos"])
        obj["pallet_descriptions"] = sorted(group_labels["pallet_descriptions"])
        obj["item_names"] = sorted(group_labels["item_names"])
        obj["listed_quantity_total"] = _decimal_text(obj["listed_quantity_total"])
        result.append(obj)
    result.sort(
        key=lambda group: (
            1 if group["registered"] else 0,
            group["group_kind"],
            group["ship_no"],
            group["drawing_no"] or group["item_name"] or "",
        )
    )
    photos_by_record = list_prewarehouse_drawing_label_photos_for_session(
        db, session_id=session_id
    )
    for group in result:
        registration = group.get("registration")
        if registration is not None:
            registration["label_photos"] = photos_by_record.get(
                registration["record_id"], []
            )
    return result


def _read_session_detail(db, *, session_id: str) -> dict[str, Any] | None:
    identity, summary = _get_session_summary(db, session_id=session_id)
    if identity is None or summary is None:
        return None
    return {
        "session": _note_payload(summary),
        "groups": _read_session_groups(
            db,
            session_id=session_id,
            warehouse_id=int(identity.warehouse_id),
            delivery_note_no=identity.delivery_note_no,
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
    exists = db.execute(
        text(
            _EXPECTED_CTE
            + """
            SELECT 1
              FROM expected
             WHERE warehouse_id = :warehouse_id
               AND delivery_note_no = :delivery_note_no
             LIMIT 1
            """
        ),
        {"warehouse_id": warehouse_id, "delivery_note_no": note},
    ).fetchone()
    if exists is None:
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


def _normalize_registration_payload(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise PreWarehouseDrawingCountRegistrationValidationError(
            "图号清点登记请求体必须是 JSON 对象，整条未写入",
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
                "登记请求只接受 group_kind、ship_no、drawing_no、item_name、"
                "actual_quantity、actual_storage_location、label_photo_ids",
                field=field,
            )
        )

    group_kind = payload.get("group_kind")
    if group_kind not in _GROUP_KINDS:
        diagnostics.append(
            _diagnostic(
                "INVALID_GROUP_KIND",
                "group_kind 必须是 DRAWING 或 MANUAL",
                field="group_kind",
            )
        )

    ship_no = _read_bounded_text(
        payload,
        field="ship_no",
        diagnostic_code="INVALID_SHIP_NO",
        max_length=255,
        diagnostics=diagnostics,
    )

    group_key: str | None = None
    if group_kind == "DRAWING":
        if payload.get("item_name") is not None:
            diagnostics.append(
                _diagnostic(
                    "WRONG_KIND_FIELD",
                    "DRAWING 登记不能夹带 item_name",
                    field="item_name",
                )
            )
        group_key = _read_bounded_text(
            payload,
            field="drawing_no",
            diagnostic_code="INVALID_DRAWING_NO",
            max_length=255,
            diagnostics=diagnostics,
        )
        if group_key is not None and group_key in ("/", "／"):
            diagnostics.append(
                _diagnostic(
                    "INVALID_DRAWING_NO",
                    "DRAWING 的 drawing_no 不能是斜杠占位符",
                    field="drawing_no",
                )
            )
            group_key = None
    elif group_kind == "MANUAL":
        if payload.get("drawing_no") is not None:
            diagnostics.append(
                _diagnostic(
                    "WRONG_KIND_FIELD",
                    "MANUAL 登记不能夹带 drawing_no",
                    field="drawing_no",
                )
            )
        group_key = _read_bounded_text(
            payload,
            field="item_name",
            diagnostic_code="INVALID_ITEM_NAME",
            max_length=500,
            diagnostics=diagnostics,
        )

    actual_quantity: Decimal | None = None
    try:
        actual_quantity = _parse_actual_quantity(payload.get("actual_quantity"))
    except ValueError as exc:
        diagnostics.append(
            _diagnostic(
                "INVALID_ACTUAL_QUANTITY",
                str(exc),
                field="actual_quantity",
            )
        )

    actual_storage_location = _read_bounded_text(
        payload,
        field="actual_storage_location",
        diagnostic_code="INVALID_ACTUAL_STORAGE_LOCATION",
        max_length=255,
        diagnostics=diagnostics,
    )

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
            "图号清点登记数据校验失败，整条未写入",
            {"diagnostics": diagnostics},
        )
    assert group_kind in _GROUP_KINDS
    assert ship_no is not None
    assert group_key is not None
    assert actual_quantity is not None
    assert actual_storage_location is not None
    return {
        "group_kind": group_kind,
        "ship_no": ship_no,
        "drawing_key": group_key,
        "actual_quantity": actual_quantity,
        "actual_storage_location": actual_storage_location,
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
    group_kind: str,
    ship_no: str,
    drawing_key: str,
    record_id: str | None = None,
) -> PreWarehouseDrawingCountAlreadyRegisteredError:
    details: dict[str, Any] = {
        "session_id": session_id,
        "group_kind": group_kind,
        "ship_no": ship_no,
        "drawing_key": drawing_key,
    }
    if record_id is not None:
        details["record_id"] = record_id
    return PreWarehouseDrawingCountAlreadyRegisteredError(
        "该图号组或人工组已经登记，不能再次覆盖",
        details,
    )


def record_prewarehouse_drawing_count_registration(
    db,
    *,
    session_id: str,
    payload: Any,
    recorded_by: str,
) -> dict[str, Any]:
    """Register one complete group once and snapshot all its source rows."""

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
        group_kind = normalized["group_kind"]
        ship_no = normalized["ship_no"]
        group_key = normalized["drawing_key"]
        actual_quantity = normalized["actual_quantity"]
        location = normalized["actual_storage_location"]
        label_photo_ids = normalized["label_photo_ids"]

        expected_rows = db.execute(
            text(
                _EXPECTED_CTE
                + """
                SELECT line_kind, line_id, pallet_group_id, pool_id, import_id,
                       source_row_no, pallet_no, pallet_description,
                       raw_drawing_no, item_name, unit, listed_quantity,
                       delivery_note_no
                  FROM expected
                 WHERE warehouse_id = :warehouse_id
                   AND delivery_note_no = :delivery_note_no
                   AND group_kind = :group_kind
                   AND ship_no = :ship_no
                   AND group_key = :group_key
                 ORDER BY source_row_no ASC, line_kind ASC, line_id ASC
                """
            ),
            {
                "warehouse_id": int(session.warehouse_id),
                "delivery_note_no": session.delivery_note_no,
                "group_kind": group_kind,
                "ship_no": ship_no,
                "group_key": group_key,
            },
        ).fetchall()
        if not expected_rows:
            raise PreWarehouseDrawingGroupNotFoundError(
                "登记对象不属于本会话当前送货单的完整图号组或人工组",
                {
                    "group_kind": group_kind,
                    "ship_no": ship_no,
                },
            )

        existing = db.execute(
            text(
                """
                SELECT record_id
                  FROM shipyard_prewarehouse_drawing_count_records
                 WHERE session_id = :session_id
                   AND group_kind = :group_kind
                   AND ship_no = :ship_no
                   AND drawing_key = :drawing_key
                """
            ),
            {
                "session_id": session_id,
                "group_kind": group_kind,
                "ship_no": ship_no,
                "drawing_key": group_key,
            },
        ).fetchone()
        if existing is not None:
            raise _already_registered_error(
                session_id=session_id,
                group_kind=group_kind,
                ship_no=ship_no,
                drawing_key=group_key,
                record_id=str(existing.record_id),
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
                raise PreWarehouseDrawingCountRegistrationValidationError(
                    "图号组清点登记中的吊牌照片不可用，整条未写入",
                    {"diagnostics": photo_diagnostics},
                )

        inserted = db.execute(
            text(
                """
                INSERT INTO shipyard_prewarehouse_drawing_count_records
                    (session_id, group_kind, ship_no, drawing_key,
                     actual_quantity, actual_storage_location,
                     recorded_by, recorded_at)
                VALUES
                    (:session_id, :group_kind, :ship_no, :drawing_key,
                     :actual_quantity, :actual_storage_location,
                     :recorded_by, clock_timestamp())
                RETURNING record_id
                """
            ),
            {
                "session_id": session_id,
                "group_kind": group_kind,
                "ship_no": ship_no,
                "drawing_key": group_key,
                "actual_quantity": actual_quantity,
                "actual_storage_location": location,
                "recorded_by": recorded_by,
            },
        ).fetchone()
        if inserted is None:
            raise RuntimeError("图号组清点登记头插入未返回 record_id")
        record_id = str(inserted.record_id)

        for expected in expected_rows:
            pallet_item_id = (
                expected.line_id if expected.line_kind == "PALLET_ITEM" else None
            )
            pool_line_id = (
                expected.line_id if expected.line_kind == "POOL_LINE" else None
            )
            db.execute(
                text(
                    """
                    INSERT INTO shipyard_prewarehouse_drawing_count_lines
                        (record_id, line_kind, pallet_item_id, pool_line_id,
                         pallet_group_id, pool_id, import_id, source_row_no,
                         pallet_no, pallet_description, drawing_no, item_name,
                         unit, listed_quantity, delivery_note_no)
                    VALUES
                        (:record_id, :line_kind,
                         CAST(:pallet_item_id AS uuid),
                         CAST(:pool_line_id AS uuid),
                         CAST(:pallet_group_id AS uuid),
                         CAST(:pool_id AS uuid),
                         :import_id, :source_row_no,
                         :pallet_no, :pallet_description, :drawing_no, :item_name,
                         :unit, :listed_quantity, :delivery_note_no)
                    """
                ),
                {
                    "record_id": record_id,
                    "line_kind": expected.line_kind,
                    "pallet_item_id": pallet_item_id,
                    "pool_line_id": pool_line_id,
                    "pallet_group_id": expected.pallet_group_id,
                    "pool_id": expected.pool_id,
                    "import_id": expected.import_id,
                    "source_row_no": int(expected.source_row_no),
                    "pallet_no": expected.pallet_no,
                    "pallet_description": expected.pallet_description,
                    "drawing_no": expected.raw_drawing_no,
                    "item_name": expected.item_name,
                    "unit": expected.unit,
                    "listed_quantity": expected.listed_quantity,
                    "delivery_note_no": expected.delivery_note_no,
                },
            )

        if label_photo_ids:
            bind_prewarehouse_drawing_label_photos(
                db,
                record_id=record_id,
                session_id=session_id,
                warehouse_id=int(session.warehouse_id),
                photo_ids=label_photo_ids,
            )

        write_audit_log(
            db,
            action_type=ACTION_SHIPYARD_PREWAREHOUSE_DRAWING_COUNT_REGISTERED,
            entity_type="shipyard_prewarehouse_drawing_count_record",
            entity_id=0,
            user_id=recorded_by,
            warehouse_id=int(session.warehouse_id),
            details={
                "record_id": record_id,
                "session_id": session_id,
                "delivery_note_no": session.delivery_note_no,
                "group_kind": group_kind,
                "ship_no": ship_no,
                "group_key": group_key,
                "line_count": len(expected_rows),
                "actual_quantity": _decimal_text(actual_quantity),
                "actual_storage_location": location,
                "label_photo_ids": label_photo_ids,
            },
        )
        detail = _read_session_detail(db, session_id=session_id)
        if detail is None:
            raise RuntimeError("图号组清点登记后无法读取会话状态")
        registration = next(
            (
                group["registration"]
                for group in detail["groups"]
                if group.get("registration", {}).get("record_id") == record_id
            ),
            None,
        )
        if registration is None:
            raise RuntimeError("图号组清点登记后无法读取登记结果")
        detail["registration"] = registration
        db.commit()
        return detail
    except IntegrityError as exc:
        db.rollback()
        constraint = _conflict_constraint(exc)
        if constraint in _RECORD_UNIQUE_CONSTRAINTS:
            closed_or_duplicate = db.execute(
                text(
                    """
                    SELECT r.record_id
                      FROM shipyard_prewarehouse_drawing_count_records r
                     WHERE r.session_id = :session_id
                       AND r.group_kind = :group_kind
                       AND r.ship_no = :ship_no
                       AND r.drawing_key = :drawing_key
                    """
                ),
                {
                    "session_id": session_id,
                    "group_kind": normalized["group_kind"],
                    "ship_no": normalized["ship_no"],
                    "drawing_key": normalized["drawing_key"],
                },
            ).fetchone()
            raise _already_registered_error(
                session_id=session_id,
                group_kind=normalized["group_kind"],
                ship_no=normalized["ship_no"],
                drawing_key=normalized["drawing_key"],
                record_id=(
                    str(closed_or_duplicate.record_id)
                    if closed_or_duplicate is not None
                    else None
                ),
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

"""Delivery-note counting and checklist readiness for the prewarehouse (B148).

This module owns a separate counting domain. It never writes the legacy
``shipyard_prewarehouse_receipts`` or ``shipyard_prewarehouse_items.actual_quantity``
columns, and it never derives stock or exception state from count records.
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
    ACTION_SHIPYARD_PREWAREHOUSE_COUNT_REGISTERED,
    ACTION_SHIPYARD_PREWAREHOUSE_COUNT_SESSION_CLOSED,
    ACTION_SHIPYARD_PREWAREHOUSE_COUNT_SESSION_OPENED,
)
from services.audit_service import write_audit_log
from services.shipyard.errors import (
    PreWarehouseCountAlreadyRegisteredError,
    PreWarehouseCountRegistrationValidationError,
    PreWarehouseCountRequestValidationError,
    PreWarehouseCountSessionClosedError,
    PreWarehouseCountSessionNotFoundError,
    PreWarehouseDeliveryNoteNotFoundError,
)


_QUANTITY_RE = re.compile(
    r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?"
)
_QUANTITY_QUANTUM = Decimal("0.0001")
_MAX_QUANTITY = Decimal("99999999999999.9999")
_OBJECT_TYPES = ("PALLET_GROUP", "POOL")
_RECORD_UNIQUE_CONSTRAINTS = {
    "uq_shipyard_prewarehouse_count_record_pallet",
    "uq_shipyard_prewarehouse_count_record_pool",
    "uq_shipyard_prewarehouse_count_line_item",
    "uq_shipyard_prewarehouse_count_line_pool",
}


_EXPECTED_CTE = """
WITH expected AS (
    SELECT
        i.import_id,
        g.warehouse_id,
        i.delivery_note_no,
        'PALLET_GROUP'::text AS object_type,
        g.group_id AS object_id,
        'PALLET_ITEM'::text AS line_kind,
        i.item_id AS line_id,
        g.ship_no,
        g.pallet_no,
        g.pallet_description,
        NULL::varchar(500) AS item_name,
        NULL::varchar(500) AS specification,
        i.drawing_no,
        i.item_name AS line_item_name,
        i.unit,
        i.listed_quantity,
        i.source_row_no
    FROM shipyard_prewarehouse_items i
    JOIN shipyard_prewarehouse_pallet_groups g
      ON g.group_id = i.group_id
    WHERE g.warehouse_id = :warehouse_id

    UNION ALL

    SELECT
        l.import_id,
        p.warehouse_id,
        l.delivery_note_no,
        'POOL'::text AS object_type,
        p.pool_id AS object_id,
        'POOL_LINE'::text AS line_kind,
        l.line_id,
        p.ship_no,
        NULL::varchar(128) AS pallet_no,
        NULL::varchar(500) AS pallet_description,
        p.item_name,
        p.specification,
        l.drawing_no,
        p.item_name AS line_item_name,
        l.unit,
        l.listed_quantity,
        l.source_row_no
    FROM shipyard_prewarehouse_pool_lines l
    JOIN shipyard_prewarehouse_pools p
      ON p.pool_id = l.pool_id
    WHERE p.warehouse_id = :warehouse_id
)
"""


_NOTE_STATS_CTE = (
    _EXPECTED_CTE
    + """
, usable_expected AS (
    SELECT *
      FROM expected
     WHERE delivery_note_no IS NOT NULL
       AND btrim(delivery_note_no) <> ''
),
count_objects AS (
    SELECT warehouse_id,
           delivery_note_no,
           object_type,
           object_id,
           MIN(ship_no) AS ship_no,
           MIN(pallet_no) AS pallet_no,
           MIN(pallet_description) AS pallet_description,
           MIN(item_name) AS item_name,
           MIN(specification) AS specification,
           COUNT(*)::int AS item_count,
           SUM(listed_quantity) AS listed_quantity_total
      FROM usable_expected
     GROUP BY warehouse_id, delivery_note_no, object_type, object_id
),
object_progress AS (
    SELECT o.*,
           r.record_id
      FROM count_objects o
      LEFT JOIN shipyard_prewarehouse_count_sessions s
        ON s.warehouse_id = o.warehouse_id
       AND s.delivery_note_no = o.delivery_note_no
      LEFT JOIN shipyard_prewarehouse_count_records r
        ON r.session_id = s.session_id
       AND (
            (
                o.object_type = 'PALLET_GROUP'
                AND r.object_type = 'PALLET_GROUP'
                AND r.pallet_group_id = o.object_id
            )
            OR (
                o.object_type = 'POOL'
                AND r.object_type = 'POOL'
                AND r.pool_id = o.object_id
            )
       )
),
note_stats AS (
    SELECT warehouse_id,
           delivery_note_no,
           ARRAY_AGG(DISTINCT ship_no ORDER BY ship_no) AS ship_nos,
           COUNT(*) FILTER (WHERE object_type = 'PALLET_GROUP')::int
               AS pallet_total,
           COUNT(*) FILTER (
               WHERE object_type = 'PALLET_GROUP' AND record_id IS NOT NULL
           )::int AS pallet_registered,
           COUNT(*) FILTER (WHERE object_type = 'POOL')::int AS pool_total,
           COUNT(*) FILTER (
               WHERE object_type = 'POOL' AND record_id IS NOT NULL
           )::int AS pool_registered,
           SUM(item_count)::int AS line_total,
           SUM(item_count) FILTER (WHERE record_id IS NOT NULL)::int
               AS line_registered
      FROM object_progress
     GROUP BY warehouse_id, delivery_note_no
)
"""
)


_SESSION_SELECT = """
SELECT ns.*,
       s.session_id,
       s.status,
       s.opened_by,
       s.opened_at,
       s.closed_by,
       s.closed_at
  FROM note_stats ns
  LEFT JOIN shipyard_prewarehouse_count_sessions s
    ON s.warehouse_id = ns.warehouse_id
   AND s.delivery_note_no = ns.delivery_note_no
"""


_CHECKLIST_CTE = (
    _EXPECTED_CTE
    + """
, line_links AS (
    SELECT e.*,
           s.session_id,
           COALESCE(s.status, 'NOT_STARTED') AS session_status,
           CASE WHEN cr.record_id IS NOT NULL THEN cl.actual_quantity END
               AS recorded_quantity,
           cr.record_id
      FROM expected e
      LEFT JOIN shipyard_prewarehouse_count_sessions s
        ON s.warehouse_id = e.warehouse_id
       AND s.delivery_note_no = e.delivery_note_no
      LEFT JOIN shipyard_prewarehouse_count_lines cl
        ON (e.line_kind = 'PALLET_ITEM' AND cl.pallet_item_id = e.line_id)
        OR (e.line_kind = 'POOL_LINE' AND cl.pool_line_id = e.line_id)
      LEFT JOIN shipyard_prewarehouse_count_records cr
        ON cr.record_id = cl.record_id
       AND cr.session_id = s.session_id
),
line_eval AS (
    SELECT ll.*,
           CASE
               WHEN ll.session_status = 'CLOSED'
                   THEN COALESCE(ll.recorded_quantity, 0)
           END AS actual_quantity,
           (ll.record_id IS NOT NULL) AS registered,
           CASE
               WHEN ll.session_status <> 'CLOSED' THEN 'PENDING'
               WHEN COALESCE(ll.recorded_quantity, 0) < ll.listed_quantity
                   THEN 'SHORTAGE'
               WHEN COALESCE(ll.recorded_quantity, 0) > ll.listed_quantity
                   THEN 'OVER'
               ELSE 'NORMAL'
           END AS outcome
      FROM line_links ll
)
"""
)


_CHECKLIST_SUMMARY = (
    _CHECKLIST_CTE
    + """
SELECT i.import_id,
       i.warehouse_id,
       i.source_file_name,
       i.source_sheet_name,
       i.imported_at,
       COUNT(le.line_id)::int AS line_total,
       COUNT(*) FILTER (WHERE le.outcome = 'PENDING')::int
           AS pending_line_count,
       COUNT(*) FILTER (WHERE le.outcome = 'NORMAL')::int
           AS normal_line_count,
       COUNT(*) FILTER (WHERE le.outcome = 'SHORTAGE')::int
           AS shortage_line_count,
       COUNT(*) FILTER (WHERE le.outcome = 'OVER')::int AS over_line_count,
       COALESCE(SUM(le.listed_quantity), 0) AS listed_quantity_total,
       COALESCE(SUM(le.actual_quantity), 0) AS actual_quantity_total
  FROM shipyard_prewarehouse_imports i
  LEFT JOIN line_eval le ON le.import_id = i.import_id
 WHERE i.warehouse_id = :warehouse_id
"""
)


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
        raise PreWarehouseCountRequestValidationError(
            "delivery_note_no 必须是字符串"
        )
    note = value.strip()
    if not note:
        raise PreWarehouseCountRequestValidationError(
            "delivery_note_no 不能为空或纯空白"
        )
    if len(note) > 128:
        raise PreWarehouseCountRequestValidationError(
            "delivery_note_no 最多 128 个字符"
        )
    if "\x00" in note:
        raise PreWarehouseCountRequestValidationError(
            "delivery_note_no 不能包含 NUL 字符"
        )
    return note


def _note_payload(row: Any) -> dict[str, Any]:
    pallet_total = int(row.pallet_total)
    pallet_registered = int(row.pallet_registered)
    pool_total = int(row.pool_total)
    pool_registered = int(row.pool_registered)
    line_total = int(row.line_total)
    line_registered = int(row.line_registered or 0)
    return {
        "session_id": str(row.session_id) if row.session_id is not None else None,
        "warehouse_id": int(row.warehouse_id),
        "delivery_note_no": row.delivery_note_no,
        "status": row.status or "NOT_STARTED",
        "ship_nos": list(row.ship_nos or []),
        "pallet_total": pallet_total,
        "pallet_registered": pallet_registered,
        "pallet_unregistered": pallet_total - pallet_registered,
        "pool_total": pool_total,
        "pool_registered": pool_registered,
        "pool_unregistered": pool_total - pool_registered,
        "line_total": line_total,
        "line_registered": line_registered,
        "line_unregistered": line_total - line_registered,
        "opened_by": row.opened_by,
        "opened_at": _iso(row.opened_at),
        "closed_by": row.closed_by,
        "closed_at": _iso(row.closed_at),
    }


def _checklist_payload(row: Any) -> dict[str, Any]:
    return {
        "import_id": str(row.import_id),
        "warehouse_id": int(row.warehouse_id),
        "source_file_name": row.source_file_name,
        "source_sheet_name": row.source_sheet_name,
        "line_total": int(row.line_total),
        "pending_line_count": int(row.pending_line_count),
        "normal_line_count": int(row.normal_line_count),
        "shortage_line_count": int(row.shortage_line_count),
        "over_line_count": int(row.over_line_count),
        "listed_quantity_total": _decimal_text(row.listed_quantity_total),
        "actual_quantity_total": _decimal_text(row.actual_quantity_total),
        "imported_at": _iso(row.imported_at),
    }


def list_prewarehouse_delivery_notes(db, *, warehouse_id: int) -> dict[str, Any]:
    """List delivery-note progress derived only from current expected rows."""

    rows = db.execute(
        text(
            _NOTE_STATS_CTE
            + _SESSION_SELECT
            + """
              WHERE ns.warehouse_id = :warehouse_id
              ORDER BY ns.delivery_note_no ASC
            """
        ),
        {"warehouse_id": warehouse_id},
    ).fetchall()
    notes = [_note_payload(row) for row in rows]
    return {"warehouse_id": warehouse_id, "delivery_notes": notes, "total": len(notes)}


def get_prewarehouse_count_session_warehouse_id(
    db, *, session_id: str
) -> int | None:
    row = db.execute(
        text(
            """
            SELECT warehouse_id
              FROM shipyard_prewarehouse_count_sessions
             WHERE session_id = :session_id
            """
        ),
        {"session_id": session_id},
    ).fetchone()
    return int(row.warehouse_id) if row is not None else None


def _get_session_summary(
    db,
    *,
    session_id: str,
) -> tuple[Any, Any]:
    identity = db.execute(
        text(
            """
            SELECT warehouse_id, delivery_note_no
              FROM shipyard_prewarehouse_count_sessions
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
            + _SESSION_SELECT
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


def _read_session_objects(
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
            SELECT e.object_type,
                   e.object_id,
                   e.ship_no,
                   e.pallet_no,
                   e.pallet_description,
                   e.item_name,
                   e.specification,
                   e.line_kind,
                   e.line_id,
                   e.drawing_no,
                   e.line_item_name,
                   e.unit,
                   e.listed_quantity,
                   e.source_row_no,
                   r.record_id,
                   r.actual_storage_location,
                   r.recorded_by,
                   r.recorded_at
              FROM expected e
              LEFT JOIN shipyard_prewarehouse_count_records r
                ON r.session_id = :session_id
               AND (
                    (
                        e.object_type = 'PALLET_GROUP'
                        AND r.object_type = 'PALLET_GROUP'
                        AND r.pallet_group_id = e.object_id
                    )
                    OR (
                        e.object_type = 'POOL'
                        AND r.object_type = 'POOL'
                        AND r.pool_id = e.object_id
                    )
               )
             WHERE e.warehouse_id = :warehouse_id
               AND e.delivery_note_no = :delivery_note_no
             ORDER BY (r.record_id IS NOT NULL) ASC,
                      e.object_type ASC,
                      e.ship_no ASC,
                      e.pallet_no ASC NULLS LAST,
                      e.item_name ASC NULLS LAST,
                      e.specification ASC NULLS LAST,
                      e.object_id ASC,
                      e.source_row_no ASC,
                      e.line_id ASC
            """
        ),
        {
            "session_id": session_id,
            "warehouse_id": warehouse_id,
            "delivery_note_no": delivery_note_no,
        },
    ).fetchall()

    actual_rows = db.execute(
        text(
            """
            SELECT r.record_id,
                   CASE
                       WHEN cl.line_kind = 'PALLET_ITEM' THEN cl.pallet_item_id
                       ELSE cl.pool_line_id
                   END AS expected_line_id,
                   cl.actual_quantity
              FROM shipyard_prewarehouse_count_lines cl
              JOIN shipyard_prewarehouse_count_records r
                ON r.record_id = cl.record_id
             WHERE r.session_id = :session_id
            """
        ),
        {"session_id": session_id},
    ).fetchall()
    actual_by_line = {
        (str(row.record_id), str(row.expected_line_id)): row.actual_quantity
        for row in actual_rows
    }

    objects: dict[tuple[str, str], dict[str, Any]] = {}
    for row in rows:
        object_type = row.object_type
        object_id = str(row.object_id)
        key = (object_type, object_id)
        obj = objects.get(key)
        if obj is None:
            obj = {
                "object_type": object_type,
                "object_id": object_id,
                "ship_no": row.ship_no,
                "pallet_no": row.pallet_no,
                "pallet_description": row.pallet_description,
                "item_name": row.item_name,
                "specification": row.specification,
                "item_count": 0,
                "listed_quantity_total": Decimal("0"),
                "registered": row.record_id is not None,
                "lines": [],
            }
            if row.record_id is not None:
                obj["registration"] = {
                    "record_id": str(row.record_id),
                    "actual_storage_location": row.actual_storage_location,
                    "recorded_by": row.recorded_by,
                    "recorded_at": _iso(row.recorded_at),
                    "lines": [],
                }
            objects[key] = obj
        obj["lines"].append(
            {
                "line_kind": row.line_kind,
                "line_id": str(row.line_id),
                "drawing_no": row.drawing_no,
                "item_name": row.line_item_name,
                "unit": row.unit,
                "listed_quantity": _decimal_text(row.listed_quantity),
            }
        )
        obj["item_count"] += 1
        obj["listed_quantity_total"] += row.listed_quantity

    result = []
    for obj in objects.values():
        obj["listed_quantity_total"] = _decimal_text(obj["listed_quantity_total"])
        registration = obj.get("registration")
        if registration is not None:
            record_id = registration["record_id"]
            registration["lines"] = [
                {
                    "line_id": line["line_id"],
                    "actual_quantity": _decimal_text(
                        actual_by_line[(record_id, line["line_id"])]
                    ),
                }
                for line in obj["lines"]
            ]
        result.append(obj)
    return result


def _read_session_detail(db, *, session_id: str) -> dict[str, Any] | None:
    identity, summary = _get_session_summary(db, session_id=session_id)
    if identity is None or summary is None:
        return None
    return {
        "session": _note_payload(summary),
        "objects": _read_session_objects(
            db,
            session_id=session_id,
            warehouse_id=int(identity.warehouse_id),
            delivery_note_no=identity.delivery_note_no,
        ),
    }


def get_prewarehouse_count_session(db, *, session_id: str) -> dict[str, Any] | None:
    return _read_session_detail(db, session_id=session_id)


def open_prewarehouse_count_session(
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
                INSERT INTO shipyard_prewarehouse_count_sessions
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
                raise RuntimeError("新建清点会话后无法读取会话状态")
            write_audit_log(
                db,
                action_type=ACTION_SHIPYARD_PREWAREHOUSE_COUNT_SESSION_OPENED,
                entity_type="shipyard_prewarehouse_count_session",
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
                  FROM shipyard_prewarehouse_count_sessions
                 WHERE warehouse_id = :warehouse_id
                   AND delivery_note_no = :delivery_note_no
                """
            ),
            {"warehouse_id": warehouse_id, "delivery_note_no": note},
        ).fetchone()
        if existing is None:
            raise RuntimeError("清点会话并发创建后未能读取既有会话")
        if existing.status == "CLOSED":
            raise PreWarehouseCountSessionClosedError(
                "该送货单清点已结束，不能重新打开",
                {
                    "session_id": str(existing.session_id),
                    "delivery_note_no": note,
                    "status": "CLOSED",
                },
            )
        detail = _read_session_detail(db, session_id=str(existing.session_id))
        if detail is None:
            raise RuntimeError("既有清点会话无法读取状态")
        return detail, False, "already_open"
    except IntegrityError:
        db.rollback()
        raise
    except Exception:
        db.rollback()
        raise


def _normalize_registration_payload(
    payload: Any,
) -> tuple[str, str, str, dict[str, Decimal]]:
    if not isinstance(payload, dict):
        raise PreWarehouseCountRegistrationValidationError(
            "清点登记请求体必须是 JSON 对象，整条未写入",
            {
                "diagnostics": [
                    {
                        "code": "INVALID_REGISTRATION_BODY",
                        "message": "请求体必须是 JSON 对象",
                    }
                ]
            },
        )

    diagnostics: list[dict[str, Any]] = []
    object_type = payload.get("object_type")
    if object_type not in _OBJECT_TYPES:
        diagnostics.append(
            {
                "code": "INVALID_OBJECT_TYPE",
                "message": "object_type 必须是 PALLET_GROUP 或 POOL",
            }
        )
        object_type = None

    raw_object_id = payload.get("object_id")
    object_id: str | None = None
    if not isinstance(raw_object_id, str):
        diagnostics.append(
            {
                "code": "INVALID_OBJECT_ID",
                "message": "object_id 必须是 UUID 字符串",
            }
        )
    else:
        try:
            object_id = str(UUID(raw_object_id))
        except (AttributeError, ValueError):
            diagnostics.append(
                {
                    "code": "INVALID_OBJECT_ID",
                    "message": "object_id 必须是 UUID 字符串",
                }
            )

    raw_location = payload.get("actual_storage_location")
    location: str | None = None
    if not isinstance(raw_location, str):
        diagnostics.append(
            {
                "code": "INVALID_ACTUAL_STORAGE_LOCATION",
                "message": "actual_storage_location 必须是必填字符串",
            }
        )
    else:
        location = raw_location.strip()
        if not location:
            diagnostics.append(
                {
                    "code": "INVALID_ACTUAL_STORAGE_LOCATION",
                    "message": "actual_storage_location 不能为空或纯空白",
                }
            )
        elif len(location) > 255:
            diagnostics.append(
                {
                    "code": "INVALID_ACTUAL_STORAGE_LOCATION",
                    "message": "actual_storage_location 最多 255 个字符",
                }
            )
        elif "\x00" in location:
            diagnostics.append(
                {
                    "code": "INVALID_ACTUAL_STORAGE_LOCATION",
                    "message": "actual_storage_location 不能包含 NUL 字符",
                }
            )

    raw_lines = payload.get("lines")
    if not isinstance(raw_lines, list):
        diagnostics.append(
            {
                "code": "INVALID_LINES",
                "message": "lines 必须是数组",
            }
        )
        raw_lines = []

    quantities: dict[str, Decimal] = {}
    first_index: dict[str, int] = {}
    for index, entry in enumerate(raw_lines):
        if not isinstance(entry, dict):
            diagnostics.append(
                {
                    "code": "INVALID_LINE",
                    "index": index,
                    "message": "lines 中每一项必须是对象",
                }
            )
            continue
        raw_line_id = entry.get("line_id")
        line_id: str | None = None
        if not isinstance(raw_line_id, str):
            diagnostics.append(
                {
                    "code": "INVALID_LINE_ID",
                    "index": index,
                    "message": "line_id 必须是 UUID 字符串",
                }
            )
        else:
            try:
                line_id = str(UUID(raw_line_id))
            except (AttributeError, ValueError):
                diagnostics.append(
                    {
                        "code": "INVALID_LINE_ID",
                        "index": index,
                        "message": "line_id 必须是 UUID 字符串",
                    }
                )
        if line_id is not None and line_id in first_index:
            diagnostics.append(
                {
                    "code": "DUPLICATE_LINE_ID",
                    "line_id": line_id,
                    "line_indexes": [first_index[line_id], index],
                    "message": "同一 line_id 在同一请求中重复出现",
                }
            )
            continue
        if line_id is not None:
            first_index[line_id] = index
        try:
            quantity = _parse_actual_quantity(entry.get("actual_quantity"))
        except ValueError as exc:
            diagnostic: dict[str, Any] = {
                "code": "INVALID_ACTUAL_QUANTITY",
                "index": index,
                "message": str(exc),
            }
            if line_id is not None:
                diagnostic["line_id"] = line_id
            diagnostics.append(diagnostic)
            continue
        if line_id is not None:
            quantities[line_id] = quantity

    if diagnostics:
        raise PreWarehouseCountRegistrationValidationError(
            "清点登记数据校验失败，整条未写入",
            {"diagnostics": diagnostics},
        )
    assert object_type is not None
    assert object_id is not None
    assert location is not None
    return object_type, object_id, location, quantities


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
              FROM shipyard_prewarehouse_count_sessions
             WHERE session_id = :session_id
             FOR UPDATE
            """
        ),
        {"session_id": session_id},
    ).fetchone()


def _already_registered_error(
    *,
    session_id: str,
    object_type: str,
    object_id: str,
    record_id: str | None = None,
) -> PreWarehouseCountAlreadyRegisteredError:
    details: dict[str, Any] = {
        "session_id": session_id,
        "object_type": object_type,
        "object_id": object_id,
    }
    if record_id is not None:
        details["record_id"] = record_id
    return PreWarehouseCountAlreadyRegisteredError(
        "该清点对象已经登记，不能再次覆盖",
        details,
    )


def record_prewarehouse_count_registration(
    db,
    *,
    session_id: str,
    payload: Any,
    recorded_by: str,
) -> dict[str, Any]:
    """Register one complete object once in an OPEN session.

    The session row is locked before validation/insertion, serializing closes
    and registrations for that session. A failed audit or any insert error
    rolls the whole record and all of its lines back.
    """

    session = _get_session_for_update(db, session_id=session_id)
    if session is None:
        raise PreWarehouseCountSessionNotFoundError("前置仓清点会话不存在")
    if session.status == "CLOSED":
        raise PreWarehouseCountSessionClosedError(
            "该送货单清点已结束，不能继续登记",
            {
                "session_id": str(session.session_id),
                "delivery_note_no": session.delivery_note_no,
                "status": "CLOSED",
            },
        )

    object_type, object_id, location, quantities = _normalize_registration_payload(
        payload
    )
    expected_rows = db.execute(
        text(
            _EXPECTED_CTE
            + """
            SELECT line_kind, line_id
              FROM expected
             WHERE warehouse_id = :warehouse_id
               AND delivery_note_no = :delivery_note_no
               AND object_type = :object_type
               AND object_id = :object_id
             ORDER BY source_row_no ASC, line_id ASC
            """
        ),
        {
            "warehouse_id": int(session.warehouse_id),
            "delivery_note_no": session.delivery_note_no,
            "object_type": object_type,
            "object_id": object_id,
        },
    ).fetchall()
    if not expected_rows:
        raise PreWarehouseCountRegistrationValidationError(
            "登记对象不属于本会话当前送货单，整条未写入",
            {
                "diagnostics": [
                    {
                        "code": "OBJECT_NOT_IN_SESSION",
                        "object_type": object_type,
                        "object_id": object_id,
                        "message": "对象不属于本会话本送货单的 expected 行",
                    }
                ]
            },
        )

    expected_ids = [str(row.line_id) for row in expected_rows]
    expected_set = set(expected_ids)
    coverage_diagnostics: list[dict[str, Any]] = []
    for line_id in expected_ids:
        if line_id not in quantities:
            coverage_diagnostics.append(
                {
                    "code": "MISSING_LINE",
                    "line_id": line_id,
                    "message": "缺少该对象本单 expected 行",
                }
            )
    for line_id in quantities:
        if line_id not in expected_set:
            coverage_diagnostics.append(
                {
                    "code": "UNEXPECTED_LINE",
                    "line_id": line_id,
                    "message": "line_id 不属于该对象本单 expected 行",
                }
            )
    if coverage_diagnostics:
        raise PreWarehouseCountRegistrationValidationError(
            "清点登记行必须恰好一次覆盖该对象本单 expected 行，整条未写入",
            {"diagnostics": coverage_diagnostics},
        )

    existing = db.execute(
        text(
            """
            SELECT record_id
              FROM shipyard_prewarehouse_count_records
             WHERE session_id = :session_id
               AND (
                    (
                        :object_type = 'PALLET_GROUP'
                        AND object_type = 'PALLET_GROUP'
                        AND pallet_group_id = CAST(:object_id AS uuid)
                    )
                    OR (
                        :object_type = 'POOL'
                        AND object_type = 'POOL'
                        AND pool_id = CAST(:object_id AS uuid)
                    )
               )
            """
        ),
        {
            "session_id": session_id,
            "object_type": object_type,
            "object_id": object_id,
        },
    ).fetchone()
    if existing is not None:
        raise _already_registered_error(
            session_id=session_id,
            object_type=object_type,
            object_id=object_id,
            record_id=str(existing.record_id),
        )

    try:
        pallet_group_id = object_id if object_type == "PALLET_GROUP" else None
        pool_id = object_id if object_type == "POOL" else None
        inserted = db.execute(
            text(
                """
                INSERT INTO shipyard_prewarehouse_count_records
                    (session_id, object_type, pallet_group_id, pool_id,
                     actual_storage_location, recorded_by, recorded_at)
                VALUES
                    (:session_id, :object_type,
                     CAST(:pallet_group_id AS uuid), CAST(:pool_id AS uuid),
                     :actual_storage_location, :recorded_by, clock_timestamp())
                RETURNING record_id
                """
            ),
            {
                "session_id": session_id,
                "object_type": object_type,
                "pallet_group_id": pallet_group_id,
                "pool_id": pool_id,
                "actual_storage_location": location,
                "recorded_by": recorded_by,
            },
        ).fetchone()
        if inserted is None:
            raise RuntimeError("清点登记头插入未返回 record_id")
        record_id = str(inserted.record_id)
        quantity_total = Decimal("0")
        for expected in expected_rows:
            line_id = str(expected.line_id)
            quantity = quantities[line_id]
            quantity_total += quantity
            db.execute(
                text(
                    """
                    INSERT INTO shipyard_prewarehouse_count_lines
                        (record_id, line_kind, pallet_item_id, pool_line_id,
                         actual_quantity)
                    VALUES
                        (:record_id, :line_kind,
                         CAST(:pallet_item_id AS uuid),
                         CAST(:pool_line_id AS uuid),
                         :actual_quantity)
                    """
                ),
                {
                    "record_id": record_id,
                    "line_kind": expected.line_kind,
                    "pallet_item_id": (
                        line_id if expected.line_kind == "PALLET_ITEM" else None
                    ),
                    "pool_line_id": (
                        line_id if expected.line_kind == "POOL_LINE" else None
                    ),
                    "actual_quantity": quantity,
                },
            )

        write_audit_log(
            db,
            action_type=ACTION_SHIPYARD_PREWAREHOUSE_COUNT_REGISTERED,
            entity_type="shipyard_prewarehouse_count_record",
            entity_id=0,
            user_id=recorded_by,
            warehouse_id=int(session.warehouse_id),
            details={
                "record_id": record_id,
                "session_id": session_id,
                "delivery_note_no": session.delivery_note_no,
                "object_type": object_type,
                "object_id": object_id,
                "line_count": len(expected_rows),
                "actual_quantity_total": _decimal_text(quantity_total),
                "actual_storage_location": location,
            },
        )
        detail = _read_session_detail(db, session_id=session_id)
        if detail is None:
            raise RuntimeError("清点登记后无法读取会话状态")
        db.commit()
        return detail
    except IntegrityError as exc:
        db.rollback()
        constraint = _conflict_constraint(exc)
        if constraint in _RECORD_UNIQUE_CONSTRAINTS:
            existing = db.execute(
                text(
                    """
                    SELECT record_id
                      FROM shipyard_prewarehouse_count_records
                     WHERE session_id = :session_id
                       AND (
                            (
                                :object_type = 'PALLET_GROUP'
                                AND object_type = 'PALLET_GROUP'
                                AND pallet_group_id = CAST(:object_id AS uuid)
                            )
                            OR (
                                :object_type = 'POOL'
                                AND object_type = 'POOL'
                                AND pool_id = CAST(:object_id AS uuid)
                            )
                       )
                    """
                ),
                {
                    "session_id": session_id,
                    "object_type": object_type,
                    "object_id": object_id,
                },
            ).fetchone()
            raise _already_registered_error(
                session_id=session_id,
                object_type=object_type,
                object_id=object_id,
                record_id=str(existing.record_id) if existing is not None else None,
            ) from exc
        raise
    except Exception:
        db.rollback()
        raise


def close_prewarehouse_count_session(
    db,
    *,
    session_id: str,
    closed_by: str,
) -> tuple[dict[str, Any], str]:
    """Close an OPEN session once; repeating on CLOSED changes nothing."""

    session = _get_session_for_update(db, session_id=session_id)
    if session is None:
        raise PreWarehouseCountSessionNotFoundError("前置仓清点会话不存在")
    if session.status == "CLOSED":
        detail = _read_session_detail(db, session_id=session_id)
        if detail is None:
            raise RuntimeError("已关闭清点会话无法读取状态")
        return detail, "already_closed"

    try:
        db.execute(
            text(
                """
                UPDATE shipyard_prewarehouse_count_sessions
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
            action_type=ACTION_SHIPYARD_PREWAREHOUSE_COUNT_SESSION_CLOSED,
            entity_type="shipyard_prewarehouse_count_session",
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
            raise RuntimeError("关闭清点会话后无法读取状态")
        db.commit()
        return detail, "closed"
    except Exception:
        db.rollback()
        raise


def list_prewarehouse_checklists(
    db,
    *,
    warehouse_id: int,
    limit: int = 50,
    offset: int = 0,
) -> dict[str, Any]:
    total = int(
        db.execute(
            text(
                """
                SELECT COUNT(*)::int
                  FROM shipyard_prewarehouse_imports
                 WHERE warehouse_id = :warehouse_id
                """
            ),
            {"warehouse_id": warehouse_id},
        ).scalar_one()
    )
    rows = db.execute(
        text(
            _CHECKLIST_SUMMARY
            + """
             GROUP BY i.import_id, i.warehouse_id, i.source_file_name,
                      i.source_sheet_name, i.imported_at
             ORDER BY i.imported_at DESC, i.import_id DESC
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
        "checklists": [_checklist_payload(row) for row in rows],
        "total": total,
        "limit": limit,
        "offset": offset,
    }


def get_prewarehouse_checklist_warehouse_id(
    db, *, import_id: str
) -> int | None:
    row = db.execute(
        text(
            """
            SELECT warehouse_id
              FROM shipyard_prewarehouse_imports
             WHERE import_id = :import_id
            """
        ),
        {"import_id": import_id},
    ).fetchone()
    return int(row.warehouse_id) if row is not None else None


def get_prewarehouse_checklist(
    db, *, import_id: str
) -> dict[str, Any] | None:
    warehouse_id = get_prewarehouse_checklist_warehouse_id(db, import_id=import_id)
    if warehouse_id is None:
        return None
    summary = db.execute(
        text(
            _CHECKLIST_SUMMARY
            + """
               AND i.import_id = :import_id
             GROUP BY i.import_id, i.warehouse_id, i.source_file_name,
                      i.source_sheet_name, i.imported_at
            """
        ),
        {"import_id": import_id, "warehouse_id": warehouse_id},
    ).fetchone()
    if summary is None:
        return None

    rows = db.execute(
        text(
            _CHECKLIST_CTE
            + """
            SELECT le.line_kind,
                   le.line_id,
                   le.delivery_note_no,
                   le.ship_no,
                   le.pallet_no,
                   le.line_item_name AS item_name,
                   le.specification,
                   le.drawing_no,
                   le.listed_quantity,
                   le.actual_quantity,
                   le.session_status,
                   le.registered,
                   le.outcome
              FROM line_eval le
             WHERE le.import_id = :import_id
               AND le.warehouse_id = :warehouse_id
             ORDER BY le.delivery_note_no ASC NULLS LAST,
                      le.ship_no ASC NULLS LAST,
                      le.pallet_no ASC NULLS LAST,
                      le.item_name ASC NULLS LAST,
                      le.specification ASC NULLS LAST,
                      le.line_kind ASC,
                      le.source_row_no ASC,
                      le.line_id ASC
            """
        ),
        {"import_id": import_id, "warehouse_id": warehouse_id},
    ).fetchall()
    lines = [
        {
            "line_kind": row.line_kind,
            "line_id": str(row.line_id),
            "delivery_note_no": row.delivery_note_no,
            "ship_no": row.ship_no,
            "pallet_no": row.pallet_no,
            "item_name": row.item_name,
            "specification": row.specification,
            "drawing_no": row.drawing_no,
            "listed_quantity": _decimal_text(row.listed_quantity),
            "actual_quantity": _decimal_text(row.actual_quantity),
            "session_status": row.session_status,
            "registered": bool(row.registered),
            "outcome": row.outcome,
        }
        for row in rows
    ]
    return {"checklist": _checklist_payload(summary), "lines": lines}

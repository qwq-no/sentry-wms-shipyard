"""B219: read-only prewarehouse report overview.

All day-based partitions use Asia/Shanghai natural days and the half-open
range ``[date 00:00:00, next day 00:00:00)`` compared against the stored
``TIMESTAMPTZ`` columns. Stock-by-ship and locations reuse the existing
in-stock read model (``_load_objects``) instead of re-deriving quantities, so
the report can never disagree with the list on stock status/quantities.

Nothing in this module writes rows or audit entries.
"""

from __future__ import annotations

import re
from datetime import date, datetime, time, timedelta
from decimal import Decimal
from typing import Any
from zoneinfo import ZoneInfo

from sqlalchemy import text

from services.shipyard.errors import PreWarehouseReportValidationError
from services.shipyard.prewarehouse_in_stock_service import (
    _decimal_text,
    _load_objects,
    _object_id,
    _outbound_text,
    list_prewarehouse_in_stock_locations,
)

SHANGHAI_TZ = ZoneInfo("Asia/Shanghai")
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_EXCEPTION_TYPES = ("NOT_ARRIVED", "SHORT", "OVER", "UNEXPECTED")


def resolve_report_date(date_text: str | None) -> date:
    if date_text is None:
        return datetime.now(SHANGHAI_TZ).date()
    if not isinstance(date_text, str) or _DATE_RE.fullmatch(date_text) is None:
        raise PreWarehouseReportValidationError(
            "date 必须是 YYYY-MM-DD 格式的合法日期", {"field": "date"}
        )
    try:
        return date.fromisoformat(date_text)
    except ValueError as exc:
        raise PreWarehouseReportValidationError(
            "date 必须是 YYYY-MM-DD 格式的合法日期", {"field": "date"}
        ) from exc


def _day_bounds(day: date) -> tuple[datetime, datetime]:
    start = datetime.combine(day, time.min, tzinfo=SHANGHAI_TZ)
    return start, start + timedelta(days=1)


def _today_inbound(
    db, *, warehouse_id: int, start: datetime, end: datetime
) -> dict[str, Any]:
    rows = db.execute(
        text(
            """
            SELECT r.receipt_id, r.target_kind, r.ship_no, r.pallet_no,
                   r.drawing_no, r.item_name, r.actual_quantity,
                   s.delivery_note_no
              FROM shipyard_prewarehouse_drawing_count_receipts r
              JOIN shipyard_prewarehouse_drawing_count_events e
                ON e.event_id = r.event_id
               AND e.session_id = r.session_id
              JOIN shipyard_prewarehouse_drawing_count_sessions s
                ON s.session_id = r.session_id
             WHERE e.warehouse_id = :warehouse_id
               AND s.warehouse_id = :warehouse_id
               AND e.recorded_at >= :start
               AND e.recorded_at < :end
            """
        ),
        {"warehouse_id": warehouse_id, "start": start, "end": end},
    ).fetchall()
    object_ids: set[str] = set()
    quantity_total = Decimal("0")
    for row in rows:
        actual_quantity = Decimal(row.actual_quantity)
        # Receipts with zero actual quantity are not stock objects (the
        # in-stock read model also filters actual_quantity > 0).
        if actual_quantity <= 0:
            continue
        object_ids.add(
            _object_id(
                warehouse_id=warehouse_id,
                target_kind=row.target_kind,
                ship_no=row.ship_no,
                pallet_no=row.pallet_no,
                drawing_no=row.drawing_no,
                item_name=row.item_name,
                delivery_note_no=row.delivery_note_no,
            )
        )
        quantity_total += actual_quantity
    return {
        "receipt_count": len(rows),
        "object_count": len(object_ids),
        "actual_quantity_total": _decimal_text(quantity_total),
    }


def _today_counting(
    db, *, warehouse_id: int, start: datetime, end: datetime
) -> dict[str, int]:
    row = db.execute(
        text(
            """
            SELECT
                (
                    SELECT COUNT(*)
                      FROM shipyard_prewarehouse_drawing_count_sessions
                     WHERE warehouse_id = :warehouse_id
                       AND status = 'CLOSED'
                       AND closed_at >= :start
                       AND closed_at < :end
                ) AS closed_session_count,
                (
                    SELECT COUNT(*)
                      FROM shipyard_prewarehouse_drawing_count_events
                     WHERE warehouse_id = :warehouse_id
                       AND recorded_at >= :start
                       AND recorded_at < :end
                ) AS event_count
            """
        ),
        {"warehouse_id": warehouse_id, "start": start, "end": end},
    ).fetchone()
    return {
        "closed_session_count": int(row.closed_session_count),
        "event_count": int(row.event_count),
    }


def _today_outbound(
    db, *, warehouse_id: int, start: datetime, end: datetime
) -> dict[str, Any]:
    row = db.execute(
        text(
            """
            SELECT
                (
                    SELECT COUNT(DISTINCT c.order_id)
                      FROM shipyard_prewarehouse_outbound_confirmations c
                     WHERE c.warehouse_id = :warehouse_id
                       AND c.created_at >= :start
                       AND c.created_at < :end
                ) AS confirmed_order_count,
                (
                    SELECT COALESCE(SUM(a.quantity), 0)
                      FROM shipyard_prewarehouse_outbound_confirmations c
                      JOIN shipyard_prewarehouse_outbound_allocations a
                        ON a.record_id = c.record_id
                       AND a.order_id = c.order_id
                       AND a.line_id = c.line_id
                       AND a.warehouse_id = c.warehouse_id
                     WHERE c.warehouse_id = :warehouse_id
                       AND c.created_at >= :start
                       AND c.created_at < :end
                ) AS confirmed_quantity_total,
                (
                    SELECT COALESCE(SUM(wi.quantity), 0)
                      FROM shipyard_prewarehouse_outbound_withdrawals w
                      JOIN shipyard_prewarehouse_outbound_withdrawal_items wi
                        ON wi.withdrawal_id = w.withdrawal_id
                       AND wi.warehouse_id = w.warehouse_id
                     WHERE w.warehouse_id = :warehouse_id
                       AND w.withdrawn_at >= :start
                       AND w.withdrawn_at < :end
                ) AS withdrawn_quantity_total
            """
        ),
        {"warehouse_id": warehouse_id, "start": start, "end": end},
    ).fetchone()
    confirmed = Decimal(row.confirmed_quantity_total)
    withdrawn = Decimal(row.withdrawn_quantity_total)
    return {
        "confirmed_order_count": int(row.confirmed_order_count),
        "confirmed_quantity_total": _decimal_text(confirmed),
        "withdrawn_quantity_total": _decimal_text(withdrawn),
        "net_quantity_total": _decimal_text(confirmed - withdrawn),
    }


def _today_signed(
    db, *, warehouse_id: int, start: datetime, end: datetime
) -> dict[str, int]:
    count = db.execute(
        text(
            """
            SELECT COUNT(DISTINCT l.order_id) AS signed_order_count
              FROM shipyard_prewarehouse_outbound_logistics_confirmations l
             WHERE l.warehouse_id = :warehouse_id
               AND l.stage = 'SIGNED'
               AND l.voided_at IS NULL
               AND l.confirmed_at >= :start
               AND l.confirmed_at < :end
            """
        ),
        {"warehouse_id": warehouse_id, "start": start, "end": end},
    ).fetchone()
    return {"signed_order_count": int(count.signed_order_count)}


def _aggregate_stock_by_ship(objects: list[dict[str, Any]]) -> list[dict[str, Any]]:
    groups: dict[Any, dict[str, Any]] = {}
    for obj in objects:
        ship_no = obj.get("ship_no")
        entry = groups.get(ship_no)
        if entry is None:
            entry = {
                "ship_no": ship_no,
                "object_count": 0,
                "actual": Decimal("0"),
                "outbound": Decimal("0"),
                "withdrawn": Decimal("0"),
                "remaining": Decimal("0"),
            }
            groups[ship_no] = entry
        entry["object_count"] += 1
        entry["actual"] += Decimal(obj["actual_quantity_total"])
        entry["outbound"] += Decimal(obj["outbound_quantity_total"])
        entry["withdrawn"] += Decimal(obj["withdrawn_quantity_total"])
        entry["remaining"] += Decimal(obj["remaining_quantity_total"])
    ordered = sorted(
        groups.values(),
        key=lambda entry: (
            entry["ship_no"] if isinstance(entry["ship_no"], str) else ""
        ),
    )
    return [
        {
            "ship_no": entry["ship_no"],
            "object_count": entry["object_count"],
            "actual_quantity_total": _decimal_text(entry["actual"]),
            "outbound_quantity_total": _outbound_text(entry["outbound"]),
            "withdrawn_quantity_total": _outbound_text(entry["withdrawn"]),
            "remaining_quantity_total": _decimal_text(entry["remaining"]),
        }
        for entry in ordered
    ]


def _inbound_exception_summary(db, *, warehouse_id: int) -> dict[str, Any]:
    rows = db.execute(
        text(
            """
            SELECT type, status, COUNT(*) AS count
              FROM shipyard_prewarehouse_inbound_exceptions
             WHERE warehouse_id = :warehouse_id
             GROUP BY type, status
            """
        ),
        {"warehouse_id": warehouse_id},
    ).fetchall()
    by_type = {
        exception_type: {"total": 0, "open_count": 0, "processed_count": 0}
        for exception_type in _EXCEPTION_TYPES
    }
    for row in rows:
        entry = by_type.get(row.type)
        if entry is None:
            continue
        count = int(row.count)
        entry["total"] += count
        if row.status == "OPEN":
            entry["open_count"] += count
        elif row.status == "PROCESSED":
            entry["processed_count"] += count
    return {
        "total": sum(entry["total"] for entry in by_type.values()),
        "open_count": sum(entry["open_count"] for entry in by_type.values()),
        "processed_count": sum(
            entry["processed_count"] for entry in by_type.values()
        ),
        "by_type": by_type,
    }


def build_prewarehouse_report_overview(
    db, *, warehouse_id: int, date_text: str | None = None
) -> dict[str, Any]:
    day = resolve_report_date(date_text)
    start, end = _day_bounds(day)
    params = {"warehouse_id": warehouse_id, "start": start, "end": end}

    today_inbound = _today_inbound(db, **params)
    today_counting = _today_counting(db, **params)
    today_outbound = _today_outbound(db, **params)
    today_signed = _today_signed(db, **params)

    objects = _load_objects(db, warehouse_id=warehouse_id)
    stock_by_ship = _aggregate_stock_by_ship(objects)
    locations = list_prewarehouse_in_stock_locations(
        db, warehouse_id=warehouse_id
    )["locations"]
    inbound_exceptions = _inbound_exception_summary(
        db, warehouse_id=warehouse_id
    )

    return {
        "warehouse_id": warehouse_id,
        "date": day.isoformat(),
        "generated_at": datetime.now(SHANGHAI_TZ).isoformat(),
        "today": {
            "inbound": today_inbound,
            "counting": today_counting,
            "outbound": today_outbound,
            "signed": today_signed,
        },
        "stock_by_ship": stock_by_ship,
        "locations": locations,
        "inbound_exceptions": inbound_exceptions,
    }

"""B219: read-only prewarehouse report overview."""

from __future__ import annotations

import uuid
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from zoneinfo import ZoneInfo

from services.shipyard.prewarehouse_report_service import (
    _aggregate_stock_by_ship,
)
from tests.shipyard import test_prewarehouse_drawing_count_instock as instock
from tests.shipyard import test_prewarehouse_drawing_counting as drawing
from tests.shipyard import test_prewarehouse_inbound_exceptions as exceptions_api
from tests.shipyard import test_prewarehouse_outbound as outbound
from tests.shipyard import test_prewarehouse_outbound_withdraw as withdraw
from tests.shipyard import test_prewarehouse_stock_moves as stock_moves


URL = "/api/shipyard/prewarehouse/reports/overview"
SH = ZoneInfo("Asia/Shanghai")

ZERO_TODAY = {
    "inbound": {
        "receipt_count": 0,
        "object_count": 0,
        "actual_quantity_total": "0",
    },
    "counting": {"closed_session_count": 0, "event_count": 0},
    "outbound": {
        "confirmed_order_count": 0,
        "confirmed_quantity_total": "0",
        "withdrawn_quantity_total": "0",
        "net_quantity_total": "0",
    },
    "signed": {"signed_order_count": 0},
}
ZERO_EXCEPTIONS = {
    "total": 0,
    "open_count": 0,
    "processed_count": 0,
    "by_type": {
        kind: {"total": 0, "open_count": 0, "processed_count": 0}
        for kind in ("NOT_ARRIVED", "SHORT", "OVER", "UNEXPECTED")
    },
}
READ_TABLES = (
    "shipyard_prewarehouse_drawing_count_receipts",
    "shipyard_prewarehouse_drawing_count_events",
    "shipyard_prewarehouse_drawing_count_sessions",
    "shipyard_prewarehouse_outbound_orders",
    "shipyard_prewarehouse_outbound_order_lines",
    "shipyard_prewarehouse_outbound_confirmations",
    "shipyard_prewarehouse_outbound_allocations",
    "shipyard_prewarehouse_outbound_withdrawals",
    "shipyard_prewarehouse_outbound_withdrawal_items",
    "shipyard_prewarehouse_outbound_logistics_confirmations",
    "shipyard_prewarehouse_inbound_exceptions",
    "shipyard_prewarehouse_inbound_exception_cases",
    "shipyard_prewarehouse_stock_moves",
    "shipyard_prewarehouse_inbound_returns",
    "audit_log",
)


def _report_response(client, headers, **query):
    return client.get(URL, query_string=query, headers=headers)


def _report(client, headers, **query):
    query.setdefault("warehouse_id", 1)
    response = _report_response(client, headers, **query)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _sh(year, month, day, hour=0, minute=0, second=0, microsecond=0):
    return datetime(
        year, month, day, hour, minute, second, microsecond, tzinfo=SH
    )


def _at(day, hour=0, minute=0, second=0, microsecond=0):
    return datetime(
        day.year, day.month, day.day, hour, minute, second, microsecond, tzinfo=SH
    )


def _digest(table):
    return drawing._sql_one(
        f"SELECT md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) "
        f"FROM {table} t"
    )[0]


def _register_note(client, headers, note, rows, payloads, *, filename):
    drawing._import_rows(client, headers, rows, filename=filename)
    session_id = drawing._open_ok(client, headers, note)["session"]["session_id"]
    for payload in payloads:
        response = drawing._register(client, headers, session_id, payload)
        assert response.status_code == 201, response.get_json()
    closed = drawing._close(client, headers, session_id)
    assert closed.status_code == 200, closed.get_json()
    return session_id


def _confirm_allocation(client, headers, obj, spec, qty, *, ship="H-OUT"):
    order = outbound._create_ok(
        client,
        headers,
        lines=[
            outbound._line(
                ship_no=ship,
                pallet_no="  ",
                material_spec=spec,
                requested_quantity=qty,
            )
        ],
    )
    photo = outbound._upload_ok(client, headers, order["order_id"])
    outbound._confirm_ok(
        client,
        headers,
        order["order_id"],
        order["lines"][0]["line_id"],
        photos=[photo["photo_id"]],
        mode="SPEC",
        allocations=[
            {
                "object_id": obj["object_id"],
                "material_spec": spec,
                "quantity": qty,
            }
        ],
    )
    return order["order_id"]


def _set_confirmation_time(order_id, when):
    drawing._sql_exec(
        "UPDATE shipyard_prewarehouse_outbound_confirmations "
        "SET created_at = %s WHERE order_id = %s",
        (when, order_id),
    )


def _insert_logistics(order_id, stage, confirmed_at, *, voided_at=None):
    key = f"B219-log-{uuid.uuid4()}"
    if voided_at is None:
        drawing._sql_exec(
            """
            INSERT INTO shipyard_prewarehouse_outbound_logistics_confirmations
                (warehouse_id, order_id, stage, client_request_id,
                 request_fingerprint, counterparty, confirmed_by, confirmed_at)
            VALUES (1, %s::uuid, %s, %s, %s, '客户', 'admin', %s)
            """,
            (order_id, stage, key, "c" * 64, confirmed_at),
        )
    else:
        drawing._sql_exec(
            """
            INSERT INTO shipyard_prewarehouse_outbound_logistics_confirmations
                (warehouse_id, order_id, stage, client_request_id,
                 request_fingerprint, counterparty, confirmed_by, confirmed_at,
                 voided_by, voided_at, void_reason)
            VALUES (1, %s::uuid, %s, %s, %s, '客户', 'admin', %s,
                    'admin', %s, '作废重签')
            """,
            (order_id, stage, key, "c" * 64, confirmed_at, voided_at),
        )


def test_permissions_validation_shape_and_empty_warehouse(client, auth_headers, app):
    reader = drawing._create_role_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=[],
        warehouse_ids=[1],
    )
    scoped_other = drawing._create_role_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=[],
        warehouse_ids=[2],
    )

    response = _report_response(client, reader, warehouse_id=1)
    assert response.status_code == 200, response.get_json()
    body = response.get_json()
    assert set(body) == {
        "warehouse_id",
        "date",
        "generated_at",
        "today",
        "stock_by_ship",
        "locations",
        "inbound_exceptions",
    }
    assert body["warehouse_id"] == 1
    assert body["date"] == datetime.now(SH).date().isoformat()
    generated = datetime.fromisoformat(body["generated_at"])
    assert generated.tzinfo is not None
    assert abs((generated - datetime.now(timezone.utc)).total_seconds()) < 120
    assert body["today"] == ZERO_TODAY
    assert body["stock_by_ship"] == []
    assert body["locations"] == []
    assert body["inbound_exceptions"] == ZERO_EXCEPTIONS
    assert response.headers["Cache-Control"] == "no-store"

    leap = _report(client, auth_headers, date="2024-02-29")
    assert leap["date"] == "2024-02-29"

    denied = _report_response(client, scoped_other, warehouse_id=1)
    assert denied.status_code == 403
    assert denied.get_json() == {"error": "Access denied for this warehouse"}
    assert _report_response(client, scoped_other, warehouse_id=2).status_code == 200

    anonymous = app.test_client()
    assert (
        anonymous.get(URL, query_string={"warehouse_id": 1}).status_code == 401
    )

    for query in (
        {},
        {"warehouse_id": ""},
        {"warehouse_id": "abc"},
        {"warehouse_id": 0},
        {"warehouse_id": -3},
    ):
        invalid = _report_response(client, auth_headers, **query)
        assert invalid.status_code == 400, (query, invalid.get_json())
        error = invalid.get_json()
        assert error["error"] == "prewarehouse_report_request_invalid"
        assert error["field"] == "warehouse_id"
        assert error.get("message")

    for bad_date in (
        "2026-02-30",
        "2025-02-29",
        "2026-13-01",
        "2026-00-10",
        "2026-2-3",
        "20261228",
        "abc",
        "2026-12-28T00:00:00",
    ):
        invalid = _report_response(
            client, auth_headers, warehouse_id=1, date=bad_date
        )
        assert invalid.status_code == 422, (bad_date, invalid.get_json())
        error = invalid.get_json()
        assert error["error"] == "prewarehouse_report_invalid"
        assert error["field"] == "date"
        assert error.get("message")
        assert bad_date not in error["message"]


def test_today_inbound_and_counting_day_boundaries(client, auth_headers):
    note_one = "DN-B219-DAY1"
    note_two = "DN-B219-DAY2"
    rows = [
        drawing._row(
            送货单号=note_one,
            ship_no="H-B219",
            托盘号="P-A19",
            托盘描述="规格甲",
            图号="D-A19",
            物资名称="物资A",
            到货数量=5,
        ),
        drawing._row(
            送货单号=note_one,
            ship_no="H-B219",
            托盘号="P-B19",
            托盘描述="规格甲",
            图号="D-B19",
            物资名称="物资B",
            到货数量=4,
        ),
        drawing._row(
            送货单号=note_one,
            ship_no="H-B219",
            托盘号="P-ZERO19",
            托盘描述="规格甲",
            图号="D-Z19",
            物资名称="物资Z",
            到货数量=1,
        ),
        drawing._row(
            送货单号=note_two,
            ship_no="H-B219",
            托盘号="P-C19",
            托盘描述="规格甲",
            图号="D-C19",
            物资名称="物资C",
            到货数量=1,
        ),
    ]
    drawing._import_rows(client, auth_headers, rows, filename="B219-inbound.xlsx")
    session_one = drawing._open_ok(client, auth_headers, note_one)["session"][
        "session_id"
    ]
    for payload in (
        drawing._pallet_payload(
            "P-A19", "5", ship="H-B219", material_spec="规格甲", location="LOC-19A"
        ),
        drawing._pallet_payload(
            "P-B19", "4", ship="H-B219", material_spec="规格甲", location="LOC-19B"
        ),
        # Zero-quantity receipt row: counted in receipt_count, but not a stock
        # object and not part of the actual quantity (same as the read model).
        drawing._pallet_payload(
            "P-ZERO19",
            "0",
            ship="H-B219",
            material_spec="规格甲",
            location="LOC-19Z",
        ),
    ):
        registered = drawing._register(client, auth_headers, session_one, payload)
        assert registered.status_code == 201, registered.get_json()
    assert drawing._close(client, auth_headers, session_one).status_code == 200

    session_two = drawing._open_ok(client, auth_headers, note_two)["session"][
        "session_id"
    ]
    registered = drawing._register(
        client,
        auth_headers,
        session_two,
        drawing._pallet_payload(
            "P-C19", "1", ship="H-B219", material_spec="规格甲", location="LOC-19C"
        ),
    )
    assert registered.status_code == 201, registered.get_json()
    assert drawing._close(client, auth_headers, session_two).status_code == 200

    # Shanghai day boundaries: start inclusive, next-day 00:00:00 exclusive.
    drawing._sql_exec(
        "UPDATE shipyard_prewarehouse_drawing_count_events SET recorded_at = %s "
        "WHERE session_id = %s AND pallet_no = %s",
        (_sh(2026, 12, 28, 0, 0, 0), session_one, "P-A19"),
    )
    drawing._sql_exec(
        "UPDATE shipyard_prewarehouse_drawing_count_events SET recorded_at = %s "
        "WHERE session_id = %s AND pallet_no = %s",
        (_sh(2026, 12, 28, 23, 59, 59, 999999), session_one, "P-B19"),
    )
    drawing._sql_exec(
        "UPDATE shipyard_prewarehouse_drawing_count_events SET recorded_at = %s "
        "WHERE session_id = %s AND pallet_no = %s",
        (_sh(2026, 12, 28, 12, 0, 0), session_one, "P-ZERO19"),
    )
    drawing._sql_exec(
        "UPDATE shipyard_prewarehouse_drawing_count_events SET recorded_at = %s "
        "WHERE session_id = %s AND pallet_no = %s",
        (_sh(2026, 12, 29, 0, 0, 0), session_two, "P-C19"),
    )
    drawing._sql_exec(
        "UPDATE shipyard_prewarehouse_drawing_count_sessions SET closed_at = %s "
        "WHERE session_id = %s",
        (_sh(2026, 12, 28, 0, 0, 0), session_one),
    )
    drawing._sql_exec(
        "UPDATE shipyard_prewarehouse_drawing_count_sessions SET closed_at = %s "
        "WHERE session_id = %s",
        (_sh(2026, 12, 27, 23, 59, 59, 999999), session_two),
    )

    day = _report(client, auth_headers, date="2026-12-28")
    assert day["today"]["inbound"] == {
        "receipt_count": 3,
        "object_count": 2,
        "actual_quantity_total": "9.0000",
    }
    assert day["today"]["counting"] == {
        "closed_session_count": 1,
        "event_count": 3,
    }
    assert day["stock_by_ship"] == [
        {
            "ship_no": "H-B219",
            "object_count": 3,
            "actual_quantity_total": "10.0000",
            "outbound_quantity_total": "0",
            "withdrawn_quantity_total": "0",
            "remaining_quantity_total": "10.0000",
        }
    ]
    listed = instock._objects(client, auth_headers, limit=200)
    assert listed["total"] == 3

    previous = _report(client, auth_headers, date="2026-12-27")
    assert previous["today"]["inbound"] == ZERO_TODAY["inbound"]
    assert previous["today"]["counting"] == {
        "closed_session_count": 1,
        "event_count": 0,
    }
    next_day = _report(client, auth_headers, date="2026-12-29")
    assert next_day["today"]["inbound"] == {
        "receipt_count": 1,
        "object_count": 1,
        "actual_quantity_total": "1.0000",
    }
    assert next_day["today"]["counting"] == {
        "closed_session_count": 0,
        "event_count": 1,
    }


def test_today_outbound_withdrawals_and_signed_by_day(client, auth_headers):
    outbound._seed_standard_stock(client, auth_headers)
    baseline = outbound._objects(client, auth_headers)
    p1 = outbound._object_by_type(baseline, "PALLET", pallet_no="P-1")
    p2 = outbound._object_by_type(baseline, "PALLET", pallet_no="P-2")
    drawing_obj = outbound._object_by_type(
        baseline, "DRAWING", drawing_no="D-DRAW"
    )

    # O1 confirmed on 27, withdrawn on 28 (cross-day negative carry-in).
    # O2 confirmed on 28. O3 confirmed on 28, withdrawn on 29.
    # O4 confirmed on 29.
    order_one = _confirm_allocation(
        client, auth_headers, p1, "规格甲", "3"
    )
    order_two = _confirm_allocation(
        client, auth_headers, p1, "规格乙", "2"
    )
    order_three = _confirm_allocation(
        client, auth_headers, p2, "规格甲", "2"
    )
    order_four = _confirm_allocation(
        client, auth_headers, drawing_obj, "规格甲", "1"
    )
    for order_id, target in (
        (order_one, (p1["object_id"], "LOC-219-O1")),
        (order_three, (p2["object_id"], "LOC-219-O3")),
    ):
        response = withdraw._withdraw(
            client,
            auth_headers,
            order_id,
            withdraw._body(
                targets=[
                    {"object_id": target[0], "to_location": target[1]}
                ]
            ),
        )
        assert response.status_code == 201, response.get_json()

    # Withdrawals are append-only, so their real (now) timestamps are the
    # anchor day; confirmations can be moved to the surrounding boundaries.
    withdrawal_times = {
        str(row[0]): row[1]
        for row in drawing._sql_all(
            "SELECT order_id, withdrawn_at "
            "FROM shipyard_prewarehouse_outbound_withdrawals "
            "WHERE order_id = ANY(ARRAY[%s::uuid, %s::uuid])",
            (order_one, order_three),
        )
    }
    anchor_day = withdrawal_times[order_one].astimezone(SH).date()
    assert withdrawal_times[order_three].astimezone(SH).date() == anchor_day
    _set_confirmation_time(
        order_one, _at(anchor_day - timedelta(days=1), 23, 59, 59, 999999)
    )
    _set_confirmation_time(order_two, _at(anchor_day, 0, 0, 0))
    _set_confirmation_time(
        order_three, _at(anchor_day, 23, 59, 59, 999999)
    )
    _set_confirmation_time(
        order_four, _at(anchor_day + timedelta(days=1), 0, 0, 0)
    )

    # Signed counts: S1/S2 live SIGNED on 28, S1 also has a voided SIGNED,
    # S3 live SIGNED on 29 plus a HANDED_OVER on 28 (stage filter).
    signed_one = outbound._create_ok(client, auth_headers)["order_id"]
    signed_two = outbound._create_ok(client, auth_headers)["order_id"]
    signed_three = outbound._create_ok(client, auth_headers)["order_id"]
    _insert_logistics(signed_one, "SIGNED", _at(anchor_day, 10, 0, 0))
    _insert_logistics(signed_two, "SIGNED", _at(anchor_day, 23, 59, 59, 999999))
    _insert_logistics(
        signed_one,
        "SIGNED",
        _at(anchor_day, 12, 0, 0),
        voided_at=_at(anchor_day, 13, 0, 0),
    )
    _insert_logistics(
        signed_three, "SIGNED", _at(anchor_day + timedelta(days=1), 0, 0, 0)
    )
    _insert_logistics(signed_three, "HANDED_OVER", _at(anchor_day, 12, 0, 0))

    day = _report(client, auth_headers, date=anchor_day.isoformat())
    assert day["today"]["outbound"] == {
        "confirmed_order_count": 2,
        "confirmed_quantity_total": "4.0000",
        "withdrawn_quantity_total": "5.0000",
        "net_quantity_total": "-1.0000",
    }
    assert day["today"]["signed"] == {"signed_order_count": 2}

    previous_day = anchor_day - timedelta(days=1)
    previous = _report(client, auth_headers, date=previous_day.isoformat())
    assert previous["today"]["outbound"] == {
        "confirmed_order_count": 1,
        "confirmed_quantity_total": "3.0000",
        "withdrawn_quantity_total": "0",
        "net_quantity_total": "3.0000",
    }
    assert previous["today"]["signed"] == {"signed_order_count": 0}

    following_day = anchor_day + timedelta(days=1)
    next_day = _report(client, auth_headers, date=following_day.isoformat())
    assert next_day["today"]["outbound"] == {
        "confirmed_order_count": 1,
        "confirmed_quantity_total": "1.0000",
        "withdrawn_quantity_total": "0",
        "net_quantity_total": "1.0000",
    }
    assert next_day["today"]["signed"] == {"signed_order_count": 1}

    empty_day = _report(
        client,
        auth_headers,
        date=(anchor_day + timedelta(days=2)).isoformat(),
    )
    assert empty_day["today"]["outbound"] == ZERO_TODAY["outbound"]
    assert empty_day["today"]["signed"] == {"signed_order_count": 0}


def _expected_by_ship(objects):
    groups = {}
    for obj in objects:
        entry = groups.setdefault(
            obj["ship_no"],
            {
                "ship_no": obj["ship_no"],
                "object_count": 0,
                "actual": Decimal("0"),
                "outbound": Decimal("0"),
                "withdrawn": Decimal("0"),
                "remaining": Decimal("0"),
            },
        )
        entry["object_count"] += 1
        entry["actual"] += Decimal(obj["actual_quantity_total"])
        entry["outbound"] += Decimal(obj["outbound_quantity_total"])
        entry["withdrawn"] += Decimal(obj["withdrawn_quantity_total"])
        entry["remaining"] += Decimal(obj["remaining_quantity_total"])
    return [
        {
            "ship_no": entry["ship_no"],
            "object_count": entry["object_count"],
            "actual_quantity_total": format(entry["actual"], "f"),
            "outbound_quantity_total": (
                "0" if entry["outbound"] == 0 else format(entry["outbound"], "f")
            ),
            "withdrawn_quantity_total": (
                "0" if entry["withdrawn"] == 0 else format(entry["withdrawn"], "f")
            ),
            "remaining_quantity_total": format(entry["remaining"], "f"),
        }
        for entry in sorted(groups.values(), key=lambda item: item["ship_no"])
    ]


def test_stock_by_ship_and_locations_match_in_stock_model(client, auth_headers):
    note_h = "DN-B219-STK-H"
    note_a = "DN-B219-STK-A"
    note_z = "DN-B219-STK-Z"
    _register_note(
        client,
        auth_headers,
        note_h,
        [
            drawing._row(
                送货单号=note_h,
                ship_no="H-STK219",
                托盘号="P-219-1",
                托盘描述="规格甲",
                图号="D-1",
                物资名称="物资1",
                到货数量=5,
            ),
            drawing._row(
                送货单号=note_h,
                ship_no="H-STK219",
                托盘号="P-219-1",
                托盘描述="规格乙",
                图号="D-1",
                物资名称="物资1",
                到货数量=3,
            ),
            drawing._row(
                送货单号=note_h,
                ship_no="H-STK219",
                托盘号="P-219-2",
                托盘描述="规格甲",
                图号="D-2",
                物资名称="物资2",
                到货数量=2,
            ),
            drawing._row(
                送货单号=note_h,
                ship_no="H-STK219",
                托盘号="/",
                托盘描述="图规格",
                图号="D-219",
                物资名称="图物",
                到货数量=4,
            ),
            drawing._row(
                送货单号=note_h,
                ship_no="H-STK219",
                托盘号="/",
                托盘描述="人工规格",
                图号=None,
                物资名称="人工物",
                到货数量=1,
            ),
        ],
        [
            drawing._pallet_payload(
                "P-219-1",
                "5",
                ship="H-STK219",
                material_spec="规格甲",
                location="LOC-219-A",
            ),
            drawing._pallet_payload(
                "P-219-1",
                "3",
                ship="H-STK219",
                material_spec="规格乙",
                location="LOC-219-B",
            ),
            drawing._pallet_payload(
                "P-219-2",
                "2",
                ship="H-STK219",
                material_spec="规格甲",
                location="LOC-219-C",
            ),
            drawing._drawing_payload(
                "D-219",
                "4",
                ship="H-STK219",
                material_spec="图规格",
                location="LOC-219-D",
            ),
            drawing._manual_payload(
                "人工物",
                "1",
                ship="H-STK219",
                material_spec="人工规格",
                location="LOC-219-E",
            ),
        ],
        filename="B219-stock-h.xlsx",
    )
    _register_note(
        client,
        auth_headers,
        note_a,
        [
            drawing._row(
                送货单号=note_a,
                ship_no="A-STK219",
                托盘号="P-219-A",
                托盘描述="规格甲",
                图号="D-A",
                物资名称="物资A",
                到货数量=10,
            ),
        ],
        [
            drawing._pallet_payload(
                "P-219-A",
                "10",
                ship="A-STK219",
                material_spec="规格甲",
                location="LOC-219-A2",
            )
        ],
        filename="B219-stock-a.xlsx",
    )
    _register_note(
        client,
        auth_headers,
        note_z,
        [
            drawing._row(
                送货单号=note_z,
                ship_no="Z-STK219",
                托盘号="/",
                托盘描述="规格甲",
                图号="D-Z",
                物资名称="物资Z",
                到货数量="2.5",
            ),
        ],
        [
            drawing._drawing_payload(
                "D-Z",
                "2.5",
                ship="Z-STK219",
                material_spec="规格甲",
                location="LOC-219-Z",
            )
        ],
        filename="B219-stock-z.xlsx",
    )

    baseline = outbound._objects(client, auth_headers)
    p1 = outbound._object_by_type(baseline, "PALLET", pallet_no="P-219-1")
    p2 = outbound._object_by_type(baseline, "PALLET", pallet_no="P-219-2")
    assert baseline["total"] == 6

    report = _report(client, auth_headers, date="2026-12-28")
    assert report["stock_by_ship"] == [
        {
            "ship_no": "A-STK219",
            "object_count": 1,
            "actual_quantity_total": "10.0000",
            "outbound_quantity_total": "0",
            "withdrawn_quantity_total": "0",
            "remaining_quantity_total": "10.0000",
        },
        {
            "ship_no": "H-STK219",
            "object_count": 4,
            "actual_quantity_total": "15.0000",
            "outbound_quantity_total": "0",
            "withdrawn_quantity_total": "0",
            "remaining_quantity_total": "15.0000",
        },
        {
            "ship_no": "Z-STK219",
            "object_count": 1,
            "actual_quantity_total": "2.5000",
            "outbound_quantity_total": "0",
            "withdrawn_quantity_total": "0",
            "remaining_quantity_total": "2.5000",
        },
    ]
    assert report["locations"] == instock._locations(client, auth_headers)[
        "locations"
    ]

    # Move P-1 (whole object, no quantity change) and partially ship 2 of its
    # 甲 spec; fully ship then withdraw P-2 (2 of 甲).
    moved = stock_moves._move(
        client, auth_headers, p1["object_id"], {"to_location": "LOC-219-MOVED"}
    )
    assert moved.status_code == 201, moved.get_json()
    _confirm_allocation(
        client, auth_headers, p1, "规格甲", "2", ship="H-STK219"
    )
    p2_order = _confirm_allocation(
        client, auth_headers, p2, "规格甲", "2", ship="H-STK219"
    )
    withdrawn = withdraw._withdraw(
        client,
        auth_headers,
        p2_order,
        withdraw._body(
            targets=[{"object_id": p2["object_id"], "to_location": "LOC-219-RET"}]
        ),
    )
    assert withdrawn.status_code == 201, withdrawn.get_json()

    after = _report(client, auth_headers, date="2026-12-28")
    assert after["stock_by_ship"] == [
        {
            "ship_no": "A-STK219",
            "object_count": 1,
            "actual_quantity_total": "10.0000",
            "outbound_quantity_total": "0",
            "withdrawn_quantity_total": "0",
            "remaining_quantity_total": "10.0000",
        },
        {
            "ship_no": "H-STK219",
            "object_count": 4,
            "actual_quantity_total": "15.0000",
            "outbound_quantity_total": "2.0000",
            "withdrawn_quantity_total": "2.0000",
            "remaining_quantity_total": "13.0000",
        },
        {
            "ship_no": "Z-STK219",
            "object_count": 1,
            "actual_quantity_total": "2.5000",
            "outbound_quantity_total": "0",
            "withdrawn_quantity_total": "0",
            "remaining_quantity_total": "2.5000",
        },
    ]
    listed_objects = instock._objects(client, auth_headers, limit=200)
    assert after["stock_by_ship"] == _expected_by_ship(listed_objects["objects"])
    assert after["locations"] == instock._locations(client, auth_headers)[
        "locations"
    ]

    # Unit-level handling for None/empty ship_no ordering (schemas forbid
    # empty ship_no today, but the aggregation must stay defensive).
    synthetic = [
        {
            "ship_no": None,
            "actual_quantity_total": "2.0000",
            "outbound_quantity_total": "0",
            "withdrawn_quantity_total": "0",
            "remaining_quantity_total": "2.0000",
        },
        {
            "ship_no": "",
            "actual_quantity_total": "1.0000",
            "outbound_quantity_total": "0",
            "withdrawn_quantity_total": "0",
            "remaining_quantity_total": "1.0000",
        },
        {
            "ship_no": "B",
            "actual_quantity_total": "3.0000",
            "outbound_quantity_total": "0",
            "withdrawn_quantity_total": "0",
            "remaining_quantity_total": "3.0000",
        },
        {
            "ship_no": "A",
            "actual_quantity_total": "4.0000",
            "outbound_quantity_total": "0",
            "withdrawn_quantity_total": "0",
            "remaining_quantity_total": "4.0000",
        },
    ]
    ordered = _aggregate_stock_by_ship(synthetic)
    assert [item["ship_no"] for item in ordered] == [None, "", "A", "B"]
    assert all(item["object_count"] == 1 for item in ordered)


def test_inbound_exceptions_status_by_type_and_warehouse_scope(
    client, auth_headers
):
    note, _session_id = exceptions_api._seed_mixed_exception_note(
        client, auth_headers
    )
    listed = exceptions_api._list_ok(client, auth_headers, delivery_note_no=note)
    short = next(item for item in listed["items"] if item["type"] == "SHORT")
    resolved = exceptions_api._resolve_ok(
        client,
        auth_headers,
        short["exception_id"],
        {
            "client_request_id": f"B219-{uuid.uuid4()}",
            "action": "RESHIP",
            "target_delivery_note_no": f"DN-B219-TARGET-{uuid.uuid4().hex[:8]}",
            "note": "补发",
        },
    )
    assert resolved["status"] == "PROCESSED"

    # Warehouse 2: only a SHORT exception, so the other three types stay zero.
    note_two = f"DN-B219-WH2-{uuid.uuid4().hex[:8]}"
    exceptions_api._import(
        client,
        auth_headers,
        note_two,
        [exceptions_api._row(note_two, pallet="P-WH2")],
        warehouse_id=2,
    )
    session_two = exceptions_api._open_ok(
        client, auth_headers, note_two, warehouse_id=2
    )["session"]["session_id"]
    exceptions_api._register_ok(
        client, auth_headers, session_two, exceptions_api._pallet("P-WH2", "3")
    )
    closed = exceptions_api._close(client, auth_headers, session_two)
    assert closed.status_code == 200, closed.get_json()

    warehouse_one = _report(
        client, auth_headers, warehouse_id=1, date="2020-01-01"
    )
    assert warehouse_one["today"] == ZERO_TODAY
    assert warehouse_one["inbound_exceptions"] == {
        "total": 4,
        "open_count": 3,
        "processed_count": 1,
        "by_type": {
            "NOT_ARRIVED": {"total": 1, "open_count": 1, "processed_count": 0},
            "SHORT": {"total": 1, "open_count": 0, "processed_count": 1},
            "OVER": {"total": 1, "open_count": 1, "processed_count": 0},
            "UNEXPECTED": {"total": 1, "open_count": 1, "processed_count": 0},
        },
    }

    warehouse_two = _report(
        client, auth_headers, warehouse_id=2, date="2020-01-01"
    )
    assert warehouse_two["inbound_exceptions"] == {
        "total": 1,
        "open_count": 1,
        "processed_count": 0,
        "by_type": {
            "NOT_ARRIVED": {"total": 0, "open_count": 0, "processed_count": 0},
            "SHORT": {"total": 1, "open_count": 1, "processed_count": 0},
            "OVER": {"total": 0, "open_count": 0, "processed_count": 0},
            "UNEXPECTED": {"total": 0, "open_count": 0, "processed_count": 0},
        },
    }


def test_overview_is_read_only_and_does_not_write_audit(client, auth_headers):
    outbound._seed_standard_stock(client, auth_headers)
    before = {table: _digest(table) for table in READ_TABLES}
    for _ in range(3):
        body = _report(client, auth_headers, date="2026-12-28")
        assert body["warehouse_id"] == 1
    after = {table: _digest(table) for table in READ_TABLES}
    assert after == before

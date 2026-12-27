"""B169: prewarehouse outbound orders, allocations and real in-stock balances."""

from __future__ import annotations

import hashlib
import os
import threading
import uuid
from datetime import datetime
from decimal import Decimal
from io import BytesIO
from pathlib import Path

import psycopg2
import pytest
from sqlalchemy import event
from sqlalchemy.orm import sessionmaker

from models import database
from services.shipyard.errors import (
    PreWarehouseOutboundConflictError,
    PreWarehouseOutboundValidationError,
)
from services.shipyard.prewarehouse_outbound_service import (
    confirm_prewarehouse_outbound_line,
)
from services.shipyard.prewarehouse_in_stock_service import (
    _load_objects,
    _object_id,
)
from tests.shipyard import test_prewarehouse_drawing_counting as drawing
from tests.shipyard.helpers import BROKEN_PNG_BYTES, PNG_BYTES


ROOT = Path(__file__).resolve().parents[3]
MIGRATION_124 = ROOT / "db" / "migrations" / "124_shipyard_prewarehouse_outbound_core.sql"
ORDERS_URL = "/api/shipyard/prewarehouse/outbound-orders"
PHOTOS_URL = "/api/shipyard/prewarehouse/outbound-label-photos"
IN_STOCK_URL = "/api/shipyard/prewarehouse/in-stock-objects"
IN_STOCK_LOCATIONS_URL = "/api/shipyard/prewarehouse/in-stock-locations"


def _ensure_outbound_schema():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    try:
        cursor = connection.cursor()
        cursor.execute(MIGRATION_124.read_text(encoding="utf-8"))
        cursor.close()
    finally:
        connection.close()


_ensure_outbound_schema()


def _line(
    *,
    ship_no="H-OUT",
    pallet_no="P-1",
    material_spec="规格甲",
    requested_quantity="1",
):
    return {
        "ship_no": ship_no,
        "pallet_no": pallet_no,
        "material_spec": material_spec,
        "requested_quantity": requested_quantity,
    }


def _create(
    client,
    headers,
    *,
    lines=None,
    warehouse_id=1,
    source_document_no=None,
):
    body = {
        "warehouse_id": warehouse_id,
        "lines": [_line()] if lines is None else lines,
    }
    if source_document_no is not None:
        body["source_document_no"] = source_document_no
    return client.post(ORDERS_URL, json=body, headers=headers)


def _create_ok(client, headers, **kwargs):
    response = _create(client, headers, **kwargs)
    assert response.status_code == 201, response.get_json()
    return response.get_json()


def _detail(client, headers, order_id):
    return client.get(f"{ORDERS_URL}/{order_id}", headers=headers)


def _detail_ok(client, headers, order_id):
    response = _detail(client, headers, order_id)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _candidates(client, headers, order_id, line_id):
    return client.get(
        f"{ORDERS_URL}/{order_id}/lines/{line_id}/candidates",
        headers=headers,
    )


def _candidates_ok(client, headers, order_id, line_id):
    response = _candidates(client, headers, order_id, line_id)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _upload(client, headers, order_id, content=PNG_BYTES, name="outbound-label.png"):
    return client.post(
        f"{ORDERS_URL}/{order_id}/label-photos",
        data={"file": (BytesIO(content), name)},
        content_type="multipart/form-data",
        headers=headers,
    )


def _upload_ok(client, headers, order_id, content=PNG_BYTES, name="outbound-label.png"):
    response = _upload(client, headers, order_id, content, name)
    assert response.status_code == 201, response.get_json()
    return response.get_json()["photo"]


def _confirm(
    client,
    headers,
    order_id,
    line_id,
    *,
    key=None,
    photos,
    mode="PALLET",
    allocations=None,
):
    payload = {
        "client_request_id": key or f"B169-{uuid.uuid4()}",
        "label_photo_ids": photos,
        "mode": mode,
    }
    if allocations is not None:
        payload["allocations"] = allocations
    return client.post(
        f"{ORDERS_URL}/{order_id}/lines/{line_id}/confirmations",
        json=payload,
        headers=headers,
    )


def _confirm_ok(client, headers, order_id, line_id, **kwargs):
    response = _confirm(client, headers, order_id, line_id, **kwargs)
    assert response.status_code == 201, response.get_json()
    return response.get_json()


def _register_note(client, headers, note, rows, payloads, *, warehouse_id=1):
    if rows is not None:
        drawing._import_rows(
            client,
            headers,
            rows,
            filename=f"B169-{note}.xlsx",
            warehouse_id=warehouse_id,
        )
    session_id = drawing._open_ok(client, headers, note)["session"]["session_id"]
    for payload in payloads:
        registered = drawing._register(client, headers, session_id, payload)
        assert registered.status_code == 201, registered.get_json()
    closed = drawing._close(client, headers, session_id)
    assert closed.status_code == 200, closed.get_json()
    return session_id


def _std_row(
    note,
    *,
    ship="H-OUT",
    pallet="P-1",
    spec="规格甲",
    drawing_no="D-A",
    item="甲物",
    qty=5,
):
    return drawing._row(
        送货单号=note,
        ship_no=ship,
        托盘号=pallet,
        托盘描述=spec,
        图号=drawing_no,
        物资名称=item,
        到货数量=qty,
    )


def _seed_standard_stock(client, headers):
    """P-1: 8×甲 + 3×乙; P-2: 7×甲; DRAWING: 4×甲; MANUAL: 2×甲."""

    note_a = "DN-B169-STD-A"
    note_b = "DN-B169-STD-B"
    all_rows = [
        _std_row(note_a, pallet="P-1", spec="规格甲", drawing_no="D-A", item="甲物", qty=5),
        _std_row(note_a, pallet="P-1", spec="规格乙", drawing_no="D-B", item="乙物", qty=3),
        _std_row(note_a, pallet="P-2", spec="规格甲", drawing_no="D-A", item="甲物", qty=7),
        _std_row(note_b, pallet="P-1", spec="规格甲", drawing_no="D-A", item="甲物", qty=3),
        _std_row(note_b, pallet="/", spec="规格甲", drawing_no="D-DRAW", item="图物", qty=4),
        _std_row(note_b, pallet="/", spec="规格甲", drawing_no=None, item="人工物", qty=2),
    ]
    # One import may carry several delivery notes and several receipts for
    # the same pallet object; separate imports would hit the retained old
    # prewarehouse pallet-group uniqueness rule.
    drawing._import_rows(
        client, headers, all_rows, filename="B169-standard-stock.xlsx"
    )
    _register_note(
        client,
        headers,
        note_a,
        None,
        [
            drawing._pallet_payload(
                "P-1", "5", ship="H-OUT", material_spec="规格甲", location="LOC-A"
            ),
            drawing._pallet_payload(
                "P-1", "3", ship="H-OUT", material_spec="规格乙", location="LOC-B"
            ),
            drawing._pallet_payload(
                "P-2", "7", ship="H-OUT", material_spec="规格甲", location="LOC-C"
            ),
        ],
    )
    _register_note(
        client,
        headers,
        note_b,
        None,
        [
            drawing._pallet_payload(
                "P-1", "3", ship="H-OUT", material_spec="规格甲", location="LOC-D"
            ),
            drawing._drawing_payload(
                "D-DRAW", "4", ship="H-OUT", material_spec="规格甲", location="LOC-E"
            ),
            drawing._manual_payload(
                "人工物", "2", ship="H-OUT", material_spec="规格甲", location="LOC-F"
            ),
        ],
    )


def _objects(client, headers, **query):
    query.setdefault("warehouse_id", 1)
    query.setdefault("limit", 200)
    response = client.get(IN_STOCK_URL, query_string=query, headers=headers)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _object_by_type(objects, object_type, **values):
    matches = [
        obj
        for obj in objects["objects"]
        if obj["object_type"] == object_type
        and all(obj.get(key) == value for key, value in values.items())
    ]
    assert len(matches) == 1, objects["objects"]
    return matches[0]


def _spec(obj, material_spec):
    matches = [
        item for item in obj["specifications"] if item["material_spec"] == material_spec
    ]
    assert len(matches) == 1, obj["specifications"]
    return matches[0]


def _audit_count(action_type):
    return drawing._sql_one(
        "SELECT COUNT(*) FROM audit_log WHERE action_type = %s", (action_type,)
    )[0]


def _outbound_counts():
    return {
        table: drawing._count(table)
        for table in (
            "shipyard_prewarehouse_outbound_orders",
            "shipyard_prewarehouse_outbound_order_lines",
            "shipyard_prewarehouse_outbound_confirmations",
            "shipyard_prewarehouse_outbound_allocations",
            "shipyard_prewarehouse_outbound_label_photos",
        )
    }


def test_create_list_detail_trim_and_multi_line_totals(client, auth_headers):
    created = _create_ok(
        client,
        auth_headers,
        source_document_no="  SO-B169-001  ",
        lines=[
            {
                "ship_no": "  H-OUT  ",
                "pallet_no": "  P-1  ",
                "material_spec": "  规格甲  ",
                "requested_quantity": "2.5000",
            },
            {
                "ship_no": " H-OUT ",
                "pallet_no": "  ",
                "material_spec": " ",
                "requested_quantity": 4,
            },
            {
                "ship_no": "H-OUT",
                "pallet_no": None,
                "material_spec": None,
                "requested_quantity": 1.25,
            },
        ],
    )
    order_id = created["order_id"]
    assert created["warehouse_id"] == 1
    assert created["source_document_no"] == "SO-B169-001"
    assert created["status"] == "PENDING"
    assert created["requested_quantity_total"] == "7.7500"
    assert created["fulfilled_quantity_total"] == "0.0000"
    assert created["remaining_quantity_total"] == "7.7500"
    assert created["created_by"] == "admin"
    datetime.fromisoformat(created["created_at"])
    assert [line["line_no"] for line in created["lines"]] == [1, 2, 3]
    first, second, third = created["lines"]
    assert first["ship_no"] == "H-OUT"
    assert first["pallet_no"] == "P-1"
    assert first["material_spec"] == "规格甲"
    assert first["requested_quantity"] == "2.5000"
    assert first["fulfilled_quantity"] == "0.0000"
    assert first["remaining_quantity"] == "2.5000"
    assert first["status"] == "PENDING"
    assert second["pallet_no"] is None and second["material_spec"] is None
    assert third["pallet_no"] is None and third["material_spec"] is None
    assert created["confirmations"] == []
    assert created["allocations"] == [] and created["photos"] == []

    listed = client.get(
        ORDERS_URL, query_string={"warehouse_id": 1}, headers=auth_headers
    )
    assert listed.status_code == 200
    body = listed.get_json()
    assert body["total"] == 1 and body["limit"] == 50 and body["offset"] == 0
    assert body["orders"] == [
        {
            **{key: value for key, value in created.items()
               if key not in ("confirmations", "allocations", "photos")},
            "lines": [
                {key: value for key, value in line.items()
                 if key not in ("confirmations", "allocations")}
                for line in created["lines"]
            ],
        }
    ]
    assert _detail_ok(client, auth_headers, order_id) == created


BAD_CREATE_CASES = [
    ("warehouse_missing", lambda p: p.pop("warehouse_id"), "warehouse_id"),
    ("warehouse_zero", lambda p: p.update(warehouse_id=0), "warehouse_id"),
    ("warehouse_negative", lambda p: p.update(warehouse_id=-1), "warehouse_id"),
    ("warehouse_bool", lambda p: p.update(warehouse_id=True), "warehouse_id"),
    ("warehouse_string", lambda p: p.update(warehouse_id="1"), "warehouse_id"),
    ("lines_missing", lambda p: p.pop("lines"), "lines"),
    ("lines_empty", lambda p: p.update(lines=[]), "lines"),
    ("lines_not_list", lambda p: p.update(lines={"ship_no": "H"}), "lines"),
    ("line_not_object", lambda p: p.update(lines=["bad"]), "lines[0]"),
    ("ship_missing", lambda p: p["lines"][0].pop("ship_no"), "lines[0].ship_no"),
    ("ship_blank", lambda p: p["lines"][0].update(ship_no="  "), "lines[0].ship_no"),
    ("ship_null", lambda p: p["lines"][0].update(ship_no=None), "lines[0].ship_no"),
    ("ship_number", lambda p: p["lines"][0].update(ship_no=123), "lines[0].ship_no"),
    ("ship_too_long", lambda p: p["lines"][0].update(ship_no="H" * 256), "lines[0].ship_no"),
    ("pallet_number", lambda p: p["lines"][0].update(pallet_no=12), "lines[0].pallet_no"),
    ("pallet_too_long", lambda p: p["lines"][0].update(pallet_no="P" * 129), "lines[0].pallet_no"),
    ("spec_number", lambda p: p["lines"][0].update(material_spec=12), "lines[0].material_spec"),
    ("spec_too_long", lambda p: p["lines"][0].update(material_spec="S" * 501), "lines[0].material_spec"),
    ("qty_missing", lambda p: p["lines"][0].pop("requested_quantity"), "lines[0].requested_quantity"),
    ("qty_null", lambda p: p["lines"][0].update(requested_quantity=None), "lines[0].requested_quantity"),
    ("qty_bool", lambda p: p["lines"][0].update(requested_quantity=True), "lines[0].requested_quantity"),
    ("qty_dict", lambda p: p["lines"][0].update(requested_quantity={}), "lines[0].requested_quantity"),
    ("qty_list", lambda p: p["lines"][0].update(requested_quantity=[]), "lines[0].requested_quantity"),
    ("qty_text", lambda p: p["lines"][0].update(requested_quantity="abc"), "lines[0].requested_quantity"),
    ("qty_negative", lambda p: p["lines"][0].update(requested_quantity="-1"), "lines[0].requested_quantity"),
    ("qty_zero", lambda p: p["lines"][0].update(requested_quantity=0), "lines[0].requested_quantity"),
    ("qty_nan", lambda p: p["lines"][0].update(requested_quantity="NaN"), "lines[0].requested_quantity"),
    ("qty_inf", lambda p: p["lines"][0].update(requested_quantity="Infinity"), "lines[0].requested_quantity"),
    ("qty_more_decimals", lambda p: p["lines"][0].update(requested_quantity="1.23456"), "lines[0].requested_quantity"),
    ("qty_too_large", lambda p: p["lines"][0].update(requested_quantity="100000000000000"), "lines[0].requested_quantity"),
    ("qty_rounding_text", lambda p: p["lines"][0].update(requested_quantity="1abc"), "lines[0].requested_quantity"),
    ("source_number", lambda p: p.update(source_document_no=123), "source_document_no"),
    ("source_too_long", lambda p: p.update(source_document_no="S" * 256), "source_document_no"),
    ("unknown_order_field", lambda p: p.update(extra=1), "extra"),
    ("unknown_line_field", lambda p: p["lines"][0].update(drawing_no="D-NO"), "lines[0].drawing_no"),
]


@pytest.mark.parametrize(
    "mutate,field", [item[1:] for item in BAD_CREATE_CASES], ids=[item[0] for item in BAD_CREATE_CASES]
)
def test_create_rejects_bad_values_without_writes(
    client, auth_headers, mutate, field
):
    payload = {"warehouse_id": 1, "lines": [_line()]}
    mutate(payload)
    before_counts = _outbound_counts()
    before_audits = _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_ORDER_CREATED")
    response = client.post(ORDERS_URL, json=payload, headers=auth_headers)
    assert response.status_code == 422, (payload, response.get_json())
    body = response.get_json()
    assert body["error"] == "prewarehouse_outbound_invalid"
    assert body["field"] == field
    assert _outbound_counts() == before_counts
    assert (
        _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_ORDER_CREATED")
        == before_audits
    )


def test_create_validates_whole_batch_and_accepts_max_precision(client, auth_headers):
    before = _outbound_counts()
    response = _create(
        client,
        auth_headers,
        lines=[_line(), _line(requested_quantity="0.00001")],
    )
    assert response.status_code == 422
    assert response.get_json()["field"] == "lines[1].requested_quantity"
    assert _outbound_counts() == before

    max_qty = "99999999999999.9999"
    created = _create_ok(
        client,
        auth_headers,
        lines=[_line(requested_quantity=max_qty), _line(requested_quantity="0.0001")],
    )
    assert created["lines"][0]["requested_quantity"] == max_qty
    assert created["lines"][1]["requested_quantity"] == "0.0001"
    assert created["requested_quantity_total"] == "100000000000000.0000"


def test_pallet_candidate_whole_pallet_over_and_short(client, auth_headers):
    _seed_standard_stock(client, auth_headers)
    created = _create_ok(
        client,
        auth_headers,
        lines=[
            _line(pallet_no="P-1", material_spec="规格乙", requested_quantity="5"),
            _line(pallet_no="P-1", material_spec="规格甲", requested_quantity="1"),
        ],
    )
    order_id = created["order_id"]
    first_line, second_line = created["lines"]
    objects = _objects(client, auth_headers)
    pallet = _object_by_type(objects, "PALLET", pallet_no="P-1")
    candidates = _candidates_ok(client, auth_headers, order_id, first_line["line_id"])
    assert candidates["mode"] == "PALLET"
    assert candidates["object_id"] == pallet["object_id"]
    assert candidates["available_quantity"] == "11.0000"
    assert candidates["specifications"] == [
        {
            "material_spec": "规格乙",
            "actual_quantity": "3.0000",
            "outbound_quantity": "0",
            "remaining_quantity": "3.0000",
            "stock_status": "IN_STOCK",
        },
        {
            "material_spec": "规格甲",
            "actual_quantity": "8.0000",
            "outbound_quantity": "0",
            "remaining_quantity": "8.0000",
            "stock_status": "IN_STOCK",
        },
    ]
    # Candidate reads never reserve or mutate.
    assert _outbound_counts()["shipyard_prewarehouse_outbound_confirmations"] == 0

    photo = _upload_ok(client, auth_headers, order_id)
    spec_bypass = _confirm(
        client,
        auth_headers,
        order_id,
        first_line["line_id"],
        photos=[photo["photo_id"]],
        mode="SPEC",
        allocations=[
            {
                "object_id": pallet["object_id"],
                "material_spec": "规格乙",
                "quantity": "1",
            }
        ],
    )
    assert spec_bypass.status_code == 409
    assert spec_bypass.get_json()["reason"] == "CANDIDATE_MODE_CHANGED"
    partial = _confirm(
        client,
        auth_headers,
        order_id,
        first_line["line_id"],
        photos=[photo["photo_id"]],
        mode="PALLET",
        allocations=[
            {
                "object_id": pallet["object_id"],
                "material_spec": "规格甲",
                "quantity": "1",
            }
        ],
    )
    assert partial.status_code == 422
    assert partial.get_json()["field"] == "allocations"
    assert _outbound_counts()["shipyard_prewarehouse_outbound_confirmations"] == 0

    confirmed = _confirm_ok(
        client,
        auth_headers,
        order_id,
        first_line["line_id"],
        photos=[photo["photo_id"]],
        mode="PALLET",
    )
    confirmation = confirmed["confirmation"]
    assert confirmation["mode"] == "PALLET"
    assert len(confirmation["allocations"]) == 2
    assert [(a["material_spec"], a["quantity"]) for a in confirmation["allocations"]] == [
        ("规格乙", "3.0000"),
        ("规格甲", "8.0000"),
    ]
    assert all(a["object_type"] == "PALLET" and a["pallet_no"] == "P-1" for a in confirmation["allocations"])
    assert [p["photo_id"] for p in confirmation["photos"]] == [photo["photo_id"]]
    assert confirmed["status"] == "PARTIAL"
    assert confirmed["lines"][0]["status"] == "COMPLETED"
    assert confirmed["lines"][0]["fulfilled_quantity"] == "11.0000"
    assert confirmed["lines"][0]["requested_quantity"] == "5.0000"
    assert confirmed["lines"][0]["remaining_quantity"] == "0.0000"
    assert confirmed["lines"][1]["status"] == "PENDING"
    assert confirmed["fulfilled_quantity_total"] == "11.0000"
    assert confirmed["remaining_quantity_total"] == "1.0000"

    after = _candidates_ok(client, auth_headers, order_id, second_line["line_id"])
    assert after["mode"] == "PALLET"
    assert after["available_quantity"] == "0.0000"
    assert {item["remaining_quantity"] for item in after["specifications"]} == {"0.0000"}
    assert {item["stock_status"] for item in after["specifications"]} == {"OUTBOUND"}
    exhausted = _confirm(
        client,
        auth_headers,
        order_id,
        second_line["line_id"],
        photos=[photo["photo_id"]],
        mode="PALLET",
    )
    assert exhausted.status_code == 409
    # The photo was already consumed by the first confirmation, or if a new
    # photo is supplied, the pallet is exhausted. Both failures are atomic.
    assert exhausted.get_json()["reason"] in {"PHOTO_UNAVAILABLE", "PALLET_EXHAUSTED"}
    fresh_photo = _upload_ok(client, auth_headers, order_id, name="second.png")
    exhausted = _confirm(
        client,
        auth_headers,
        order_id,
        second_line["line_id"],
        photos=[fresh_photo["photo_id"]],
        mode="PALLET",
    )
    assert exhausted.status_code == 409
    assert exhausted.get_json()["reason"] == "PALLET_EXHAUSTED"
    detail = _detail_ok(client, auth_headers, order_id)
    assert detail["status"] == "PARTIAL"
    assert len(detail["confirmations"]) == 1
    assert len(detail["allocations"]) == 2
    assert len(detail["photos"]) == 2
    assert sum(1 for photo_item in detail["photos"] if photo_item["record_id"] is not None) == 1


def test_pallet_short_stays_partial_and_deducts_full_pallet(client, auth_headers):
    _seed_standard_stock(client, auth_headers)
    created = _create_ok(
        client,
        auth_headers,
        lines=[_line(pallet_no="P-1", material_spec="规格乙", requested_quantity="20")],
    )
    order_id, line = created["order_id"], created["lines"][0]
    photo = _upload_ok(client, auth_headers, order_id)
    confirmed = _confirm_ok(
        client,
        auth_headers,
        order_id,
        line["line_id"],
        photos=[photo["photo_id"]],
        mode="PALLET",
    )
    assert confirmed["confirmation"]["allocations"]
    assert sum(Decimal(a["quantity"]) for a in confirmed["confirmation"]["allocations"]) == Decimal("11")
    assert confirmed["lines"][0]["status"] == "PARTIAL"
    assert confirmed["lines"][0]["fulfilled_quantity"] == "11.0000"
    assert confirmed["lines"][0]["remaining_quantity"] == "9.0000"
    assert confirmed["status"] == "PARTIAL"
    objects = _objects(client, auth_headers)
    pallet = _object_by_type(objects, "PALLET", pallet_no="P-1")
    assert pallet["actual_quantity_total"] == "11.0000"
    assert pallet["outbound_quantity_total"] == "11.0000"
    assert pallet["remaining_quantity_total"] == "0.0000"
    assert pallet["stock_status"] == "OUTBOUND"
    assert all(spec["stock_status"] == "OUTBOUND" for spec in pallet["specifications"])


def test_spec_candidates_exact_cross_object_partial_and_repeat(client, auth_headers):
    _seed_standard_stock(client, auth_headers)
    before_objects = _objects(client, auth_headers)
    p1 = _object_by_type(before_objects, "PALLET", pallet_no="P-1")
    p2 = _object_by_type(before_objects, "PALLET", pallet_no="P-2")
    drawn = _object_by_type(before_objects, "DRAWING", drawing_no="D-DRAW")
    manual = _object_by_type(before_objects, "MANUAL", item_name="人工物")
    created = _create_ok(
        client,
        auth_headers,
        lines=[
            _line(
                ship_no=" H-OUT ",
                pallet_no="  ",
                material_spec="  规格甲  ",
                requested_quantity="10",
            )
        ],
    )
    order_id, line = created["order_id"], created["lines"][0]
    candidates = _candidates_ok(client, auth_headers, order_id, line["line_id"])
    assert candidates["mode"] == "SPEC"
    assert {item["object_id"] for item in candidates["candidates"]} == {
        p1["object_id"],
        p2["object_id"],
        drawn["object_id"],
        manual["object_id"],
    }
    by_id = {item["object_id"]: item for item in candidates["candidates"]}
    assert by_id[p1["object_id"]] == {
        "object_id": p1["object_id"],
        "object_type": "PALLET",
        "ship_no": "H-OUT",
        "pallet_no": "P-1",
        "drawing_no": None,
        "item_name": None,
        "material_spec": "规格甲",
        "actual_quantity": "8.0000",
        "outbound_quantity": "0",
        "remaining_quantity": "8.0000",
    }
    assert by_id[manual["object_id"]]["object_type"] == "MANUAL"
    assert by_id[manual["object_id"]]["item_name"] == "人工物"
    assert by_id[drawn["object_id"]]["object_type"] == "DRAWING"
    assert by_id[drawn["object_id"]]["drawing_no"] == "D-DRAW"
    assert all(item["material_spec"] == "规格甲" for item in candidates["candidates"])
    assert {item["outbound_quantity"] for item in candidates["candidates"]} == {"0"}
    assert all(Decimal(item["remaining_quantity"]) > 0 for item in candidates["candidates"])

    photo = _upload_ok(client, auth_headers, order_id)
    first = _confirm_ok(
        client,
        auth_headers,
        order_id,
        line["line_id"],
        photos=[photo["photo_id"]],
        mode="SPEC",
        allocations=[
            {"object_id": p1["object_id"], "material_spec": "规格甲", "quantity": "3"},
            {"object_id": manual["object_id"], "material_spec": "规格甲", "quantity": "1"},
        ],
    )
    assert first["status"] == "PARTIAL"
    assert first["lines"][0]["status"] == "PARTIAL"
    assert first["lines"][0]["fulfilled_quantity"] == "4.0000"
    assert first["lines"][0]["remaining_quantity"] == "6.0000"
    assert first["confirmation"]["mode"] == "SPEC"
    assert [
        (item["object_id"], item["quantity"])
        for item in first["confirmation"]["allocations"]
    ] == [(p1["object_id"], "3.0000"), (manual["object_id"], "1.0000")]

    after_first = _objects(client, auth_headers)
    p1_after = _object_by_type(after_first, "PALLET", pallet_no="P-1")
    manual_after = _object_by_type(after_first, "MANUAL", item_name="人工物")
    assert _spec(p1_after, "规格甲")["actual_quantity"] == "8.0000"
    assert _spec(p1_after, "规格甲")["outbound_quantity"] == "3.0000"
    assert _spec(p1_after, "规格甲")["remaining_quantity"] == "5.0000"
    assert _spec(p1_after, "规格甲")["stock_status"] == "PARTIAL_OUT"
    assert _spec(p1_after, "规格乙")["outbound_quantity"] == "0"
    assert p1_after["outbound_quantity_total"] == "3.0000"
    assert p1_after["remaining_quantity_total"] == "8.0000"
    assert p1_after["stock_status"] == "PARTIAL_OUT"
    assert _spec(manual_after, "规格甲")["remaining_quantity"] == "1.0000"
    assert _spec(manual_after, "规格甲")["stock_status"] == "PARTIAL_OUT"
    assert manual_after["stock_status"] == "PARTIAL_OUT"

    second_candidates = _candidates_ok(client, auth_headers, order_id, line["line_id"])
    second_rem = {
        item["object_id"]: item["remaining_quantity"]
        for item in second_candidates["candidates"]
    }
    assert second_rem[p1["object_id"]] == "5.0000"
    assert second_rem[p2["object_id"]] == "7.0000"
    assert second_rem[drawn["object_id"]] == "4.0000"
    assert second_rem[manual["object_id"]] == "1.0000"

    second_photo = _upload_ok(client, auth_headers, order_id, name="second.png")
    second = _confirm_ok(
        client,
        auth_headers,
        order_id,
        line["line_id"],
        photos=[second_photo["photo_id"]],
        mode="SPEC",
        allocations=[
            {"object_id": manual["object_id"], "material_spec": "规格甲", "quantity": "1"},
            {"object_id": p2["object_id"], "material_spec": "规格甲", "quantity": "5"},
        ],
    )
    assert second["status"] == "COMPLETED"
    assert second["lines"][0]["status"] == "COMPLETED"
    assert second["lines"][0]["fulfilled_quantity"] == "10.0000"
    assert second["lines"][0]["remaining_quantity"] == "0.0000"
    assert len(second["confirmations"]) == 2
    final = _objects(client, auth_headers)
    p2_final = _object_by_type(final, "PALLET", pallet_no="P-2")
    manual_final = _object_by_type(final, "MANUAL", item_name="人工物")
    assert _spec(p2_final, "规格甲")["outbound_quantity"] == "5.0000"
    assert _spec(p2_final, "规格甲")["remaining_quantity"] == "2.0000"
    assert _spec(p2_final, "规格甲")["stock_status"] == "PARTIAL_OUT"
    assert _spec(manual_final, "规格甲")["remaining_quantity"] == "0.0000"
    assert manual_final["outbound_quantity_total"] == "2.0000"
    assert manual_final["remaining_quantity_total"] == "0.0000"
    assert manual_final["stock_status"] == "OUTBOUND"
    third_photo = _upload_ok(client, auth_headers, order_id, name="third.png")
    repeated = _confirm(
        client,
        auth_headers,
        order_id,
        line["line_id"],
        photos=[third_photo["photo_id"]],
        mode="SPEC",
        allocations=[
            {"object_id": p2["object_id"], "material_spec": "规格甲", "quantity": "1"}
        ],
    )
    assert repeated.status_code == 409
    assert repeated.get_json()["reason"] == "LINE_COMPLETED"
    assert len(_detail_ok(client, auth_headers, order_id)["confirmations"]) == 2


def _seed_nonstandard_stock(client, headers):
    rows = [
        _std_row(
            "DN-B169-NULL",
            ship="H-NULL",
            pallet="P-NULL",
            spec=None,
            drawing_no="D-NULL",
            item="空规格物",
            qty=4,
        ),
        _std_row(
            "DN-B169-OTHER",
            ship="H-OTHER",
            pallet="P-OTHER",
            spec="规格甲",
            drawing_no="D-OTHER",
            item="他船物",
            qty=9,
        ),
    ]
    drawing._import_rows(
        client, headers, rows, filename="B169-null-other-stock.xlsx"
    )
    _register_note(
        client,
        headers,
        "DN-B169-NULL",
        None,
        [
            drawing._pallet_payload(
                "P-NULL",
                "4",
                ship="H-NULL",
                material_spec=None,
                location="LOC-NULL",
            )
        ],
    )
    _register_note(
        client,
        headers,
        "DN-B169-OTHER",
        None,
        [
            drawing._pallet_payload(
                "P-OTHER",
                "9",
                ship="H-OTHER",
                material_spec="规格甲",
                location="LOC-OTHER",
            )
        ],
    )


def test_spec_mode_for_placeholders_null_spec_and_ship_isolation(client, auth_headers):
    _seed_standard_stock(client, auth_headers)
    _seed_nonstandard_stock(client, auth_headers)
    for pallet_no in (None, "", "   ", "/", "／", "P-DOES-NOT-EXIST"):
        created = _create_ok(
            client,
            auth_headers,
            lines=[
                _line(
                    pallet_no=pallet_no,
                    material_spec="规格甲",
                    requested_quantity="1",
                )
            ],
        )
        candidates = _candidates_ok(
            client, auth_headers, created["order_id"], created["lines"][0]["line_id"]
        )
        assert candidates["mode"] == "SPEC", pallet_no
        assert len(candidates["candidates"]) == 4
        assert all(
            item["ship_no"] == "H-OUT" and item["material_spec"] == "规格甲"
            for item in candidates["candidates"]
        )
        assert all(
            item["pallet_no"] != "P-OTHER" for item in candidates["candidates"]
        )

    objects = _objects(client, auth_headers)
    null_pallet = _object_by_type(objects, "PALLET", pallet_no="P-NULL")
    other_pallet = _object_by_type(objects, "PALLET", pallet_no="P-OTHER")
    null_spec = _spec(null_pallet, None)
    assert null_spec["actual_quantity"] == "4.0000"
    assert null_spec["outbound_quantity"] == "0"
    assert null_spec["stock_status"] == "IN_STOCK"
    assert null_pallet["object_id"] != other_pallet["object_id"]

    null_line = _create_ok(
        client,
        auth_headers,
        lines=[
            _line(
                ship_no="H-NULL",
                pallet_no="P-DOES-NOT-EXIST",
                material_spec=None,
                requested_quantity="1",
            )
        ],
    )
    null_candidates = _candidates_ok(
        client,
        auth_headers,
        null_line["order_id"],
        null_line["lines"][0]["line_id"],
    )
    assert null_candidates["mode"] == "SPEC"
    assert null_candidates["candidates"] == []
    null_photo = _upload_ok(client, auth_headers, null_line["order_id"])
    null_attempt = _confirm(
        client,
        auth_headers,
        null_line["order_id"],
        null_line["lines"][0]["line_id"],
        photos=[null_photo["photo_id"]],
        mode="SPEC",
        allocations=[
            {
                "object_id": null_pallet["object_id"],
                "material_spec": None,
                "quantity": "1",
            }
        ],
    )
    assert null_attempt.status_code == 409
    assert null_attempt.get_json()["reason"] == "NOT_A_CANDIDATE"

    # A real PALLET target with a NULL received spec is still a whole-pallet
    # target; the allocation preserves material_spec null rather than "null".
    pallet_order = _create_ok(
        client,
        auth_headers,
        lines=[
            _line(
                ship_no="H-NULL",
                pallet_no="P-NULL",
                material_spec="规格甲",
                requested_quantity="4",
            )
        ],
    )
    pallet_candidates = _candidates_ok(
        client,
        auth_headers,
        pallet_order["order_id"],
        pallet_order["lines"][0]["line_id"],
    )
    assert pallet_candidates["mode"] == "PALLET"
    assert pallet_candidates["object_id"] == null_pallet["object_id"]
    assert pallet_candidates["specifications"][0]["material_spec"] is None
    pallet_photo = _upload_ok(client, auth_headers, pallet_order["order_id"])
    confirmed = _confirm_ok(
        client,
        auth_headers,
        pallet_order["order_id"],
        pallet_order["lines"][0]["line_id"],
        photos=[pallet_photo["photo_id"]],
        mode="PALLET",
    )
    assert confirmed["confirmation"]["allocations"][0]["material_spec"] is None
    assert confirmed["confirmation"]["allocations"][0]["quantity"] == "4.0000"
    final = _objects(client, auth_headers)
    null_final = _object_by_type(final, "PALLET", pallet_no="P-NULL")
    assert _spec(null_final, None)["outbound_quantity"] == "4.0000"
    assert _spec(null_final, None)["remaining_quantity"] == "0.0000"
    assert null_final["stock_status"] == "OUTBOUND"


def test_spec_confirmation_validation_bounds_and_rollback_are_atomic(client, auth_headers):
    import copy

    _seed_standard_stock(client, auth_headers)
    objects = _objects(client, auth_headers)
    p1 = _object_by_type(objects, "PALLET", pallet_no="P-1")
    p2 = _object_by_type(objects, "PALLET", pallet_no="P-2")
    created = _create_ok(
        client, auth_headers, lines=[_line(pallet_no=None, requested_quantity="5")]
    )
    order_id, line = created["order_id"], created["lines"][0]
    photo = _upload_ok(client, auth_headers, order_id)
    url = f"{ORDERS_URL}/{order_id}/lines/{line['line_id']}/confirmations"
    valid = {
        "client_request_id": "B169-valid-shape",
        "label_photo_ids": [photo["photo_id"]],
        "mode": "SPEC",
        "allocations": [
            {"object_id": p1["object_id"], "material_spec": "规格甲", "quantity": "1"}
        ],
    }

    def post(payload):
        return client.post(url, json=payload, headers=auth_headers)

    invalid_cases = []

    def add_case(name, mutate, field):
        payload = copy.deepcopy(valid)
        mutate(payload)
        invalid_cases.append((name, payload, field))

    add_case("missing_key", lambda p: p.pop("client_request_id"), "client_request_id")
    add_case("blank_key", lambda p: p.update(client_request_id="  "), "client_request_id")
    add_case("bad_key_type", lambda p: p.update(client_request_id=1), "client_request_id")
    add_case("long_key", lambda p: p.update(client_request_id="K" * 256), "client_request_id")
    add_case("missing_photos", lambda p: p.pop("label_photo_ids"), "label_photo_ids")
    add_case("empty_photos", lambda p: p.update(label_photo_ids=[]), "label_photo_ids")
    add_case("bad_photo_case", lambda p: p.update(label_photo_ids=["bad"]), "label_photo_ids[0]")
    add_case(
        "duplicate_photos",
        lambda p: p.update(label_photo_ids=[photo["photo_id"]] * 2),
        "label_photo_ids[1]",
    )
    add_case("missing_mode", lambda p: p.pop("mode"), "mode")
    add_case("bad_mode", lambda p: p.update(mode="MANUAL"), "mode")
    add_case("unknown_field", lambda p: p.update(drawing_no="D-NO"), "drawing_no")
    add_case("missing_allocations", lambda p: p.pop("allocations"), "allocations")
    add_case("empty_allocations", lambda p: p.update(allocations=[]), "allocations")
    add_case("allocations_shape", lambda p: p.update(allocations={}), "allocations")
    add_case("allocation_item_shape", lambda p: p.update(allocations=["bad"]), "allocations[0]")
    add_case("object_id_missing", lambda p: p["allocations"][0].pop("object_id"), "allocations[0].object_id")
    add_case("object_id_bad", lambda p: p["allocations"][0].update(object_id="not-an-object"), "allocations[0].object_id")
    add_case("unknown_allocation_field", lambda p: p["allocations"][0].update(delivery_note_no="DN"), "allocations[0].delivery_note_no")
    add_case("qty_missing", lambda p: p["allocations"][0].pop("quantity"), "allocations[0].quantity")
    add_case("qty_zero", lambda p: p["allocations"][0].update(quantity=0), "allocations[0].quantity")
    add_case("qty_negative", lambda p: p["allocations"][0].update(quantity=-1), "allocations[0].quantity")
    add_case("qty_bool", lambda p: p["allocations"][0].update(quantity=True), "allocations[0].quantity")
    add_case("qty_more_decimals", lambda p: p["allocations"][0].update(quantity="1.23456"), "allocations[0].quantity")
    add_case(
        "duplicate_bucket",
        lambda p: p.update(
            allocations=[
                {"object_id": p1["object_id"], "material_spec": "规格甲", "quantity": "1"},
                {"object_id": p1["object_id"], "material_spec": "规格甲", "quantity": "2"},
            ]
        ),
        "allocations[1]",
    )
    for name, payload, expected_field in invalid_cases:
        if expected_field != "client_request_id":
            payload["client_request_id"] = f"B169-bad-{name}-{uuid.uuid4()}"
        before = _outbound_counts()
        before_audit = _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_CONFIRMED")
        response = post(payload)
        assert response.status_code == 422, (name, response.get_json())
        assert response.get_json()["field"] == expected_field, name
        assert _outbound_counts() == before, name
        assert _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_CONFIRMED") == before_audit, name

    conflict_cases = [
        (
            "unknown_object",
            [
                {
                    "object_id": "pallet:1:" + "0" * 32,
                    "material_spec": "规格甲",
                    "quantity": "1",
                }
            ],
            "NOT_A_CANDIDATE",
        ),
        (
            "wrong_spec",
            [
                {
                    "object_id": p1["object_id"],
                    "material_spec": "规格乙",
                    "quantity": "1",
                }
            ],
            "NOT_A_CANDIDATE",
        ),
        (
            "over_stock",
            [
                {
                    "object_id": p1["object_id"],
                    "material_spec": "规格甲",
                    "quantity": "9",
                }
            ],
            "INSUFFICIENT_STOCK",
        ),
        (
            "over_demand_across_objects",
            [
                {
                    "object_id": p1["object_id"],
                    "material_spec": "规格甲",
                    "quantity": "3",
                },
                {
                    "object_id": p2["object_id"],
                    "material_spec": "规格甲",
                    "quantity": "3",
                },
            ],
            "DEMAND_EXCEEDED",
        ),
    ]
    for name, allocations, reason in conflict_cases:
        before = _outbound_counts()
        before_audit = _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_CONFIRMED")
        payload = copy.deepcopy(valid)
        payload["client_request_id"] = f"B169-conflict-{name}-{uuid.uuid4()}"
        payload["allocations"] = allocations
        response = post(payload)
        assert response.status_code == 409, (name, response.get_json())
        assert response.get_json()["reason"] == reason, name
        assert _outbound_counts() == before, name
        assert _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_CONFIRMED") == before_audit, name
        assert _detail_ok(client, auth_headers, order_id)["lines"][0]["status"] == "PENDING"

    unknown_photo_payload = copy.deepcopy(valid)
    unknown_photo_payload.update(
        client_request_id=f"B169-unknown-photo-{uuid.uuid4()}",
        label_photo_ids=[str(uuid.uuid4())],
    )
    unknown_photo = post(unknown_photo_payload)
    assert unknown_photo.status_code == 409
    assert unknown_photo.get_json()["reason"] == "PHOTO_UNAVAILABLE"
    photo_row = drawing._sql_one(
        "SELECT record_id FROM shipyard_prewarehouse_outbound_label_photos WHERE photo_id = %s",
        (photo["photo_id"],),
    )
    assert photo_row[0] is None
    assert _outbound_counts()["shipyard_prewarehouse_outbound_confirmations"] == 0
    assert _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_CONFIRMED") == 0

    partial = post(
        {
            **valid,
            "client_request_id": f"B169-partial-{uuid.uuid4()}",
            "allocations": [
                {"object_id": p1["object_id"], "material_spec": "规格甲", "quantity": "2"},
                {"object_id": p2["object_id"], "material_spec": "规格甲", "quantity": "1"},
            ],
        }
    )
    assert partial.status_code == 201, partial.get_json()
    assert partial.get_json()["lines"][0]["status"] == "PARTIAL"
    assert partial.get_json()["lines"][0]["remaining_quantity"] == "2.0000"

    photo2 = _upload_ok(client, auth_headers, order_id, name="photo2.png")
    before_confirmations = _outbound_counts()["shipyard_prewarehouse_outbound_confirmations"]
    over_remaining = post(
        {
            **valid,
            "client_request_id": f"B169-over-remaining-{uuid.uuid4()}",
            "label_photo_ids": [photo2["photo_id"]],
            "allocations": [
                {"object_id": p1["object_id"], "material_spec": "规格甲", "quantity": "3"}
            ],
        }
    )
    assert over_remaining.status_code == 409
    assert over_remaining.get_json()["reason"] == "DEMAND_EXCEEDED"
    assert _outbound_counts()["shipyard_prewarehouse_outbound_confirmations"] == before_confirmations
    assert drawing._sql_one(
        "SELECT record_id FROM shipyard_prewarehouse_outbound_label_photos WHERE photo_id = %s",
        (photo2["photo_id"],),
    )[0] is None
    assert _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_CONFIRMED") == 1

    completed = post(
        {
            **valid,
            "client_request_id": f"B169-complete-{uuid.uuid4()}",
            "label_photo_ids": [photo2["photo_id"]],
            "allocations": [
                {"object_id": p1["object_id"], "material_spec": "规格甲", "quantity": "2"}
            ],
        }
    )
    assert completed.status_code == 201, completed.get_json()
    assert completed.get_json()["status"] == "COMPLETED"
    assert completed.get_json()["lines"][0]["fulfilled_quantity"] == "5.0000"
    assert completed.get_json()["lines"][0]["remaining_quantity"] == "0.0000"
    photo3 = _upload_ok(client, auth_headers, order_id, name="photo3.png")
    counts_before_closed = _outbound_counts()
    closed = post(
        {
            **valid,
            "client_request_id": f"B169-closed-{uuid.uuid4()}",
            "label_photo_ids": [photo3["photo_id"]],
        }
    )
    assert closed.status_code == 409
    assert closed.get_json()["reason"] == "LINE_COMPLETED"
    assert _outbound_counts() == counts_before_closed

    final = _objects(client, auth_headers)
    p1_final = _object_by_type(final, "PALLET", pallet_no="P-1")
    p2_final = _object_by_type(final, "PALLET", pallet_no="P-2")
    assert _spec(p1_final, "规格甲")["outbound_quantity"] == "4.0000"
    assert _spec(p1_final, "规格甲")["remaining_quantity"] == "4.0000"
    assert _spec(p2_final, "规格甲")["outbound_quantity"] == "1.0000"
    assert _spec(p2_final, "规格甲")["remaining_quantity"] == "6.0000"
    assert _spec(p1_final, "规格乙")["outbound_quantity"] == "0"


def test_confirmation_audit_failure_rolls_back_confirmation_allocation_and_binding(
    client, auth_headers, monkeypatch
):
    import services.shipyard.prewarehouse_outbound_service as service

    _seed_standard_stock(client, auth_headers)
    created = _create_ok(client, auth_headers)
    order_id, line = created["order_id"], created["lines"][0]
    photo = _upload_ok(client, auth_headers, order_id)
    before = _outbound_counts()
    before_confirmed_audit = _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_CONFIRMED")

    def fail_audit(*args, **kwargs):
        raise RuntimeError("B169 synthetic audit failure")

    monkeypatch.setattr(service, "write_audit_log", fail_audit)
    with pytest.raises(RuntimeError, match="B169 synthetic audit failure"):
        _confirm(
            client,
            auth_headers,
            order_id,
            line["line_id"],
            photos=[photo["photo_id"]],
            mode="PALLET",
        )
    assert _outbound_counts() == before
    assert _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_CONFIRMED") == before_confirmed_audit
    assert drawing._sql_one(
        "SELECT record_id FROM shipyard_prewarehouse_outbound_label_photos WHERE photo_id = %s",
        (photo["photo_id"],),
    )[0] is None
    detail = _detail_ok(client, auth_headers, order_id)
    assert detail["status"] == "PENDING"
    assert detail["lines"][0]["fulfilled_quantity"] == "0.0000"
    assert detail["confirmations"] == [] and detail["allocations"] == []
    assert _spec(_object_by_type(_objects(client, auth_headers), "PALLET", pallet_no="P-1"), "规格甲")["remaining_quantity"] == "8.0000"

    # The failed transaction kept the uploaded original available.
    monkeypatch.undo()
    succeeded = _confirm_ok(
        client,
        auth_headers,
        order_id,
        line["line_id"],
        photos=[photo["photo_id"]],
        mode="PALLET",
    )
    assert len(succeeded["confirmation"]["photos"]) == 1
    assert succeeded["confirmation"]["photos"][0]["photo_id"] == photo["photo_id"]


def test_confirmation_idempotency_retry_reuse_and_duplicate(client, auth_headers):
    _seed_standard_stock(client, auth_headers)
    created = _create_ok(
        client, auth_headers, lines=[_line(pallet_no="P-1", requested_quantity="5")]
    )
    order_id, line = created["order_id"], created["lines"][0]
    photo_a = _upload_ok(client, auth_headers, order_id, name="a.png")
    photo_b = _upload_ok(client, auth_headers, order_id, name="b.png")
    key = f"B169-idem-{uuid.uuid4()}"
    first_response = _confirm(
        client,
        auth_headers,
        order_id,
        line["line_id"],
        key=key,
        photos=[photo_a["photo_id"]],
        mode="PALLET",
    )
    assert first_response.status_code == 201, first_response.get_json()
    first = first_response.get_json()
    assert first["status"] == "COMPLETED"
    confirmation_id = first["confirmation"]["record_id"]
    after_first = _outbound_counts()
    audit_after_first = _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_CONFIRMED")
    assert after_first["shipyard_prewarehouse_outbound_confirmations"] == 1
    assert after_first["shipyard_prewarehouse_outbound_allocations"] == 2
    assert audit_after_first == 1

    retry_response = _confirm(
        client,
        auth_headers,
        order_id,
        line["line_id"],
        key=key,
        photos=[photo_a["photo_id"]],
        mode="PALLET",
    )
    assert retry_response.status_code == 200, retry_response.get_json()
    assert retry_response.get_json() == first
    assert _outbound_counts() == after_first
    assert _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_CONFIRMED") == audit_after_first
    p1 = _object_by_type(_objects(client, auth_headers), "PALLET", pallet_no="P-1")
    assert p1["outbound_quantity_total"] == "11.0000"
    assert p1["remaining_quantity_total"] == "0.0000"
    assert p1["stock_status"] == "OUTBOUND"

    changed_photo = _confirm(
        client,
        auth_headers,
        order_id,
        line["line_id"],
        key=key,
        photos=[photo_b["photo_id"]],
        mode="PALLET",
    )
    assert changed_photo.status_code == 409
    assert changed_photo.get_json()["reason"] == "IDEMPOTENCY_KEY_REUSED"
    assert _outbound_counts() == after_first

    changed_mode = _confirm(
        client,
        auth_headers,
        order_id,
        line["line_id"],
        key=key,
        photos=[photo_b["photo_id"]],
        mode="SPEC",
        allocations=[
            {"object_id": p1["object_id"], "material_spec": "规格甲", "quantity": "1"}
        ],
    )
    assert changed_mode.status_code == 409
    assert changed_mode.get_json()["reason"] == "IDEMPOTENCY_KEY_REUSED"
    assert _outbound_counts() == after_first

    other = _create_ok(
        client, auth_headers, lines=[_line(pallet_no="P-2", requested_quantity="1")]
    )
    photo_other = _upload_ok(client, auth_headers, other["order_id"], name="other.png")
    after_creating_other = _outbound_counts()
    changed_order = _confirm(
        client,
        auth_headers,
        other["order_id"],
        other["lines"][0]["line_id"],
        key=key,
        photos=[photo_other["photo_id"]],
        mode="PALLET",
    )
    assert changed_order.status_code == 409
    assert changed_order.get_json()["reason"] == "IDEMPOTENCY_KEY_REUSED"
    assert _outbound_counts() == after_creating_other
    assert _detail_ok(client, auth_headers, other["order_id"])["lines"][0]["status"] == "PENDING"

    duplicate = _confirm(
        client,
        auth_headers,
        order_id,
        line["line_id"],
        key=f"B169-duplicate-{uuid.uuid4()}",
        photos=[photo_b["photo_id"]],
        mode="PALLET",
    )
    assert duplicate.status_code == 409
    assert duplicate.get_json()["reason"] == "LINE_COMPLETED"
    assert _outbound_counts() == after_creating_other
    assert drawing._sql_one(
        "SELECT record_id FROM shipyard_prewarehouse_outbound_label_photos WHERE photo_id = %s",
        (photo_b["photo_id"],),
    )[0] is None
    final = _detail_ok(client, auth_headers, order_id)
    assert [item["record_id"] for item in final["confirmations"]] == [confirmation_id]
    assert len(final["allocations"]) == 2


def test_photo_upload_original_bytes_validation_and_binding_atomicity(
    client, auth_headers, monkeypatch
):
    _seed_standard_stock(client, auth_headers)
    _seed_nonstandard_stock(client, auth_headers)
    order_a = _create_ok(
        client,
        auth_headers,
        lines=[
            _line(pallet_no="P-1", requested_quantity="5"),
            _line(pallet_no="P-2", requested_quantity="7"),
        ],
    )
    order_b = _create_ok(
        client,
        auth_headers,
        lines=[
            _line(
                ship_no="H-NULL",
                pallet_no="P-NULL",
                material_spec="规格甲",
                requested_quantity="4",
            )
        ],
    )
    audit_before = _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_PHOTO_UPLOADED")
    photo_a_response = _upload(client, auth_headers, order_a["order_id"], name="原图.png")
    assert photo_a_response.status_code == 201, photo_a_response.get_json()
    photo_a = photo_a_response.get_json()["photo"]
    assert photo_a["order_id"] == order_a["order_id"]
    assert photo_a["record_id"] is None
    assert photo_a["file_name"].endswith(".png")
    assert photo_a["content_type"] == "image/png"
    assert photo_a["file_size"] == len(PNG_BYTES)
    assert photo_a["uploaded_by"] == "admin"
    assert "file_bytes" not in photo_a and "sha256" not in photo_a
    datetime.fromisoformat(photo_a["created_at"])
    row = drawing._sql_one(
        """
        SELECT warehouse_id, order_id, record_id, file_size, file_sha256,
               file_bytes
          FROM shipyard_prewarehouse_outbound_label_photos
         WHERE photo_id = %s
        """,
        (photo_a["photo_id"],),
    )
    assert row[0] == 1 and str(row[1]) == order_a["order_id"] and row[2] is None
    assert row[3] == len(PNG_BYTES)
    assert row[4] == hashlib.sha256(PNG_BYTES).hexdigest()
    assert bytes(row[5]) == PNG_BYTES
    assert (
        _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_PHOTO_UPLOADED")
        == audit_before + 1
    )

    downloaded = client.get(
        f"{PHOTOS_URL}/{photo_a['photo_id']}", headers=auth_headers
    )
    assert downloaded.status_code == 200
    assert downloaded.data == PNG_BYTES
    assert downloaded.mimetype == "image/png"
    assert client.get(f"{PHOTOS_URL}/{photo_a['photo_id']}").status_code == 401

    counts_after_upload = _outbound_counts()
    audit_after_upload = _audit_count(
        "SHIPYARD_PREWAREHOUSE_OUTBOUND_PHOTO_UPLOADED"
    )
    photo_url = f"{ORDERS_URL}/{order_a['order_id']}/label-photos"
    wrong_type = client.post(photo_url, json={}, headers=auth_headers)
    assert wrong_type.status_code == 415
    assert wrong_type.get_json()["error"] == "unsupported_media_type"
    missing_file = client.post(
        photo_url, data={}, content_type="multipart/form-data", headers=auth_headers
    )
    assert missing_file.status_code == 400
    assert missing_file.get_json()["error"] == "file_required"
    for bad_content in (b"", BROKEN_PNG_BYTES, b"not an image"):
        bad = _upload(client, auth_headers, order_a["order_id"], bad_content, name="bad.png")
        assert bad.status_code == 415, (bad_content, bad.get_json())
        assert bad.get_json()["error"] == "unsupported_file_type"
    import routes.shipyard.prewarehouse as prewarehouse_routes

    def too_large(*args, **kwargs):
        raise prewarehouse_routes.UploadTooLargeError("B169 too large")

    with monkeypatch.context() as patch:
        patch.setattr(prewarehouse_routes, "read_upload_bytes", too_large)
        large = _upload(client, auth_headers, order_a["order_id"])
    assert large.status_code == 413
    assert large.get_json()["error"] == "file_too_large"
    assert _outbound_counts() == counts_after_upload
    assert (
        _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_PHOTO_UPLOADED")
        == audit_after_upload
    )

    photo_b = _upload_ok(client, auth_headers, order_b["order_id"], name="b.png")
    before_attempt = _outbound_counts()
    before_confirmed_audit = _audit_count(
        "SHIPYARD_PREWAREHOUSE_OUTBOUND_CONFIRMED"
    )
    mixed = _confirm(
        client,
        auth_headers,
        order_a["order_id"],
        order_a["lines"][0]["line_id"],
        photos=[photo_a["photo_id"], photo_b["photo_id"]],
        mode="PALLET",
    )
    assert mixed.status_code == 409
    assert mixed.get_json()["reason"] == "PHOTO_UNAVAILABLE"
    assert _outbound_counts() == before_attempt
    assert _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_CONFIRMED") == before_confirmed_audit
    for photo_id in (photo_a["photo_id"], photo_b["photo_id"]):
        assert drawing._sql_one(
            "SELECT record_id FROM shipyard_prewarehouse_outbound_label_photos WHERE photo_id = %s",
            (photo_id,),
        )[0] is None

    cross_order = _confirm(
        client,
        auth_headers,
        order_b["order_id"],
        order_b["lines"][0]["line_id"],
        photos=[photo_a["photo_id"]],
        mode="PALLET",
    )
    assert cross_order.status_code == 409
    assert cross_order.get_json()["reason"] == "PHOTO_UNAVAILABLE"
    assert _outbound_counts() == before_attempt

    first = _confirm_ok(
        client,
        auth_headers,
        order_a["order_id"],
        order_a["lines"][0]["line_id"],
        photos=[photo_a["photo_id"]],
        mode="PALLET",
    )
    record_id = first["confirmation"]["record_id"]
    count_after_first = _outbound_counts()
    rebound = _confirm(
        client,
        auth_headers,
        order_a["order_id"],
        order_a["lines"][1]["line_id"],
        photos=[photo_a["photo_id"]],
        mode="PALLET",
    )
    assert rebound.status_code == 409
    assert rebound.get_json()["reason"] == "PHOTO_UNAVAILABLE"
    assert _outbound_counts() == count_after_first
    assert str(drawing._sql_one(
        "SELECT record_id FROM shipyard_prewarehouse_outbound_label_photos WHERE photo_id = %s",
        (photo_a["photo_id"],),
    )[0]) == record_id
    assert _detail_ok(client, auth_headers, order_a["order_id"])["lines"][1]["status"] == "PENDING"

    photo_a2 = _upload_ok(
        client, auth_headers, order_a["order_id"], name="a-second.png"
    )
    second = _confirm_ok(
        client,
        auth_headers,
        order_a["order_id"],
        order_a["lines"][1]["line_id"],
        photos=[photo_a2["photo_id"]],
        mode="PALLET",
    )
    assert second["status"] == "COMPLETED"
    assert second["confirmation"]["photos"][0]["photo_id"] == photo_a2["photo_id"]
    # The rejected cross-order/mixed attempts did not lose or bind photo_b.
    still_own = _confirm_ok(
        client,
        auth_headers,
        order_b["order_id"],
        order_b["lines"][0]["line_id"],
        photos=[photo_b["photo_id"]],
        mode="PALLET",
    )
    assert still_own["confirmation"]["photos"][0]["photo_id"] == photo_b["photo_id"]
    assert len(_detail_ok(client, auth_headers, order_a["order_id"])["confirmations"]) == 2


def test_permissions_roles_page_warehouse_scope_and_unknowns(
    client, auth_headers, app
):
    _seed_standard_stock(client, auth_headers)
    admin_order = _create_ok(
        client,
        auth_headers,
        lines=[
            _line(pallet_no="P-1", requested_quantity="5"),
            _line(pallet_no=None, requested_quantity="3"),
        ],
    )
    admin_photo = _upload_ok(client, auth_headers, admin_order["order_id"])
    order_id = admin_order["order_id"]
    first_line = admin_order["lines"][0]
    photo_id = admin_photo["photo_id"]

    outbound = drawing._create_role_user(
        client,
        auth_headers,
        role="OUTBOUND",
        page_keys=["shipyard-outbound"],
        warehouse_ids=[1],
    )
    manager = drawing._create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["shipyard-outbound"],
        warehouse_ids=[1],
    )
    viewer = drawing._create_role_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=["shipyard-outbound"],
        warehouse_ids=[1],
    )
    receiver = drawing._create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=["shipyard-outbound"],
        warehouse_ids=[1],
    )
    no_page = drawing._create_role_user(
        client,
        auth_headers,
        role="OUTBOUND",
        page_keys=[],
        warehouse_ids=[1],
    )
    wrong_page = drawing._create_role_user(
        client,
        auth_headers,
        role="OUTBOUND",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    scoped_other = drawing._create_role_user(
        client,
        auth_headers,
        role="OUTBOUND",
        page_keys=["shipyard-outbound"],
        warehouse_ids=[2],
    )

    for reader in (outbound, manager, viewer, receiver):
        assert client.get(
            ORDERS_URL, query_string={"warehouse_id": 1}, headers=reader
        ).status_code == 200
        assert _detail(client, reader, order_id).status_code == 200
        assert _candidates(client, reader, order_id, first_line["line_id"]).status_code == 200
        assert client.get(f"{PHOTOS_URL}/{photo_id}", headers=reader).status_code == 200

    for reader in (viewer, receiver):
        denied_create = _create(client, reader, warehouse_id=1)
        assert denied_create.status_code == 403
        assert denied_create.get_json()["error"] == "role_forbidden"
        denied_upload = _upload(client, reader, order_id)
        assert denied_upload.status_code == 403
        assert denied_upload.get_json()["error"] == "role_forbidden"
        denied_confirm = _confirm(
            client,
            reader,
            order_id,
            first_line["line_id"],
            photos=[photo_id],
        )
        assert denied_confirm.status_code == 403
        assert denied_confirm.get_json()["error"] == "role_forbidden"

    for blocked in (no_page, wrong_page):
        for response in (
            client.get(ORDERS_URL, query_string={"warehouse_id": 1}, headers=blocked),
            _detail(client, blocked, order_id),
            _candidates(client, blocked, order_id, first_line["line_id"]),
            client.get(f"{PHOTOS_URL}/{photo_id}", headers=blocked),
            _create(client, blocked, warehouse_id=1),
            _upload(client, blocked, order_id),
            _confirm(
                client,
                blocked,
                order_id,
                first_line["line_id"],
                photos=[photo_id],
            ),
        ):
            assert response.status_code == 403, response.get_json()
            assert response.get_json()["error"] == "Permission denied"
            assert response.get_json()["page_key"] == "shipyard-outbound"

    created_by_outbound = _create_ok(
        client,
        outbound,
        lines=[
            _line(
                ship_no="H-OUT",
                pallet_no="P-2",
                material_spec="规格甲",
                requested_quantity="1",
            )
        ],
    )
    assert created_by_outbound["created_by"] != "admin"
    uploaded_by_manager = _upload_ok(
        client, manager, created_by_outbound["order_id"], name="manager.png"
    )
    assert uploaded_by_manager["uploaded_by"] != "admin"
    confirmed_by_outbound = _confirm_ok(
        client,
        outbound,
        created_by_outbound["order_id"],
        created_by_outbound["lines"][0]["line_id"],
        photos=[uploaded_by_manager["photo_id"]],
        mode="PALLET",
    )
    assert confirmed_by_outbound["confirmation"]["created_by"] != "admin"
    assert confirmed_by_outbound["status"] == "COMPLETED"

    denied_body = {"error": "Access denied for this warehouse"}
    for response in (
        client.get(ORDERS_URL, query_string={"warehouse_id": 1}, headers=scoped_other),
        _detail(client, scoped_other, order_id),
        _detail(client, scoped_other, str(uuid.uuid4())),
        _candidates(client, scoped_other, order_id, first_line["line_id"]),
        _confirm(client, scoped_other, order_id, first_line["line_id"], photos=[photo_id]),
        _upload(client, scoped_other, order_id),
        client.get(f"{PHOTOS_URL}/{photo_id}", headers=scoped_other),
        client.get(f"{PHOTOS_URL}/{uuid.uuid4()}", headers=scoped_other),
        _create(client, scoped_other, warehouse_id=1),
    ):
        assert response.status_code == 403, response.get_json()
        assert response.get_json() == denied_body
    assert client.get(
        ORDERS_URL, query_string={"warehouse_id": 2}, headers=scoped_other
    ).get_json()["total"] == 0
    assert _create(client, scoped_other, warehouse_id=999999).status_code == 403

    missing_order = str(uuid.uuid4())
    missing_line = str(uuid.uuid4())
    for response in (
        _detail(client, auth_headers, missing_order),
        _candidates(client, auth_headers, missing_order, missing_line),
        _confirm(client, auth_headers, missing_order, missing_line, photos=[]),
        _upload(client, auth_headers, missing_order),
    ):
        assert response.status_code == 404, response.get_json()
        assert response.get_json()["error"] == "prewarehouse_outbound_not_found"
    missing_line_candidates = _candidates(
        client, auth_headers, order_id, missing_line
    )
    assert missing_line_candidates.status_code == 404
    assert missing_line_candidates.get_json()["error"] == "prewarehouse_outbound_line_not_found"
    missing_line_confirm = _confirm(
        client, auth_headers, order_id, missing_line, photos=[photo_id]
    )
    assert missing_line_confirm.status_code == 404
    assert missing_line_confirm.get_json()["error"] == "prewarehouse_outbound_line_not_found"
    missing_photo = client.get(f"{PHOTOS_URL}/{uuid.uuid4()}", headers=auth_headers)
    assert missing_photo.status_code == 404
    assert missing_photo.get_json()["error"] == "prewarehouse_outbound_label_photo_not_found"
    missing_warehouse = _create(client, auth_headers, warehouse_id=2147483647)
    assert missing_warehouse.status_code == 404
    assert missing_warehouse.get_json()["error"] == "prewarehouse_outbound_not_found"

    for query in (
        {},
        {"warehouse_id": "abc"},
        {"warehouse_id": 0},
        {"warehouse_id": 1, "limit": 0},
        {"warehouse_id": 1, "limit": 201},
        {"warehouse_id": 1, "limit": "abc"},
        {"warehouse_id": 1, "offset": -1},
        {"warehouse_id": 1, "offset": "abc"},
        {"warehouse_id": 1, "status": "DRAFT"},
    ):
        response = client.get(ORDERS_URL, query_string=query, headers=auth_headers)
        assert response.status_code == 400, (query, response.get_json())
        assert response.get_json()["error"] == "prewarehouse_outbound_request_invalid"
    anonymous = app.test_client()
    assert anonymous.get(
        ORDERS_URL, query_string={"warehouse_id": 1}
    ).status_code == 401
    assert anonymous.post(ORDERS_URL, json={"warehouse_id": 1, "lines": []}).status_code == 401


def test_three_in_stock_reads_actual_out_remaining_status_reconcile(client, auth_headers):
    _seed_standard_stock(client, auth_headers)
    receipt_rows_before = drawing._sql_all(
        """
        SELECT receipt_id, actual_quantity, actual_storage_location, material_spec
          FROM shipyard_prewarehouse_drawing_count_receipts
         ORDER BY receipt_id
        """
    )
    receipt_sum_before = drawing._sql_one(
        "SELECT COALESCE(SUM(actual_quantity), 0) FROM shipyard_prewarehouse_drawing_count_receipts"
    )[0]
    source_count_before = drawing._count(
        "shipyard_prewarehouse_drawing_count_receipt_sources"
    )
    legacy_tables = (
        "shipyard_outbound_orders",
        "shipyard_outbound_order_lines",
        "shipyard_prewarehouse_receipts",
    )
    legacy_before = {table: drawing._count(table) for table in legacy_tables}

    baseline = _objects(client, auth_headers)
    assert baseline["total"] == 4
    for obj in baseline["objects"]:
        assert obj["outbound_quantity_total"] == "0"
        assert obj["remaining_quantity_total"] == obj["actual_quantity_total"]
        assert obj["stock_status"] == "IN_STOCK"
        for spec in obj["specifications"]:
            assert spec["outbound_quantity"] == "0"
            assert spec["remaining_quantity"] == spec["actual_quantity"]
            assert spec["stock_status"] == "IN_STOCK"
    baseline_locations_response = client.get(
        IN_STOCK_LOCATIONS_URL,
        query_string={"warehouse_id": 1},
        headers=auth_headers,
    )
    assert baseline_locations_response.status_code == 200
    baseline_locations = baseline_locations_response.get_json()
    location_keys = {
        "actual_storage_location",
        "object_count",
        "item_count",
        "actual_quantity_total",
    }
    assert baseline_locations["locations"]
    for location in baseline_locations["locations"]:
        assert set(location) == location_keys

    p1 = _object_by_type(baseline, "PALLET", pallet_no="P-1")
    spec_order = _create_ok(
        client,
        auth_headers,
        lines=[_line(pallet_no=None, material_spec="规格甲", requested_quantity="8")],
    )
    soid, sline = spec_order["order_id"], spec_order["lines"][0]
    photo1 = _upload_ok(client, auth_headers, soid)
    partial = _confirm_ok(
        client,
        auth_headers,
        soid,
        sline["line_id"],
        photos=[photo1["photo_id"]],
        mode="SPEC",
        allocations=[
            {"object_id": p1["object_id"], "material_spec": "规格甲", "quantity": "3"}
        ],
    )
    assert partial["lines"][0]["status"] == "PARTIAL"
    mid_objects = _objects(client, auth_headers)
    mid_p1 = _object_by_type(mid_objects, "PALLET", pallet_no="P-1")
    assert _spec(mid_p1, "规格甲")["actual_quantity"] == "8.0000"
    assert _spec(mid_p1, "规格甲")["outbound_quantity"] == "3.0000"
    assert _spec(mid_p1, "规格甲")["remaining_quantity"] == "5.0000"
    assert _spec(mid_p1, "规格甲")["stock_status"] == "PARTIAL_OUT"
    assert _spec(mid_p1, "规格乙")["outbound_quantity"] == "0"
    assert mid_p1["remaining_quantity_total"] == "8.0000"
    assert mid_p1["stock_status"] == "PARTIAL_OUT"
    mid_locations_response = client.get(
        IN_STOCK_LOCATIONS_URL,
        query_string={"warehouse_id": 1},
        headers=auth_headers,
    )
    assert mid_locations_response.status_code == 200
    # Outbound allocations are object×spec only. They cannot change or
    # fabricate a location's received summary, and never add location balances.
    assert mid_locations_response.get_json() == baseline_locations

    photo2 = _upload_ok(client, auth_headers, soid, name="finish-spec.png")
    complete_spec = _confirm_ok(
        client,
        auth_headers,
        soid,
        sline["line_id"],
        photos=[photo2["photo_id"]],
        mode="SPEC",
        allocations=[
            {"object_id": p1["object_id"], "material_spec": "规格甲", "quantity": "5"}
        ],
    )
    assert complete_spec["lines"][0]["status"] == "COMPLETED"
    p1_after_spec = _object_by_type(
        _objects(client, auth_headers), "PALLET", pallet_no="P-1"
    )
    assert _spec(p1_after_spec, "规格甲")["outbound_quantity"] == "8.0000"
    assert _spec(p1_after_spec, "规格甲")["remaining_quantity"] == "0.0000"
    assert _spec(p1_after_spec, "规格甲")["stock_status"] == "OUTBOUND"
    assert p1_after_spec["remaining_quantity_total"] == "3.0000"
    assert p1_after_spec["stock_status"] == "PARTIAL_OUT"

    pallet_order = _create_ok(
        client,
        auth_headers,
        lines=[_line(pallet_no="P-1", requested_quantity="3")],
    )
    photo3 = _upload_ok(client, auth_headers, pallet_order["order_id"], name="finish-pallet.png")
    whole = _confirm_ok(
        client,
        auth_headers,
        pallet_order["order_id"],
        pallet_order["lines"][0]["line_id"],
        photos=[photo3["photo_id"]],
        mode="PALLET",
    )
    assert len(whole["confirmation"]["allocations"]) == 1
    assert whole["confirmation"]["allocations"][0]["material_spec"] == "规格乙"
    assert whole["confirmation"]["allocations"][0]["quantity"] == "3.0000"

    final = _objects(client, auth_headers)
    total_actual = Decimal("0")
    total_outbound = Decimal("0")
    total_remaining = Decimal("0")
    for obj in final["objects"]:
        obj_actual = Decimal(obj["actual_quantity_total"])
        obj_outbound = Decimal(obj["outbound_quantity_total"])
        obj_remaining = Decimal(obj["remaining_quantity_total"])
        assert obj_remaining >= 0
        assert obj_actual == obj_outbound + obj_remaining
        total_actual += obj_actual
        total_outbound += obj_outbound
        total_remaining += obj_remaining
        spec_actual = sum(
            (Decimal(spec["actual_quantity"]) for spec in obj["specifications"]),
            Decimal("0"),
        )
        spec_outbound = sum(
            (Decimal(spec["outbound_quantity"]) for spec in obj["specifications"]),
            Decimal("0"),
        )
        spec_remaining = sum(
            (Decimal(spec["remaining_quantity"]) for spec in obj["specifications"]),
            Decimal("0"),
        )
        assert spec_actual == obj_actual
        assert spec_outbound == obj_outbound
        assert spec_remaining == obj_remaining
        for spec in obj["specifications"]:
            assert Decimal(spec["remaining_quantity"]) >= 0
            assert Decimal(spec["actual_quantity"]) == (
                Decimal(spec["outbound_quantity"]) + Decimal(spec["remaining_quantity"])
            )
        expected_status = (
            "OUTBOUND"
            if obj_remaining == 0
            else ("PARTIAL_OUT" if obj_outbound > 0 else "IN_STOCK")
        )
        assert obj["stock_status"] == expected_status
        detail = client.get(
            f"{IN_STOCK_URL}/{obj['object_id']}", headers=auth_headers
        )
        assert detail.status_code == 200
        detail_body = detail.get_json()
        assert detail_body["object"] == obj
        assert detail_body["specifications"] == obj["specifications"]
    final_by_type = {
        (obj["object_type"], obj["pallet_no"], obj["drawing_no"], obj["item_name"]): obj
        for obj in final["objects"]
    }
    assert final_by_type[("PALLET", "P-1", None, None)]["stock_status"] == "OUTBOUND"
    assert final_by_type[("PALLET", "P-1", None, None)]["outbound_quantity_total"] == "11.0000"
    assert final_by_type[("PALLET", "P-2", None, None)]["stock_status"] == "IN_STOCK"
    assert final_by_type[("DRAWING", None, "D-DRAW", None)]["stock_status"] == "IN_STOCK"
    assert final_by_type[("MANUAL", None, None, "人工物")]["stock_status"] == "IN_STOCK"

    locations_response = client.get(
        IN_STOCK_LOCATIONS_URL,
        query_string={"warehouse_id": 1},
        headers=auth_headers,
    )
    assert locations_response.status_code == 200
    location_payload = locations_response.get_json()
    assert location_payload == baseline_locations
    locations = location_payload["locations"]
    assert (total_actual, total_outbound, total_remaining) == (
        Decimal("24.0000"),
        Decimal("11.0000"),
        Decimal("13.0000"),
    )
    for entry in locations:
        assert set(entry) == location_keys
        assert Decimal(entry["actual_quantity_total"]) >= 0

    assert drawing._sql_one(
        "SELECT COALESCE(SUM(actual_quantity), 0) FROM shipyard_prewarehouse_drawing_count_receipts"
    )[0] == receipt_sum_before
    assert drawing._sql_all(
        """
        SELECT receipt_id, actual_quantity, actual_storage_location, material_spec
          FROM shipyard_prewarehouse_drawing_count_receipts
         ORDER BY receipt_id
        """
    ) == receipt_rows_before
    assert drawing._count(
        "shipyard_prewarehouse_drawing_count_receipt_sources"
    ) == source_count_before
    assert {table: drawing._count(table) for table in legacy_tables} == legacy_before


def test_order_list_status_filter_and_stable_pagination(client, auth_headers):
    _seed_standard_stock(client, auth_headers)
    pending = _create_ok(
        client, auth_headers, lines=[_line(pallet_no="P-1", requested_quantity="1")]
    )
    partial = _create_ok(
        client, auth_headers, lines=[_line(pallet_no="P-1", requested_quantity="20")]
    )
    partial_photo = _upload_ok(client, auth_headers, partial["order_id"])
    partial_result = _confirm_ok(
        client,
        auth_headers,
        partial["order_id"],
        partial["lines"][0]["line_id"],
        photos=[partial_photo["photo_id"]],
        mode="PALLET",
    )
    assert partial_result["status"] == "PARTIAL"
    completed = _create_ok(
        client, auth_headers, lines=[_line(pallet_no="P-2", requested_quantity="1")]
    )
    completed_photo = _upload_ok(client, auth_headers, completed["order_id"])
    completed_result = _confirm_ok(
        client,
        auth_headers,
        completed["order_id"],
        completed["lines"][0]["line_id"],
        photos=[completed_photo["photo_id"]],
        mode="PALLET",
    )
    assert completed_result["status"] == "COMPLETED"

    all_response = client.get(
        ORDERS_URL, query_string={"warehouse_id": 1}, headers=auth_headers
    )
    assert all_response.status_code == 200
    all_orders = all_response.get_json()
    assert all_orders["total"] == 3
    assert [item["order_id"] for item in all_orders["orders"]] == [
        completed["order_id"],
        partial["order_id"],
        pending["order_id"],
    ]
    assert [item["status"] for item in all_orders["orders"]] == [
        "COMPLETED",
        "PARTIAL",
        "PENDING",
    ]
    for status, expected_id in (
        ("PENDING", pending["order_id"]),
        ("PARTIAL", partial["order_id"]),
        ("COMPLETED", completed["order_id"]),
    ):
        filtered = client.get(
            ORDERS_URL,
            query_string={"warehouse_id": 1, "status": status},
            headers=auth_headers,
        ).get_json()
        assert filtered["total"] == 1
        assert [item["order_id"] for item in filtered["orders"]] == [expected_id]

    seen = []
    for offset in range(3):
        page_response = client.get(
            ORDERS_URL,
            query_string={"warehouse_id": 1, "limit": 1, "offset": offset},
            headers=auth_headers,
        )
        assert page_response.status_code == 200
        page = page_response.get_json()
        assert page["limit"] == 1 and page["offset"] == offset and page["total"] == 3
        assert len(page["orders"]) == 1
        assert client.get(
            ORDERS_URL,
            query_string={"warehouse_id": 1, "limit": 1, "offset": offset},
            headers=auth_headers,
        ).get_json() == page
        seen.append(page["orders"][0]["order_id"])
    assert seen == [completed["order_id"], partial["order_id"], pending["order_id"]]
    beyond = client.get(
        ORDERS_URL,
        query_string={"warehouse_id": 1, "limit": 1, "offset": 3},
        headers=auth_headers,
    ).get_json()
    assert beyond["total"] == 3 and beyond["orders"] == []


def test_two_concurrent_confirmations_cannot_overspend_one_bucket():
    token = uuid.uuid4().hex[:8]
    ship = f"H-CONC-{token}"
    pallet = f"P-CONC-{token}"
    spec = f"并发规格-{token}"
    note = f"DN-B169-CONC-{token}"
    object_id = None
    order_ids: list[str] = []
    line_ids: list[str] = []
    photo_ids: list[str] = []
    session_id = None
    event_id = None
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    cursor = connection.cursor()
    try:
        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_drawing_count_sessions
                (warehouse_id, delivery_note_no, status, opened_by)
            VALUES (1, %s, 'OPEN', 'admin')
            RETURNING session_id
            """,
            (note,),
        )
        session_id = cursor.fetchone()[0]
        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_drawing_count_events
                (warehouse_id, session_id, entry_mode, reported_quantity,
                 ship_no, pallet_no, recorded_by)
            VALUES (1, %s, 'PALLET', 10, %s, %s, 'admin')
            RETURNING event_id
            """,
            (session_id, ship, pallet),
        )
        event_id = cursor.fetchone()[0]
        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_drawing_count_receipts
                (event_id, session_id, target_kind, ship_no, pallet_no,
                 material_spec, actual_quantity, actual_storage_location)
            VALUES (%s, %s, 'PALLET', %s, %s, %s, 10, 'LOC-CONC')
            RETURNING receipt_id
            """,
            (event_id, session_id, ship, pallet, spec),
        )
        receipt_id = cursor.fetchone()[0]
        for index in range(2):
            cursor.execute(
                """
                INSERT INTO shipyard_prewarehouse_outbound_orders
                    (warehouse_id, status, created_by)
                VALUES (1, 'PENDING', 'admin')
                RETURNING order_id
                """,
            )
            order_id = str(cursor.fetchone()[0])
            order_ids.append(order_id)
            cursor.execute(
                """
                INSERT INTO shipyard_prewarehouse_outbound_order_lines
                    (order_id, warehouse_id, line_no, ship_no, pallet_no,
                     material_spec, requested_quantity, fulfilled_quantity,
                     status)
                VALUES (%s, 1, 1, %s, NULL, %s, 6, 0, 'PENDING')
                RETURNING line_id
                """,
                (order_id, ship, spec),
            )
            line_id = str(cursor.fetchone()[0])
            # Keep line ids on the order ids list companion structure.
            if index == 0:
                line_ids = [line_id]
            else:
                line_ids.append(line_id)
            cursor.execute(
                """
                INSERT INTO shipyard_prewarehouse_outbound_label_photos
                    (warehouse_id, order_id, file_name, content_type,
                     file_size, file_sha256, file_bytes, uploaded_by)
                VALUES (1, %s, %s, 'image/png', %s, %s, %s, 'admin')
                RETURNING photo_id
                """,
                (
                    order_id,
                    f"conc-{index}.png",
                    len(PNG_BYTES),
                    hashlib.sha256(PNG_BYTES).hexdigest(),
                    psycopg2.Binary(PNG_BYTES),
                ),
            )
            photo_id = str(cursor.fetchone()[0])
            if index == 0:
                photo_ids = [photo_id]
            else:
                photo_ids.append(photo_id)
        from services.shipyard.prewarehouse_in_stock_service import _object_id

        object_id = _object_id(
            warehouse_id=1,
            target_kind="PALLET",
            ship_no=ship,
            pallet_no=pallet,
            drawing_no=None,
            item_name=None,
            delivery_note_no=None,
        )
    finally:
        cursor.close()
        connection.close()

    barrier = threading.Barrier(2)
    results = []
    conflicts = []
    unexpected = []
    results_lock = threading.Lock()

    def worker(index):
        session = sessionmaker(bind=database.engine, expire_on_commit=False)()
        try:
            barrier.wait(timeout=10)
            try:
                detail, created = confirm_prewarehouse_outbound_line(
                    session,
                    order_id=order_ids[index],
                    line_id=line_ids[index],
                    payload={
                        "client_request_id": f"B169-concurrent-{token}-{index}",
                        "label_photo_ids": [photo_ids[index]],
                        "mode": "SPEC",
                        "allocations": [
                            {
                                "object_id": object_id,
                                "material_spec": spec,
                                "quantity": "6",
                            }
                        ],
                    },
                    created_by="admin",
                )
                with results_lock:
                    results.append((detail, created))
            except PreWarehouseOutboundConflictError as exc:
                with results_lock:
                    conflicts.append(exc)
            except Exception as exc:  # pragma: no cover - reported below
                with results_lock:
                    unexpected.append(exc)
        finally:
            session.close()

    threads = [threading.Thread(target=worker, args=(index,)) for index in range(2)]
    try:
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=25)
        assert all(not thread.is_alive() for thread in threads)
        assert unexpected == []
        assert len(results) == 1 and len(conflicts) == 1
        assert results[0][1] is True
        assert conflicts[0].details.get("reason") == "INSUFFICIENT_STOCK"
        assert results[0][0]["lines"][0]["fulfilled_quantity"] == "6.0000"
        assert results[0][0]["lines"][0]["status"] == "COMPLETED"
        assert results[0][0]["confirmation"]["allocations"][0]["quantity"] == "6.0000"
        check = psycopg2.connect(os.environ["DATABASE_URL"])
        try:
            with check.cursor() as check_cursor:
                check_cursor.execute(
                    """
                    SELECT COUNT(*), COALESCE(SUM(quantity), 0)
                      FROM shipyard_prewarehouse_outbound_allocations
                     WHERE order_id = ANY(%s::uuid[])
                    """,
                    (order_ids,),
                )
                count_row = check_cursor.fetchone()
                assert count_row[0] == 1
                assert row_decimal(count_row[1]) == Decimal("6")
                check_cursor.execute(
                    """
                    SELECT COUNT(*)
                      FROM shipyard_prewarehouse_outbound_confirmations
                     WHERE order_id = ANY(%s::uuid[])
                    """,
                    (order_ids,),
                )
                assert check_cursor.fetchone()[0] == 1
        finally:
            check.close()
    finally:
        cleanup = psycopg2.connect(os.environ["DATABASE_URL"])
        cleanup.autocommit = True
        try:
            with cleanup.cursor() as cleanup_cursor:
                if order_ids:
                    cleanup_cursor.execute(
                        "DELETE FROM shipyard_prewarehouse_outbound_allocations WHERE order_id = ANY(%s::uuid[])",
                        (order_ids,),
                    )
                    cleanup_cursor.execute(
                        "DELETE FROM shipyard_prewarehouse_outbound_label_photos WHERE order_id = ANY(%s::uuid[])",
                        (order_ids,),
                    )
                    cleanup_cursor.execute(
                        "DELETE FROM shipyard_prewarehouse_outbound_confirmations WHERE order_id = ANY(%s::uuid[])",
                        (order_ids,),
                    )
                    cleanup_cursor.execute(
                        "DELETE FROM shipyard_prewarehouse_outbound_order_lines WHERE order_id = ANY(%s::uuid[])",
                        (order_ids,),
                    )
                    cleanup_cursor.execute(
                        "DELETE FROM shipyard_prewarehouse_outbound_orders WHERE order_id = ANY(%s::uuid[])",
                        (order_ids,),
                    )
                if event_id is not None:
                    cleanup_cursor.execute(
                        "DELETE FROM shipyard_prewarehouse_drawing_count_receipts WHERE event_id = %s",
                        (event_id,),
                    )
                    cleanup_cursor.execute(
                        "DELETE FROM shipyard_prewarehouse_drawing_count_events WHERE event_id = %s",
                        (event_id,),
                    )
                if session_id is not None:
                    cleanup_cursor.execute(
                        "DELETE FROM shipyard_prewarehouse_drawing_count_sessions WHERE session_id = %s",
                        (session_id,),
                    )
        finally:
            cleanup.close()


def row_decimal(value):
    return Decimal(str(value))


def test_whole_pallet_aggregates_above_numeric_18_4_do_not_overflow(client, auth_headers):
    big = "60000000000000"
    requested_max = "99999999999999.9999"
    rows = [
        _std_row(
            "DN-B169-BIG-A1",
            ship="H-BIG-A",
            pallet="P-BIG-A",
            spec="大规格",
            drawing_no="D-BIG-A1",
            item="大物资甲",
            qty=big,
        ),
        _std_row(
            "DN-B169-BIG-A2",
            ship="H-BIG-A",
            pallet="P-BIG-A",
            spec="大规格",
            drawing_no="D-BIG-A1",
            item="大物资甲",
            qty=big,
        ),
        _std_row(
            "DN-B169-BIG-B",
            ship="H-BIG-B",
            pallet="P-BIG-B",
            spec="大规格一",
            drawing_no="D-BIG-B1",
            item="大物资乙",
            qty=big,
        ),
        _std_row(
            "DN-B169-BIG-B",
            ship="H-BIG-B",
            pallet="P-BIG-B",
            spec="大规格二",
            drawing_no="D-BIG-B2",
            item="大物资丙",
            qty=big,
        ),
    ]
    drawing._import_rows(
        client, auth_headers, rows, filename="B169-numeric-overflow-stock.xlsx"
    )
    _register_note(
        client,
        auth_headers,
        "DN-B169-BIG-A1",
        None,
        [
            drawing._pallet_payload(
                "P-BIG-A", big, ship="H-BIG-A", material_spec="大规格", location="LOC-BIG-A1"
            )
        ],
    )
    _register_note(
        client,
        auth_headers,
        "DN-B169-BIG-A2",
        None,
        [
            drawing._pallet_payload(
                "P-BIG-A", big, ship="H-BIG-A", material_spec="大规格", location="LOC-BIG-A2"
            )
        ],
    )
    _register_note(
        client,
        auth_headers,
        "DN-B169-BIG-B",
        None,
        [
            drawing._pallet_payload(
                "P-BIG-B", big, ship="H-BIG-B", material_spec="大规格一", location="LOC-BIG-B1"
            ),
            drawing._pallet_payload(
                "P-BIG-B", big, ship="H-BIG-B", material_spec="大规格二", location="LOC-BIG-B2"
            ),
        ],
    )
    type_mods = {
        (row[0], row[1]): row[2]
        for row in drawing._sql_all(
            """
            SELECT c.relname, a.attname, a.atttypmod
              FROM pg_attribute a
              JOIN pg_class c ON c.oid = a.attrelid
             WHERE c.relname IN (
                    'shipyard_prewarehouse_outbound_allocations',
                    'shipyard_prewarehouse_outbound_order_lines'
                   )
               AND a.attname IN ('quantity', 'fulfilled_quantity')
               AND a.attnum > 0 AND NOT a.attisdropped
            """
        )
    }
    assert type_mods[
        ("shipyard_prewarehouse_outbound_allocations", "quantity")
    ] == -1
    assert type_mods[
        ("shipyard_prewarehouse_outbound_order_lines", "fulfilled_quantity")
    ] == -1

    same_spec = _create_ok(
        client,
        auth_headers,
        lines=[
            _line(
                ship_no="H-BIG-A",
                pallet_no="P-BIG-A",
                material_spec="大规格",
                requested_quantity=requested_max,
            )
        ],
    )
    same_spec_photo = _upload_ok(client, auth_headers, same_spec["order_id"])
    same_spec_confirmed = _confirm_ok(
        client,
        auth_headers,
        same_spec["order_id"],
        same_spec["lines"][0]["line_id"],
        photos=[same_spec_photo["photo_id"]],
        mode="PALLET",
    )
    assert same_spec_confirmed["status"] == "COMPLETED"
    assert same_spec_confirmed["lines"][0]["status"] == "COMPLETED"
    assert same_spec_confirmed["lines"][0]["fulfilled_quantity"] == "120000000000000.0000"
    assert same_spec_confirmed["confirmation"]["allocations"][0]["quantity"] == "120000000000000.0000"

    multi_spec = _create_ok(
        client,
        auth_headers,
        lines=[
            _line(
                ship_no="H-BIG-B",
                pallet_no="P-BIG-B",
                material_spec="大规格一",
                requested_quantity=requested_max,
            )
        ],
    )
    multi_spec_photo = _upload_ok(client, auth_headers, multi_spec["order_id"])
    multi_spec_confirmed = _confirm_ok(
        client,
        auth_headers,
        multi_spec["order_id"],
        multi_spec["lines"][0]["line_id"],
        photos=[multi_spec_photo["photo_id"]],
        mode="PALLET",
    )
    allocations = multi_spec_confirmed["confirmation"]["allocations"]
    assert len(allocations) == 2
    assert {item["quantity"] for item in allocations} == {"60000000000000.0000"}
    assert multi_spec_confirmed["lines"][0]["fulfilled_quantity"] == "120000000000000.0000"
    assert multi_spec_confirmed["status"] == "COMPLETED"

    final = _objects(client, auth_headers)
    big_a = _object_by_type(final, "PALLET", pallet_no="P-BIG-A")
    big_b = _object_by_type(final, "PALLET", pallet_no="P-BIG-B")
    for obj in (big_a, big_b):
        assert obj["actual_quantity_total"] == "120000000000000.0000"
        assert obj["outbound_quantity_total"] == "120000000000000.0000"
        assert obj["remaining_quantity_total"] == "0.0000"
        assert obj["stock_status"] == "OUTBOUND"
        assert all(spec["stock_status"] == "OUTBOUND" for spec in obj["specifications"])
        assert all(Decimal(spec["remaining_quantity"]) >= 0 for spec in obj["specifications"])
    assert _spec(big_a, "大规格")["outbound_quantity"] == "120000000000000.0000"
    assert {
        spec["outbound_quantity"] for spec in big_b["specifications"]
    } == {"60000000000000.0000"}


def test_in_stock_out_above_actual_is_explicit_error_on_all_three_reads(
    client, auth_headers
):
    _seed_standard_stock(client, auth_headers)
    p1 = _object_by_type(_objects(client, auth_headers), "PALLET", pallet_no="P-1")
    order = _create_ok(
        client,
        auth_headers,
        lines=[_line(pallet_no=None, material_spec="规格甲", requested_quantity="3")],
    )
    photo = _upload_ok(client, auth_headers, order["order_id"])
    _confirm_ok(
        client,
        auth_headers,
        order["order_id"],
        order["lines"][0]["line_id"],
        photos=[photo["photo_id"]],
        mode="SPEC",
        allocations=[
            {"object_id": p1["object_id"], "material_spec": "规格甲", "quantity": "3"}
        ],
    )
    drawing._sql_exec(
        """
        UPDATE shipyard_prewarehouse_outbound_allocations
           SET quantity = 9
         WHERE order_id = %s::uuid
        """,
        (order["order_id"],),
    )
    responses = {
        "list": client.get(
            IN_STOCK_URL,
            query_string={"warehouse_id": 1, "q": "P-1"},
            headers=auth_headers,
        ),
        "detail": client.get(
            f"{IN_STOCK_URL}/{p1['object_id']}", headers=auth_headers
        ),
        "locations": client.get(
            IN_STOCK_LOCATIONS_URL,
            query_string={"warehouse_id": 1},
            headers=auth_headers,
        ),
    }
    for entry, response in responses.items():
        assert response.status_code == 500, (entry, response.get_json())
        body = response.get_json()
        assert body["error"] == "prewarehouse_in_stock_inconsistent"
        assert body["message"].startswith("前置仓在库数据不一致")
        assert "规格甲" in body["message"]
        assert "实收 8" in body["message"]
        assert "已出 9" in body["message"]


def test_in_stock_allocation_without_receipt_spec_is_not_ignored(
    client, auth_headers
):
    _seed_standard_stock(client, auth_headers)
    p1 = _object_by_type(_objects(client, auth_headers), "PALLET", pallet_no="P-1")
    order = _create_ok(
        client,
        auth_headers,
        lines=[_line(pallet_no=None, material_spec="规格甲", requested_quantity="1")],
    )
    photo = _upload_ok(client, auth_headers, order["order_id"])
    _confirm_ok(
        client,
        auth_headers,
        order["order_id"],
        order["lines"][0]["line_id"],
        photos=[photo["photo_id"]],
        mode="SPEC",
        allocations=[
            {"object_id": p1["object_id"], "material_spec": "规格甲", "quantity": "1"}
        ],
    )
    drawing._sql_exec(
        """
        UPDATE shipyard_prewarehouse_outbound_allocations
           SET material_spec = '并不存在的规格'
         WHERE order_id = %s::uuid
        """,
        (order["order_id"],),
    )
    for response in (
        client.get(
            IN_STOCK_URL,
            query_string={"warehouse_id": 1, "q": "P-1"},
            headers=auth_headers,
        ),
        client.get(f"{IN_STOCK_URL}/{p1['object_id']}", headers=auth_headers),
        client.get(
            IN_STOCK_LOCATIONS_URL,
            query_string={"warehouse_id": 1},
            headers=auth_headers,
        ),
    ):
        assert response.status_code == 500, response.get_json()
        body = response.get_json()
        assert body["error"] == "prewarehouse_in_stock_inconsistent"
        assert "并不存在的规格" in body["message"]


def test_receipt_and_allocation_are_read_from_one_snapshot():
    token = uuid.uuid4().hex[:8]
    ship = f"H-SNAP-{token}"
    pallet = f"P-SNAP-{token}"
    spec = f"快照规格-{token}"
    note = f"DN-B170-SNAP-{token}"
    ids: dict[str, str | None] = {
        "session_id": None,
        "event_id": None,
        "receipt_id": None,
        "order_id": None,
        "line_id": None,
        "record_id": None,
        "allocation_id": None,
    }
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    cursor = connection.cursor()
    try:
        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_drawing_count_sessions
                (warehouse_id, delivery_note_no, status, opened_by)
            VALUES (1, %s, 'OPEN', 'admin')
            RETURNING session_id
            """,
            (note,),
        )
        ids["session_id"] = str(cursor.fetchone()[0])
        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_drawing_count_events
                (warehouse_id, session_id, entry_mode, reported_quantity,
                 ship_no, pallet_no, recorded_by)
            VALUES (1, %s::uuid, 'PALLET', 20, %s, %s, 'admin')
            RETURNING event_id
            """,
            (ids["session_id"], ship, pallet),
        )
        ids["event_id"] = str(cursor.fetchone()[0])
        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_drawing_count_receipts
                (event_id, session_id, target_kind, ship_no, pallet_no,
                 material_spec, actual_quantity, actual_storage_location)
            VALUES (%s::uuid, %s::uuid, 'PALLET', %s, %s, %s, 10, 'LOC-SNAPSHOT')
            RETURNING receipt_id
            """,
            (
                ids["event_id"],
                ids["session_id"],
                ship,
                pallet,
                spec,
            ),
        )
        ids["receipt_id"] = str(cursor.fetchone()[0])
        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_outbound_orders
                (warehouse_id, status, created_by)
            VALUES (1, 'PARTIAL', 'admin')
            RETURNING order_id
            """
        )
        ids["order_id"] = str(cursor.fetchone()[0])
        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_outbound_order_lines
                (order_id, warehouse_id, line_no, ship_no, pallet_no,
                 material_spec, requested_quantity, fulfilled_quantity, status)
            VALUES (%s::uuid, 1, 1, %s, NULL, %s, 20, 6, 'PARTIAL')
            RETURNING line_id
            """,
            (ids["order_id"], ship, spec),
        )
        ids["line_id"] = str(cursor.fetchone()[0])
        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_outbound_confirmations
                (order_id, line_id, warehouse_id, client_request_id,
                 request_fingerprint, mode, created_by)
            VALUES (%s::uuid, %s::uuid, 1, %s, %s, 'SPEC', 'admin')
            RETURNING record_id
            """,
            (
                ids["order_id"],
                ids["line_id"],
                f"B170-snapshot-{token}",
                "b" * 64,
            ),
        )
        ids["record_id"] = str(cursor.fetchone()[0])
        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_outbound_allocations
                (record_id, order_id, line_id, warehouse_id, object_type,
                 ship_no, pallet_no, material_spec, quantity)
            VALUES (%s::uuid, %s::uuid, %s::uuid, 1, 'PALLET',
                    %s, %s, %s, 6)
            RETURNING allocation_id
            """,
            (
                ids["record_id"],
                ids["order_id"],
                ids["line_id"],
                ship,
                pallet,
                spec,
            ),
        )
        ids["allocation_id"] = str(cursor.fetchone()[0])
    finally:
        cursor.close()
        connection.close()

    object_id = _object_id(
        warehouse_id=1,
        target_kind="PALLET",
        ship_no=ship,
        pallet_no=pallet,
        drawing_no=None,
        item_name=None,
        delivery_note_no=None,
    )

    def _read_bucket():
        db = sessionmaker(bind=database.engine, expire_on_commit=False)()
        try:
            objects = _load_objects(db, warehouse_id=1)
        finally:
            db.close()
        obj = next(item for item in objects if item["object_id"] == object_id)
        bucket = next(item for item in obj["specifications"] if item["material_spec"] == spec)
        return tuple(
            Decimal(bucket[key])
            for key in ("actual_quantity", "outbound_quantity", "remaining_quantity")
        )

    def _commit_next_receipt_and_allocation():
        writer = psycopg2.connect(os.environ["DATABASE_URL"])
        try:
            with writer.cursor() as writer_cursor:
                writer_cursor.execute(
                    "UPDATE shipyard_prewarehouse_drawing_count_receipts SET actual_quantity = 15 WHERE receipt_id = %s::uuid",
                    (ids["receipt_id"],),
                )
                writer_cursor.execute(
                    "UPDATE shipyard_prewarehouse_outbound_allocations SET quantity = 11 WHERE allocation_id = %s::uuid",
                    (ids["allocation_id"],),
                )
            writer.commit()
        except Exception:
            writer.rollback()
            raise
        finally:
            writer.close()

    injected_between_reads: list[str] = []

    def _inject_between_legacy_receipt_and_allocation_selects(
        _conn, _cursor, statement, _parameters, _context, _executemany
    ):
        # The old reader did two SELECTs. Pause after the first and commit a
        # new receipt plus its matching allocation from another connection.
        # The fixed reader has one statement that includes both tables, so
        # there is no window to inject a commit into its snapshot.
        if (
            "SELECT r.receipt_id, r.event_id" in statement
            and "shipyard_prewarehouse_outbound_allocations" not in statement
        ):
            injected_between_reads.append(statement)
            _commit_next_receipt_and_allocation()

    try:
        event.listen(
            database.engine,
            "after_cursor_execute",
            _inject_between_legacy_receipt_and_allocation_selects,
        )
        try:
            first = _read_bucket()
        finally:
            event.remove(
                database.engine,
                "after_cursor_execute",
                _inject_between_legacy_receipt_and_allocation_selects,
            )
        assert injected_between_reads == []
        assert first == (Decimal("10"), Decimal("6"), Decimal("4"))
        _commit_next_receipt_and_allocation()
        assert _read_bucket() == (Decimal("15"), Decimal("11"), Decimal("4"))
    finally:
        cleanup = psycopg2.connect(os.environ["DATABASE_URL"])
        cleanup.autocommit = True
        try:
            with cleanup.cursor() as cleanup_cursor:
                cleanup_cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_outbound_allocations WHERE allocation_id = %s::uuid",
                    (ids["allocation_id"],),
                )
                cleanup_cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_outbound_confirmations WHERE record_id = %s::uuid",
                    (ids["record_id"],),
                )
                cleanup_cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_outbound_order_lines WHERE line_id = %s::uuid",
                    (ids["line_id"],),
                )
                cleanup_cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_outbound_orders WHERE order_id = %s::uuid",
                    (ids["order_id"],),
                )
                cleanup_cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_drawing_count_receipts WHERE receipt_id = %s::uuid",
                    (ids["receipt_id"],),
                )
                cleanup_cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_drawing_count_events WHERE event_id = %s::uuid",
                    (ids["event_id"],),
                )
                cleanup_cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_drawing_count_sessions WHERE session_id = %s::uuid",
                    (ids["session_id"],),
                )
        finally:
            cleanup.close()

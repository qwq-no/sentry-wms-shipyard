"""B207: whole-object current-location moves with append-only history."""

from __future__ import annotations

import os
import threading
import time
import uuid
from decimal import Decimal
from pathlib import Path

import psycopg2
import pytest
from sqlalchemy.orm import sessionmaker

import models.database as database
from constants import ACTION_SHIPYARD_PREWAREHOUSE_STOCK_MOVED
from services.shipyard import prewarehouse_stock_move_service as move_service
from services.shipyard.errors import PreWarehouseStockMoveSameLocationError
from services.shipyard.prewarehouse_in_stock_service import _object_id
from tests.shipyard import test_prewarehouse_drawing_counting as drawing
from tests.shipyard import test_prewarehouse_outbound as outbound


ROOT = Path(__file__).resolve().parents[3]
MIGRATION_132 = (
    ROOT
    / "db"
    / "migrations"
    / "132_shipyard_prewarehouse_stock_moves.sql"
)
OBJECTS_URL = "/api/shipyard/prewarehouse/in-stock-objects"
LOCATIONS_URL = "/api/shipyard/prewarehouse/in-stock-locations"
MOVES_TABLE = "shipyard_prewarehouse_stock_moves"
MOVE_ACTION = ACTION_SHIPYARD_PREWAREHOUSE_STOCK_MOVED


def _apply_migration_132():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    try:
        with connection.cursor() as cursor:
            cursor.execute(MIGRATION_132.read_text(encoding="utf-8"))
    finally:
        connection.close()


if MIGRATION_132.is_file():
    _apply_migration_132()


@pytest.fixture(scope="module", autouse=True)
def _move_schema():
    if MIGRATION_132.is_file():
        _apply_migration_132()
    yield


def _move_url(object_id):
    return f"{OBJECTS_URL}/{object_id}/moves"


def _move(client, headers, object_id, body):
    return client.post(
        _move_url(object_id), json=body, headers=headers
    )


def _objects(client, headers, **query):
    query.setdefault("warehouse_id", 1)
    response = client.get(
        OBJECTS_URL, query_string=query, headers=headers
    )
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _locations(client, headers, **query):
    query.setdefault("warehouse_id", 1)
    response = client.get(
        LOCATIONS_URL, query_string=query, headers=headers
    )
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _detail_response(client, headers, object_id):
    return client.get(f"{OBJECTS_URL}/{object_id}", headers=headers)


def _detail(client, headers, object_id):
    response = _detail_response(client, headers, object_id)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _move_count(object_id=None):
    if object_id is None:
        return drawing._sql_one(f"SELECT COUNT(*) FROM {MOVES_TABLE}")[0]
    return drawing._sql_one(
        f"SELECT COUNT(*) FROM {MOVES_TABLE} WHERE object_id = %s",
        (object_id,),
    )[0]


def _audit_count():
    return drawing._sql_one(
        "SELECT COUNT(*) FROM audit_log WHERE action_type = %s",
        (MOVE_ACTION,),
    )[0]


def _seed_movable_stock(
    client,
    headers,
    *,
    token=None,
    second_spec=True,
    first_qty="5",
):
    token = token or uuid.uuid4().hex[:10]
    ship = f"H-B207-{token}"
    pallet = f"P-B207-{token}"
    note = f"DN-B207-{token}"
    rows = [
        drawing._row(
            送货单号=note,
            ship_no=ship,
            托盘号=pallet,
            托盘描述="规格甲",
            图号=f"D-B207-A-{token}",
            物资名称=f"物资甲-{token}",
            到货数量=first_qty,
        )
    ]
    registrations = [
        drawing._pallet_payload(
            pallet,
            first_qty,
            ship=ship,
            material_spec="规格甲",
            location="LOC-A",
        )
    ]
    if second_spec:
        rows.append(
            drawing._row(
                送货单号=note,
                ship_no=ship,
                托盘号=pallet,
                托盘描述="规格乙",
                图号=f"D-B207-B-{token}",
                物资名称=f"物资乙-{token}",
                到货数量=2,
            )
        )
        registrations.append(
            drawing._pallet_payload(
                pallet,
                "2",
                ship=ship,
                material_spec="规格乙",
                location="LOC-B",
            )
        )
    drawing._import_rows(
        client, headers, rows, filename=f"B207-{token}.xlsx"
    )
    session_id = drawing._open_ok(client, headers, note)["session"][
        "session_id"
    ]
    for payload in registrations:
        response = drawing._register(client, headers, session_id, payload)
        assert response.status_code == 201, response.get_json()
    closed = drawing._close(client, headers, session_id)
    assert closed.status_code == 200, closed.get_json()
    object_id = _object_id(
        warehouse_id=1,
        target_kind="PALLET",
        ship_no=ship,
        pallet_no=pallet,
        drawing_no=None,
        item_name=None,
        delivery_note_no=None,
    )
    assert _detail_response(client, headers, object_id).status_code == 200
    return {
        "token": token,
        "ship": ship,
        "pallet": pallet,
        "note": note,
        "object_id": object_id,
    }


def _seed_drawing_stock(client, headers, *, token=None, qty="5"):
    token = token or uuid.uuid4().hex[:10]
    ship = f"H-B207-D-{token}"
    note = f"DN-B207-D-{token}"
    drawing_no = f"D-B207-{token}"
    drawing._import_rows(
        client,
        headers,
        [
            drawing._row(
                送货单号=note,
                ship_no=ship,
                托盘号="/",
                托盘描述="规格甲",
                图号=drawing_no,
                物资名称=f"图物资-{token}",
                到货数量=qty,
            )
        ],
        filename=f"B207-D-{token}.xlsx",
    )
    session_id = drawing._open_ok(client, headers, note)["session"][
        "session_id"
    ]
    registered = drawing._register(
        client,
        headers,
        session_id,
        drawing._drawing_payload(
            drawing_no,
            qty,
            ship=ship,
            material_spec="规格甲",
            location="LOC-DRAW",
        ),
    )
    assert registered.status_code == 201, registered.get_json()
    closed = drawing._close(client, headers, session_id)
    assert closed.status_code == 200, closed.get_json()
    object_id = _object_id(
        warehouse_id=1,
        target_kind="DRAWING",
        ship_no=ship,
        pallet_no=None,
        drawing_no=drawing_no,
        item_name=None,
        delivery_note_no=note,
    )
    assert _detail_response(client, headers, object_id).status_code == 200
    return {
        "token": token,
        "ship": ship,
        "note": note,
        "drawing_no": drawing_no,
        "object_id": object_id,
    }


def _list_object(objects, object_id):
    matches = [
        item for item in objects["objects"] if item["object_id"] == object_id
    ]
    assert len(matches) == 1, objects
    return matches[0]


def test_migration_132_is_repeatable_append_only_and_constrained():
    _apply_migration_132()
    _apply_migration_132()

    columns = {
        row[0]: row[1:]
        for row in drawing._sql_all(
            """
            SELECT column_name, data_type, is_nullable, column_default
              FROM information_schema.columns
             WHERE table_name = %s
             ORDER BY ordinal_position
            """,
            (MOVES_TABLE,),
        )
    }
    assert list(columns) == [
        "move_id",
        "warehouse_id",
        "object_id",
        "from_locations",
        "to_location",
        "note",
        "moved_by",
        "moved_at",
    ]
    assert columns["move_id"][:2] == ("uuid", "NO")
    assert "gen_random_uuid" in columns["move_id"][2]
    assert columns["warehouse_id"][0] == "integer"
    assert columns["from_locations"][0] == "jsonb"
    assert columns["to_location"][0] == "character varying"
    assert columns["moved_at"][0] == "timestamp with time zone"
    assert "clock_timestamp" in columns["moved_at"][2]

    constraints = {
        row[0]
        for row in drawing._sql_all(
            "SELECT conname FROM pg_constraint WHERE conrelid = %s::regclass",
            (MOVES_TABLE,),
        )
    }
    assert {
        "pk_spw_stock_move",
        "fk_spw_stock_move_warehouse",
        "ck_spw_stock_move_object_id",
        "ck_spw_stock_move_warehouse_object",
        "ck_spw_stock_move_from_locations",
        "ck_spw_stock_move_to_location",
        "ck_spw_stock_move_note",
        "ck_spw_stock_move_moved_by",
    } <= constraints
    indexes = {
        row[0]
        for row in drawing._sql_all(
            "SELECT indexname FROM pg_indexes WHERE tablename = %s",
            (MOVES_TABLE,),
        )
    }
    assert {
        "ix_spw_stock_move_object_time",
        "ix_spw_stock_move_warehouse_time",
    } <= indexes
    triggers = {
        row[0]
        for row in drawing._sql_all(
            "SELECT tgname FROM pg_trigger WHERE tgrelid = %s::regclass AND NOT tgisinternal",
            (MOVES_TABLE,),
        )
    }
    assert "trg_shipyard_prewarehouse_stock_moves_append_only" in triggers

    object_id = "pallet:1:" + "a" * 32
    connection = drawing.get_raw_connection()
    cursor = connection.cursor()
    try:
        insert_sql = (
            f"INSERT INTO {MOVES_TABLE} "
            "(warehouse_id, object_id, from_locations, to_location, note, moved_by) "
            "VALUES (%s, %s, %s::jsonb, %s, %s, %s)"
        )
        for index, (warehouse, oid, from_json, target, note, who) in enumerate(
            [
                (1, object_id, '{"LOC-A":1}', "LOC-B", "", "admin"),
                (1, object_id, "[]", " LOC-B", "", "admin"),
                (1, object_id, "[]", "LOC-B", "n" * 501, "admin"),
                (2, object_id, "[]", "LOC-B", "", "admin"),
                (1, "pallet:1:" + "A" * 32, "[]", "LOC-B", "", "admin"),
            ]
        ):
            cursor.execute(f"SAVEPOINT sp132_bad_{index}")
            with pytest.raises(psycopg2.Error):
                cursor.execute(
                    insert_sql,
                    (warehouse, oid, from_json, target, note, who),
                )
            cursor.execute(f"ROLLBACK TO SAVEPOINT sp132_bad_{index}")

        cursor.execute(
            insert_sql + " RETURNING move_id",
            (1, object_id, '["LOC-A","LOC-A"]', "LOC-B", "备注", "admin"),
        )
        move_id = cursor.fetchone()[0]
        cursor.execute("SAVEPOINT sp132_update")
        with pytest.raises(psycopg2.Error):
            cursor.execute(
                f"UPDATE {MOVES_TABLE} SET to_location = 'LOC-X' WHERE move_id = %s",
                (move_id,),
            )
        cursor.execute("ROLLBACK TO SAVEPOINT sp132_update")
        cursor.execute("SAVEPOINT sp132_delete")
        with pytest.raises(psycopg2.Error):
            cursor.execute(
                f"DELETE FROM {MOVES_TABLE} WHERE move_id = %s",
                (move_id,),
            )
        cursor.execute("ROLLBACK TO SAVEPOINT sp132_delete")
    finally:
        cursor.close()


def test_move_updates_current_locations_without_changing_stock_or_receipts(
    client, auth_headers
):
    seeded = _seed_drawing_stock(client, auth_headers)
    object_id = seeded["object_id"]

    # A non-pallet object supports real partial SPEC allocation; moving it
    # proves stock, remaining quantity and allocation summaries are unchanged.
    order = outbound._create_ok(
        client,
        auth_headers,
        lines=[
            outbound._line(
                ship_no=seeded["ship"],
                pallet_no=None,
                material_spec="规格甲",
                requested_quantity="3",
            )
        ],
    )
    order_id = order["order_id"]
    line_id = order["lines"][0]["line_id"]
    photo = outbound._upload_ok(client, auth_headers, order_id)
    outbound._confirm_ok(
        client,
        auth_headers,
        order_id,
        line_id,
        photos=[photo["photo_id"]],
        mode="SPEC",
        allocations=[
            {
                "object_id": object_id,
                "material_spec": "规格甲",
                "quantity": "3",
            }
        ],
    )

    before_list = _objects(client, auth_headers)
    before_item = _list_object(before_list, object_id)
    before = _detail(client, auth_headers, object_id)
    before_obj = before["object"]
    before_order = outbound._detail_ok(client, auth_headers, order_id)
    before_summary = _locations(client, auth_headers)
    before_move_count = _move_count()
    before_audit_count = _audit_count()
    assert before_item["actual_storage_locations"] == ["LOC-DRAW"]
    assert before_item["actual_storage_location"] == "LOC-DRAW"
    assert before_obj["actual_storage_locations"] == ["LOC-DRAW"]
    assert before_obj["actual_storage_location"] == "LOC-DRAW"
    assert before_obj["storage_moves"] == []
    assert before_item["storage_moves"] == []

    # GET/list/location reads are read-only.
    assert _move_count() == before_move_count
    assert _audit_count() == before_audit_count

    response = _move(
        client,
        auth_headers,
        object_id,
        {
            "to_location": "  LOC-NEW  ",
            "note": "  整托移到新库位  ",
        },
    )
    assert response.status_code == 201, response.get_json()
    result = response.get_json()
    move = result["move"]
    detail = result["object"]
    assert move["object_id"] == object_id
    assert move["warehouse_id"] == 1
    assert move["from_locations"] == ["LOC-DRAW"]
    assert move["to_location"] == "LOC-NEW"
    assert move["note"] == "整托移到新库位"
    assert move["moved_by"] == "admin"
    assert move["moved_at"]
    assert detail["object"]["actual_storage_locations"] == ["LOC-NEW"]
    assert detail["object"]["actual_storage_location"] == "LOC-NEW"
    assert detail["object"]["storage_moves"] == [move]
    assert detail["specifications"] == before["specifications"]
    assert detail["items"] == before["items"]
    assert detail["sources"] == before["sources"]
    for field in (
        "actual_quantity_total",
        "outbound_quantity_total",
        "remaining_quantity_total",
        "stock_status",
        "specifications",
        "item_count",
        "item_names",
        "delivery_note_nos",
    ):
        assert detail["object"][field] == before_obj[field]
    assert detail["object"]["outbound_quantity_total"] != "0"
    assert outbound._detail_ok(client, auth_headers, order_id) == before_order

    # Receipts keep their original locations; the detail exposes them verbatim.
    original_locations = {
        receipt["actual_storage_location"]
        for spec in detail["specifications"]
        for receipt in spec["receipts"]
    }
    assert original_locations == {"LOC-DRAW"}
    for spec_before, spec_after in zip(
        before["specifications"], detail["specifications"]
    ):
        assert spec_after == spec_before

    after_item = _list_object(
        _objects(client, auth_headers, limit=200), object_id
    )
    assert after_item["actual_storage_locations"] == ["LOC-NEW"]
    assert after_item["actual_storage_location"] == "LOC-NEW"
    assert after_item["storage_moves"] == [move]
    assert after_item["specifications"] == before_item["specifications"]
    assert _objects(
        client, auth_headers, actual_storage_location="LOC-NEW"
    )["total"] == 1
    for old in ("LOC-DRAW",):
        assert _objects(
            client, auth_headers, actual_storage_location=old
        )["total"] == 0
        assert _objects(
            client, auth_headers, q=old, limit=200
        )["total"] == 0
    assert _objects(
        client, auth_headers, q="LOC-NEW", limit=200
    )["total"] == 1
    assert _objects(
        client, auth_headers, q=seeded["drawing_no"], limit=200
    )["total"] == 1
    assert _objects(
        client, auth_headers, location_missing="true", limit=200
    )["total"] == 0

    after_summary = _locations(client, auth_headers)
    by_location = {
        item["actual_storage_location"]: item
        for item in after_summary["locations"]
    }
    assert set(by_location) == {"LOC-NEW"}
    assert by_location["LOC-NEW"]["object_count"] == 1
    assert by_location["LOC-NEW"]["item_count"] == 1
    assert Decimal(by_location["LOC-NEW"]["actual_quantity_total"]) == Decimal("5")
    before_by_location = {
        item["actual_storage_location"]: item
        for item in before_summary["locations"]
    }
    assert sum(
        Decimal(item["actual_quantity_total"])
        for item in after_summary["locations"]
    ) == sum(
        Decimal(item["actual_quantity_total"])
        for item in before_by_location.values()
        if item["actual_storage_location"] == "LOC-DRAW"
    )
    assert _move_count(object_id) == 1
    assert _audit_count() == before_audit_count + 1


def test_consecutive_moves_keep_ascending_history_and_same_location_is_refused(
    client, auth_headers
):
    seeded = _seed_movable_stock(client, auth_headers)
    object_id = seeded["object_id"]

    # Consolidating multiple historical locations onto one existing location
    # is a real move; repeating that identical current location is refused.
    consolidated = _move(
        client, auth_headers, object_id, {"to_location": "LOC-A"}
    )
    assert consolidated.status_code == 201, consolidated.get_json()
    first = consolidated.get_json()["move"]
    assert first["from_locations"] == ["LOC-A", "LOC-B"]
    assert first["to_location"] == "LOC-A"
    assert first["note"] == ""
    refused = _move(
        client, auth_headers, object_id, {"to_location": "LOC-A"}
    )
    assert refused.status_code == 409, refused.get_json()
    assert refused.get_json()["error"] == "SAME_LOCATION"
    assert _move_count(object_id) == 1

    time.sleep(0.002)
    second_response = _move(
        client, auth_headers, object_id, {"to_location": "LOC-B1"}
    )
    assert second_response.status_code == 201, second_response.get_json()
    second = second_response.get_json()["move"]
    assert second["from_locations"] == ["LOC-A"]
    assert second["to_location"] == "LOC-B1"
    time.sleep(0.002)
    third_response = _move(
        client,
        auth_headers,
        object_id,
        {"to_location": "LOC-C", "note": "再次整体移库"},
    )
    assert third_response.status_code == 201, third_response.get_json()
    third = third_response.get_json()["move"]
    assert third["from_locations"] == ["LOC-B1"]
    detail = _detail(client, auth_headers, object_id)
    assert detail["object"]["actual_storage_locations"] == ["LOC-C"]
    assert detail["object"]["actual_storage_location"] == "LOC-C"
    assert detail["object"]["storage_moves"] == [first, second, third]
    assert [item["move_id"] for item in detail["object"]["storage_moves"]] == [
        first["move_id"],
        second["move_id"],
        third["move_id"],
    ]
    assert _move_count(object_id) == 3


def test_no_remaining_stock_is_rejected_without_an_empty_move(
    client, auth_headers
):
    seeded = _seed_movable_stock(
        client, auth_headers, second_spec=False, first_qty="2"
    )
    object_id = seeded["object_id"]
    order = outbound._create_ok(
        client,
        auth_headers,
        lines=[
            outbound._line(
                ship_no=seeded["ship"],
                pallet_no=seeded["pallet"],
                material_spec="规格甲",
                requested_quantity="2",
            )
        ],
    )
    order_id = order["order_id"]
    line_id = order["lines"][0]["line_id"]
    photo = outbound._upload_ok(client, auth_headers, order_id)
    outbound._confirm_ok(
        client,
        auth_headers,
        order_id,
        line_id,
        photos=[photo["photo_id"]],
        mode="PALLET",
    )
    before = _detail(client, auth_headers, object_id)
    assert before["object"]["remaining_quantity_total"] == "0.0000"
    assert before["object"]["stock_status"] == "OUTBOUND"
    response = _move(
        client, auth_headers, object_id, {"to_location": "LOC-EMPTY"}
    )
    assert response.status_code == 409, response.get_json()
    assert response.get_json()["error"] == "NO_REMAINING_STOCK"
    after = _detail(client, auth_headers, object_id)
    assert after["object"]["actual_storage_locations"] == ["LOC-A"]
    assert after["object"]["storage_moves"] == []
    assert _move_count(object_id) == 0


def test_move_body_validation_and_note_normalization(client, auth_headers):
    seeded = _seed_movable_stock(client, auth_headers)
    object_id = seeded["object_id"]
    before = _detail(client, auth_headers, object_id)
    before_moves = _move_count(object_id)
    bad_bodies = [
        None,
        [],
        {},
        {"to_location": "   "},
        {"to_location": "L" * 256},
        {"to_location": 1},
        {"to_location": "LOC-V", "note": "n" * 501},
        {"to_location": "LOC-V", "note": 1},
        {"to_location": "LOC-V", "extra": 1},
        {"to_location": "LOC-V", "note": "a\x00b"},
        {"to_location": "LOC-V\x00"},
    ]
    for body in bad_bodies:
        response = _move(client, auth_headers, object_id, body)
        assert response.status_code == 422, (body, response.get_json())
        assert response.get_json()["error"] == "prewarehouse_stock_move_invalid"
    assert _detail(client, auth_headers, object_id) == before
    assert _move_count(object_id) == before_moves

    # Blank note becomes "", surrounding whitespace is trimmed on both fields.
    response = _move(
        client,
        auth_headers,
        object_id,
        {"to_location": "  LOC-TRIM  ", "note": "   "},
    )
    assert response.status_code == 201, response.get_json()
    result = response.get_json()
    assert result["move"]["to_location"] == "LOC-TRIM"
    assert result["move"]["note"] == ""

    response = _move(
        client,
        auth_headers,
        object_id,
        {"to_location": "LOC-TRIM-2", "note": "  保留说明  "},
    )
    assert response.status_code == 201, response.get_json()
    assert response.get_json()["move"]["note"] == "保留说明"


def test_move_permissions_generic_404_and_warehouse_scope(
    client, auth_headers, app
):
    seeded = _seed_movable_stock(client, auth_headers)
    object_id = seeded["object_id"]
    manager = drawing._create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    receiver = drawing._create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    viewer = drawing._create_role_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    outbound_user = drawing._create_role_user(
        client,
        auth_headers,
        role="OUTBOUND",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    no_page = drawing._create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=[],
        warehouse_ids=[1],
    )
    wrong_page = drawing._create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=["shipyard-outbound"],
        warehouse_ids=[1],
    )
    foreign = drawing._create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=["inbound"],
        warehouse_ids=[2],
    )

    anonymous = app.test_client().post(
        _move_url(object_id), json={"to_location": "LOC-NO-AUTH"}
    )
    assert anonymous.status_code == 401
    for blocked in (viewer, outbound_user):
        denied = _move(client, blocked, object_id, {"to_location": "LOC-DENY"})
        assert denied.status_code == 403, denied.get_json()
        assert denied.get_json()["error"] == "role_forbidden"
    for blocked in (no_page, wrong_page):
        denied = _move(client, blocked, object_id, {"to_location": "LOC-DENY"})
        assert denied.status_code == 403, denied.get_json()

    missing = "pallet:1:" + "0" * 32
    missing_response = _move(
        client, receiver, missing, {"to_location": "LOC-X"}
    )
    assert missing_response.status_code == 404, missing_response.get_json()
    foreign_response = _move(
        client, foreign, object_id, {"to_location": "LOC-X"}
    )
    assert foreign_response.status_code == 404, foreign_response.get_json()
    absent_in_foreign_scope = _move(
        client, foreign, missing, {"to_location": "LOC-X"}
    )
    assert absent_in_foreign_scope.status_code == 404
    assert (
        foreign_response.get_json()["error"]
        == absent_in_foreign_scope.get_json()["error"]
        == missing_response.get_json()["error"]
        == "prewarehouse_stock_move_not_found"
    )
    malformed = _move(
        client, receiver, "not-an-object", {"to_location": "LOC-X"}
    )
    assert malformed.status_code == 404
    assert malformed.get_json()["error"] == (
        "prewarehouse_stock_move_not_found"
    )
    assert _move_count(object_id) == 0

    for actor, target in ((manager, "LOC-MGR"), (receiver, "LOC-RCV")):
        allowed = _move(client, actor, object_id, {"to_location": target})
        assert allowed.status_code == 201, allowed.get_json()
    assert _move_count(object_id) == 2


def test_move_and_audit_write_failures_roll_back_atomically(
    client, auth_headers, monkeypatch
):
    seeded = _seed_movable_stock(client, auth_headers)
    object_id = seeded["object_id"]
    before = _detail(client, auth_headers, object_id)
    before_moves = _move_count()
    before_audits = _audit_count()

    def fail_move(*args, **kwargs):
        raise RuntimeError("B207 synthetic move insert failure")

    monkeypatch.setattr(move_service, "_insert_stock_move", fail_move)
    with pytest.raises(RuntimeError, match="B207 synthetic move insert failure"):
        _move(client, auth_headers, object_id, {"to_location": "LOC-FAIL-A"})
    assert _detail(client, auth_headers, object_id) == before
    assert _move_count() == before_moves
    assert _audit_count() == before_audits
    monkeypatch.undo()

    def fail_audit(*args, **kwargs):
        raise RuntimeError("B207 synthetic audit failure")

    monkeypatch.setattr(move_service, "write_audit_log", fail_audit)
    with pytest.raises(RuntimeError, match="B207 synthetic audit failure"):
        _move(client, auth_headers, object_id, {"to_location": "LOC-FAIL-B"})
    assert _detail(client, auth_headers, object_id) == before
    assert _move_count() == before_moves
    assert _audit_count() == before_audits
    monkeypatch.undo()

    succeeded = _move(
        client, auth_headers, object_id, {"to_location": "LOC-RETRY"}
    )
    assert succeeded.status_code == 201, succeeded.get_json()
    assert _move_count() == before_moves + 1
    assert _audit_count() == before_audits + 1


def test_two_concurrent_moves_only_one_succeeds_and_only_one_row_is_written():
    token = uuid.uuid4().hex[:8]
    ship = f"H-B207-CONC-{token}"
    pallet = f"P-B207-CONC-{token}"
    note = f"DN-B207-CONC-{token}"
    target = f"LOC-B207-TARGET-{token}"
    object_id = _object_id(
        warehouse_id=1,
        target_kind="PALLET",
        ship_no=ship,
        pallet_no=pallet,
        drawing_no=None,
        item_name=None,
        delivery_note_no=None,
    )
    session_id = None
    event_id = None
    seed_connection = psycopg2.connect(os.environ["DATABASE_URL"])
    seed_connection.autocommit = True
    try:
        with seed_connection.cursor() as cursor:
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
                VALUES (%s, %s, 'PALLET', %s, %s, %s, 10, 'LOC-B207-CONC')
                """,
                (event_id, session_id, ship, pallet, f"并发规格-{token}"),
            )
    finally:
        seed_connection.close()

    barrier = threading.Barrier(2)
    results = []
    conflicts = []
    unexpected = []
    results_lock = threading.Lock()

    def worker():
        session = sessionmaker(bind=database.engine, expire_on_commit=False)()
        try:
            barrier.wait(timeout=10)
            try:
                result = move_service.move_prewarehouse_in_stock_object(
                    session,
                    object_id=object_id,
                    payload={"to_location": target},
                    moved_by="admin",
                )
                with results_lock:
                    results.append(result)
            except PreWarehouseStockMoveSameLocationError as exc:
                with results_lock:
                    conflicts.append(exc)
            except Exception as exc:  # pragma: no cover - asserted below
                with results_lock:
                    unexpected.append(exc)
        finally:
            session.close()

    threads = [threading.Thread(target=worker) for _ in range(2)]
    try:
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=30)
        assert all(not thread.is_alive() for thread in threads)
        assert unexpected == []
        assert len(results) == 1 and len(conflicts) == 1
        assert conflicts[0].code == "SAME_LOCATION"
        assert results[0]["move"]["to_location"] == target
        assert results[0]["move"]["from_locations"] == ["LOC-B207-CONC"]
        assert results[0]["object"]["object"]["actual_storage_locations"] == [
            target
        ]
        check = psycopg2.connect(os.environ["DATABASE_URL"])
        try:
            with check.cursor() as check_cursor:
                check_cursor.execute(
                    f"""
                    SELECT COUNT(*)
                      FROM {MOVES_TABLE}
                     WHERE object_id = %s
                    """,
                    (object_id,),
                )
                assert check_cursor.fetchone()[0] == 1
                check_cursor.execute(
                    """
                    SELECT COUNT(*)
                      FROM audit_log
                     WHERE action_type = %s
                       AND details->>'object_id' = %s
                    """,
                    (MOVE_ACTION, object_id),
                )
                assert check_cursor.fetchone()[0] == 1
        finally:
            check.close()
    finally:
        cleanup = psycopg2.connect(os.environ["DATABASE_URL"])
        cleanup.autocommit = True
        try:
            with cleanup.cursor() as cursor:
                # The move table is append-only for DML; TRUNCATE is the
                # test-only cleanup escape hatch used by the deterministic
                # per-test database lifecycle.
                cursor.execute(f"TRUNCATE {MOVES_TABLE}")
                if event_id is not None:
                    cursor.execute(
                        """
                        DELETE FROM shipyard_prewarehouse_drawing_count_receipts
                         WHERE event_id = %s
                        """,
                        (event_id,),
                    )
                    cursor.execute(
                        """
                        DELETE FROM shipyard_prewarehouse_drawing_count_events
                         WHERE event_id = %s
                        """,
                        (event_id,),
                    )
                if session_id is not None:
                    cursor.execute(
                        """
                        DELETE FROM shipyard_prewarehouse_drawing_count_sessions
                         WHERE session_id = %s
                        """,
                        (session_id,),
                    )
        finally:
            cleanup.close()

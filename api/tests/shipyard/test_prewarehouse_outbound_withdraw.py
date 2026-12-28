"""B212: pre-signoff whole-order withdrawal, stock location snapshots and release."""

from __future__ import annotations

import os
import threading
import uuid
from decimal import Decimal
from pathlib import Path

import psycopg2
import pytest

from constants import ACTION_SHIPYARD_PREWAREHOUSE_OUTBOUND_WITHDRAWN
from services.shipyard import prewarehouse_outbound_service as outbound_service
from services.shipyard.errors import PreWarehouseOutboundConflictError
from tests.shipyard import test_prewarehouse_daily_needs as daily
from tests.shipyard import test_prewarehouse_daily_need_outbound_link as link
from tests.shipyard import test_prewarehouse_daily_needs_summary as summary
from tests.shipyard import test_prewarehouse_drawing_counting as drawing
from tests.shipyard import test_prewarehouse_outbound as outbound
from tests.shipyard import test_prewarehouse_outbound_loading as loading
from tests.shipyard import test_prewarehouse_outbound_logistics as logistics


ROOT = Path(__file__).resolve().parents[3]
MIGRATION_133 = (
    ROOT
    / "db"
    / "migrations"
    / "133_shipyard_prewarehouse_outbound_withdrawals.sql"
)
ORDERS_URL = outbound.ORDERS_URL
OBJECTS_URL = outbound.IN_STOCK_URL
LOCATIONS_URL = outbound.IN_STOCK_LOCATIONS_URL
HEADER_TABLE = "shipyard_prewarehouse_outbound_withdrawals"
ITEM_TABLE = "shipyard_prewarehouse_outbound_withdrawal_items"
ALLOCATION_TABLE = "shipyard_prewarehouse_outbound_allocations"
LINK_TABLE = "shipyard_prewarehouse_daily_need_outbound_links"
WITHDRAW_ACTION = ACTION_SHIPYARD_PREWAREHOUSE_OUTBOUND_WITHDRAWN
OMIT = object()


def _apply_migration_133():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    try:
        with connection.cursor() as cursor:
            cursor.execute(MIGRATION_133.read_text(encoding="utf-8"))
    finally:
        connection.close()


if MIGRATION_133.is_file():
    _apply_migration_133()


@pytest.fixture(scope="module", autouse=True)
def _withdraw_schema():
    if MIGRATION_133.is_file():
        _apply_migration_133()
    yield


@pytest.fixture()
def manager(client, auth_headers):
    headers, _username, _user_id = daily._create_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["shipyard-outbound"],
        warehouse_ids=(1, 2),
    )
    return headers


def _key(label="withdraw"):
    return f"B212-{label}-{uuid.uuid4()}"


def _body(key=None, *, reason="签收前整单撤回", targets=OMIT):
    payload = {
        "client_request_id": key or _key(),
        "reason": reason,
    }
    if targets is not OMIT:
        payload["targets"] = targets
    return payload


def _withdraw(client, headers, order_id, payload):
    return client.post(
        f"{ORDERS_URL}/{order_id}/withdraw", json=payload, headers=headers
    )


def _expect_conflict(response, reason):
    assert response.status_code == 409, response.get_json()
    body = response.get_json()
    assert body["error"] == "prewarehouse_outbound_conflict", body
    assert body["reason"] == reason, body
    return body


def _expect_invalid(response, field):
    assert response.status_code == 422, response.get_json()
    body = response.get_json()
    assert body["error"] == "prewarehouse_outbound_invalid", body
    assert body["field"] == field, body
    return body


def _completed(client, headers, *, pallet="P-2", requested="7"):
    created = outbound._create_ok(
        client,
        headers,
        lines=[
            outbound._line(
                pallet_no=pallet, requested_quantity=requested
            )
        ],
    )
    photo = outbound._upload_ok(client, headers, created["order_id"])
    confirmed = outbound._confirm_ok(
        client,
        headers,
        created["order_id"],
        created["lines"][0]["line_id"],
        photos=[photo["photo_id"]],
        mode="PALLET",
    )
    return confirmed


def _detail(client, headers, order_id):
    return outbound._detail_ok(client, headers, order_id)


def _objects(client, headers, **query):
    return outbound._objects(client, headers, **query)


def _obj(client, headers, **values):
    return outbound._object_by_type(
        _objects(client, headers, limit=200), "PALLET", **values
    )


def _spec(obj, material_spec):
    return outbound._spec(obj, material_spec)


def _count(table):
    return drawing._count(table)


def _audit_count(action=WITHDRAW_ACTION):
    return drawing._sql_one(
        "SELECT COUNT(*) FROM audit_log WHERE action_type = %s", (action,)
    )[0]


def _header_count(order_id=None):
    if order_id is None:
        return _count(HEADER_TABLE)
    return drawing._sql_one(
        f"SELECT COUNT(*) FROM {HEADER_TABLE} WHERE order_id = %s", (order_id,)
    )[0]


def _item_count(order_id=None):
    if order_id is None:
        return _count(ITEM_TABLE)
    return drawing._sql_one(
        f"""
        SELECT COUNT(*)
          FROM {ITEM_TABLE} i
          JOIN {HEADER_TABLE} h ON h.withdrawal_id = i.withdrawal_id
         WHERE h.order_id = %s
        """,
        (order_id,),
    )[0]


def _table_digest(table):
    return drawing._sql_one(
        "SELECT md5(coalesce(string_agg(t::text, chr(10) ORDER BY t::text), '')) "
        f'FROM "{table}" t'
    )[0]


def _protected_digests(order_id):
    tables = (
        "shipyard_prewarehouse_outbound_orders",
        "shipyard_prewarehouse_outbound_order_lines",
        "shipyard_prewarehouse_outbound_confirmations",
        "shipyard_prewarehouse_outbound_allocations",
        "shipyard_prewarehouse_outbound_loading_confirmations",
        "shipyard_prewarehouse_outbound_logistics_confirmations",
        "shipyard_prewarehouse_outbound_label_photos",
        "shipyard_prewarehouse_drawing_count_receipts",
        "shipyard_prewarehouse_drawing_count_events",
        "shipyard_prewarehouse_drawing_count_sessions",
    )
    return {
        table: drawing._sql_one(
            "SELECT md5(coalesce(string_agg(t::text, chr(10) ORDER BY t::text), '')) "
            f'FROM "{table}" t WHERE '
            + (
                "order_id = %s"
                if table.startswith("shipyard_prewarehouse_outbound_")
                else "TRUE"
            ),
            (order_id,) if table.startswith("shipyard_prewarehouse_outbound_") else None,
        )[0]
        for table in tables
    }


def test_migration_133_is_repeatable_and_has_expected_objects():
    _apply_migration_133()
    _apply_migration_133()

    allocation_columns = {
        row[0]
        for row in drawing._sql_all(
            """
            SELECT column_name
              FROM information_schema.columns
             WHERE table_schema = current_schema()
               AND table_name = 'shipyard_prewarehouse_outbound_allocations'
            """
        )
    }
    assert "source_locations" in allocation_columns
    header_columns = {
        row[0]
        for row in drawing._sql_all(
            """
            SELECT column_name
              FROM information_schema.columns
             WHERE table_schema = current_schema()
               AND table_name = %s
            """,
            (HEADER_TABLE,),
        )
    }
    assert {
        "withdrawal_id",
        "order_id",
        "warehouse_id",
        "client_request_id",
        "request_fingerprint",
        "reason",
        "withdrawn_by",
        "withdrawn_at",
        "released_daily_need_ids",
    } <= header_columns
    item_columns = {
        row[0]
        for row in drawing._sql_all(
            """
            SELECT column_name
              FROM information_schema.columns
             WHERE table_schema = current_schema()
               AND table_name = %s
            """,
            (ITEM_TABLE,),
        )
    }
    assert {
        "item_id",
        "withdrawal_id",
        "allocation_id",
        "line_id",
        "warehouse_id",
        "object_type",
        "ship_no",
        "pallet_no",
        "drawing_no",
        "item_name",
        "delivery_note_no",
        "material_spec",
        "quantity",
        "source_locations",
        "to_location",
        "created_at",
    } <= item_columns
    constraints = {
        row[0]
        for row in drawing._sql_all(
            """
            SELECT conname
              FROM pg_constraint
             WHERE conrelid IN (%s::regclass, %s::regclass)
            """,
            (HEADER_TABLE, ITEM_TABLE),
        )
    }
    assert {
        "pk_spwout_withdrawal",
        "uq_spwout_withdrawal_order",
        "uq_spwout_withdrawal_idempotency",
        "pk_spwout_withdrawal_item",
        "uq_spwout_withdrawal_item_allocation",
        "fk_spwout_withdrawal_item_allocation",
    } <= constraints
    triggers = {
        row[0]
        for row in drawing._sql_all(
            """
            SELECT tgname
              FROM pg_trigger
             WHERE tgrelid IN (%s::regclass, %s::regclass)
               AND NOT tgisinternal
            """,
            (HEADER_TABLE, ITEM_TABLE),
        )
    }
    assert {
        "trg_shipyard_prewarehouse_outbound_withdrawals_append_only",
        "trg_shipyard_prewarehouse_outbound_withdrawal_items_append_only",
    } <= triggers


def test_confirmation_snapshots_current_object_location_into_every_allocation(
    client, auth_headers
):
    outbound._seed_standard_stock(client, auth_headers)
    p2 = _obj(client, auth_headers, pallet_no="P-2")
    moved = client.post(
        f"{OBJECTS_URL}/{p2['object_id']}/moves",
        json={"to_location": "LOC-P2-MOVED"},
        headers=auth_headers,
    )
    assert moved.status_code == 201, moved.get_json()

    order = _completed(client, auth_headers, pallet="P-2", requested="7")
    assert len(order["allocations"]) == 1
    assert order["allocations"][0]["quantity"] == "7.0000"
    assert order["allocations"][0]["source_locations"] == ["LOC-P2-MOVED"]

    p2_after = _obj(client, auth_headers, pallet_no="P-2")
    receipt_locations = {
        receipt["actual_storage_location"]
        for spec in p2_after["specifications"]
        for receipt in spec["receipts"]
    }
    assert receipt_locations == {"LOC-C"}
    assert p2_after["actual_storage_locations"] == ["LOC-P2-MOVED"]

    p1 = _obj(client, auth_headers, pallet_no="P-1")
    p1_order = _completed(client, auth_headers, pallet="P-1", requested="5")
    assert len(p1_order["allocations"]) == 2
    assert {
        tuple(allocation["source_locations"])
        for allocation in p1_order["allocations"]
        if allocation["object_id"] == p1["object_id"]
    } == {("LOC-A", "LOC-B", "LOC-D")}


@pytest.mark.parametrize(
    ("state", "expected_logistics"),
    [
        ("COMPLETED", "NOT_LOADED"),
        ("LOADED", "LOADED"),
        ("SHIPPED", "SHIPPED"),
        ("HANDED_OVER", "HANDED_OVER"),
    ],
)
def test_withdraw_succeeds_before_signoff_in_every_non_final_state(
    client, auth_headers, state, expected_logistics
):
    outbound._seed_standard_stock(client, auth_headers)
    order = _completed(client, auth_headers, pallet="P-2", requested="7")
    order_id = order["order_id"]
    if state in ("LOADED", "SHIPPED", "HANDED_OVER"):
        loaded = loading._load(
            client,
            auth_headers,
            order_id,
            {"client_request_id": _key("load")},
        )
        assert loaded.status_code == 201, loaded.get_json()
    stages = ["SHIPPED", "HANDED_OVER"]
    for stage in stages:
        if state == "COMPLETED" and stage == "SHIPPED":
            break
        if state == "LOADED":
            break
        if state == "SHIPPED" and stage == "HANDED_OVER":
            break
        cfg = logistics.STAGE_BY_NAME[stage]
        confirmed = logistics._confirm(
            client,
            auth_headers,
            order_id,
            cfg,
            logistics._payload(cfg, _key(stage)),
        )
        assert confirmed.status_code == 201, confirmed.get_json()

    before = _detail(client, auth_headers, order_id)
    protected = _protected_digests(order_id)
    response = _withdraw(client, auth_headers, order_id, _body())
    assert response.status_code == 201, response.get_json()
    body = response.get_json()
    assert body["withdrawn"] is True
    assert body["withdrawn_at"] == body["withdrawal"]["withdrawn_at"]
    assert body["withdrawn_by"] == "admin"
    assert body["withdraw_reason"] == "签收前整单撤回"
    assert body["status"] == "COMPLETED"
    assert body["logistics_status"] == expected_logistics
    assert body["loading"] == before["loading"]
    assert body["loading_history"] == before["loading_history"]
    assert body["shipment_history"] == before["shipment_history"]
    assert body["handover_history"] == before["handover_history"]
    assert body["signoff_history"] == before["signoff_history"]
    assert body["confirmations"] == before["confirmations"]
    assert body["allocations"] == before["allocations"]
    assert body["allocations"][0]["source_locations"] == ["LOC-C"]
    withdrawal = body["withdrawal"]
    assert withdrawal["withdrawn_by"] == "admin"
    assert withdrawal["reason"] == "签收前整单撤回"
    assert withdrawal["released_daily_need_ids"] == []
    assert len(withdrawal["items"]) == 1
    item = withdrawal["items"][0]
    assert item["allocation_id"] == body["allocations"][0]["allocation_id"]
    assert item["object_type"] == "PALLET"
    assert item["pallet_no"] == "P-2"
    assert item["ship_no"] == "H-OUT"
    assert item["material_spec"] == "规格甲"
    assert item["quantity"] == "7.0000"
    assert item["source_locations"] == ["LOC-C"]
    assert item["to_location"] == "LOC-C"
    assert _protected_digests(order_id) == protected
    assert _audit_count() == 1
    log = drawing._sql_one(
        "SELECT details FROM audit_log WHERE action_type = %s ORDER BY log_id DESC LIMIT 1",
        (WITHDRAW_ACTION,),
    )
    audit = log[0]
    assert audit["order_id"] == order_id
    assert audit["withdrawal_id"] == withdrawal["withdrawal_id"]
    assert audit["released_daily_need_ids"] == []
    assert audit["withdrawn_by"] == "admin"
    assert audit["reason"] == "签收前整单撤回"
    assert audit["items"][0]["object_type"] == "PALLET"
    assert audit["items"][0]["quantity"] == "7.0000"
    assert audit["items"][0]["source_locations"] == ["LOC-C"]
    assert audit["items"][0]["to_location"] == "LOC-C"

    listed = next(
        item
        for item in link._list_orders(client, auth_headers, limit=200)["orders"]
        if item["order_id"] == order_id
    )
    for field in (
        "withdrawn",
        "withdrawn_at",
        "withdrawn_by",
        "withdraw_reason",
        "withdrawal",
    ):
        assert listed[field] == body[field]


def test_withdraw_partial_order_includes_every_confirmation_allocation(
    client, auth_headers
):
    outbound._seed_standard_stock(client, auth_headers)
    p2 = _obj(client, auth_headers, pallet_no="P-2")
    p1 = _obj(client, auth_headers, pallet_no="P-1")
    order = outbound._create_ok(
        client,
        auth_headers,
        lines=[
            outbound._line(
                pallet_no="  ",
                material_spec="规格甲",
                requested_quantity="10",
            )
        ],
    )
    order_id = order["order_id"]
    line_id = order["lines"][0]["line_id"]
    first_photo = outbound._upload_ok(client, auth_headers, order_id)
    first = outbound._confirm_ok(
        client,
        auth_headers,
        order_id,
        line_id,
        photos=[first_photo["photo_id"]],
        mode="SPEC",
        allocations=[
            {
                "object_id": p2["object_id"],
                "material_spec": "规格甲",
                "quantity": "2",
            }
        ],
    )
    assert first["status"] == "PARTIAL"
    second_photo = outbound._upload_ok(
        client, auth_headers, order_id, name="second.png"
    )
    second = outbound._confirm_ok(
        client,
        auth_headers,
        order_id,
        line_id,
        photos=[second_photo["photo_id"]],
        mode="SPEC",
        allocations=[
            {
                "object_id": p1["object_id"],
                "material_spec": "规格甲",
                "quantity": "3",
            }
        ],
    )
    assert second["status"] == "PARTIAL"
    assert len(second["confirmations"]) == 2
    assert len(second["allocations"]) == 2
    before = _detail(client, auth_headers, order_id)
    response = _withdraw(
        client,
        auth_headers,
        order_id,
        _body(
            targets=[
                {
                    "object_id": p1["object_id"],
                    "to_location": "LOC-RETURN-P1",
                }
            ]
        ),
    )
    assert response.status_code == 201, response.get_json()
    body = response.get_json()
    assert body["status"] == "PARTIAL"
    assert body["lines"] == before["lines"]
    assert body["confirmations"] == before["confirmations"]
    assert body["allocations"] == before["allocations"]
    items = body["withdrawal"]["items"]
    assert len(items) == 2
    by_object = {item["object_id"]: item for item in items}
    assert by_object[p2["object_id"]]["to_location"] == "LOC-C"
    assert by_object[p2["object_id"]]["quantity"] == "2.0000"
    assert by_object[p2["object_id"]]["source_locations"] == ["LOC-C"]
    assert by_object[p1["object_id"]]["to_location"] == "LOC-RETURN-P1"
    assert by_object[p1["object_id"]]["quantity"] == "3.0000"
    assert by_object[p1["object_id"]]["source_locations"] == [
        "LOC-A",
        "LOC-B",
        "LOC-D",
    ]
    p2_after = _spec(_obj(client, auth_headers, pallet_no="P-2"), "规格甲")
    assert p2_after["outbound_quantity"] == "0"
    assert p2_after["withdrawn_quantity"] == "2.0000"
    assert p2_after["remaining_quantity"] == "7.0000"
    assert p2_after["stock_status"] == "IN_STOCK"
    p1_after = _spec(_obj(client, auth_headers, pallet_no="P-1"), "规格甲")
    assert p1_after["outbound_quantity"] == "0"
    assert p1_after["withdrawn_quantity"] == "3.0000"
    assert p1_after["remaining_quantity"] == "8.0000"
    assert p1_after["stock_status"] == "IN_STOCK"
    assert _spec(_obj(client, auth_headers, pallet_no="P-1"), "规格乙")[
        "outbound_quantity"
    ] == "0"


def test_withdraw_targets_default_override_missing_and_legacy_null_snapshot(
    client, auth_headers
):
    outbound._seed_standard_stock(client, auth_headers)
    p1 = _obj(client, auth_headers, pallet_no="P-1")
    p2 = _obj(client, auth_headers, pallet_no="P-2")

    # Unique snapshot -> default original location.
    p2_order = _completed(client, auth_headers, pallet="P-2", requested="7")
    p2_response = _withdraw(
        client, auth_headers, p2_order["order_id"], _body()
    )
    assert p2_response.status_code == 201, p2_response.get_json()
    assert (
        p2_response.get_json()["withdrawal"]["items"][0]["to_location"]
        == "LOC-C"
    )

    # Multiple snapshots -> explicit target required; no writes on 409.
    p1_order = _completed(client, auth_headers, pallet="P-1", requested="5")
    p1_id = p1_order["order_id"]
    before = _detail(client, auth_headers, p1_id)
    missing = _withdraw(client, auth_headers, p1_id, _body())
    conflict = _expect_conflict(missing, "WITHDRAWAL_LOCATION_REQUIRED")
    assert conflict["object_ids"] == [p1["object_id"]]
    assert _detail(client, auth_headers, p1_id) == before
    assert _header_count(p1_id) == 0
    assert _item_count(p1_id) == 0
    explicit = _withdraw(
        client,
        auth_headers,
        p1_id,
        _body(
            targets=[
                {
                    "object_id": p1["object_id"],
                    "to_location": "LOC-EXPLICIT-P1",
                }
            ]
        ),
    )
    assert explicit.status_code == 201, explicit.get_json()
    explicit_items = explicit.get_json()["withdrawal"]["items"]
    assert {item["to_location"] for item in explicit_items} == {
        "LOC-EXPLICIT-P1"
    }
    assert {item["object_id"] for item in explicit_items} == {p1["object_id"]}
    p1_after = _obj(client, auth_headers, pallet_no="P-1")
    assert p1_after["actual_storage_locations"] == ["LOC-EXPLICIT-P1"]
    for spec in p1_after["specifications"]:
        for receipt in spec["receipts"]:
            assert receipt["actual_storage_location"] in {
                "LOC-A",
                "LOC-B",
                "LOC-D",
            }

def test_legacy_null_source_locations_are_never_guessed_or_backfilled(
    client, auth_headers
):
    outbound._seed_standard_stock(client, auth_headers)
    p2 = _obj(client, auth_headers, pallet_no="P-2")
    order = _completed(client, auth_headers, pallet="P-2", requested="7")
    order_id = order["order_id"]
    drawing._sql_exec(
        f"UPDATE {ALLOCATION_TABLE} SET source_locations = NULL WHERE order_id = %s",
        (order_id,),
    )
    missing = _withdraw(client, auth_headers, order_id, _body())
    conflict = _expect_conflict(missing, "WITHDRAWAL_LOCATION_REQUIRED")
    assert conflict["object_ids"] == [p2["object_id"]]
    assert _header_count(order_id) == 0
    explicit = _withdraw(
        client,
        auth_headers,
        order_id,
        _body(
            targets=[
                {
                    "object_id": p2["object_id"],
                    "to_location": "LOC-LEGACY-TARGET",
                }
            ]
        ),
    )
    assert explicit.status_code == 201, explicit.get_json()
    item = explicit.get_json()["withdrawal"]["items"][0]
    assert item["source_locations"] is None
    assert item["to_location"] == "LOC-LEGACY-TARGET"
    assert _detail(client, auth_headers, order_id)["allocations"][0][
        "source_locations"
    ] is None


def test_withdraw_validation_rejects_bad_fields_without_writes(
    client, auth_headers
):
    outbound._seed_standard_stock(client, auth_headers)
    p2 = _obj(client, auth_headers, pallet_no="P-2")
    order = _completed(client, auth_headers, pallet="P-2", requested="7")
    order_id = order["order_id"]
    before = _detail(client, auth_headers, order_id)
    foreign_object_id = "pallet:1:" + "0" * 32

    cases = []
    cases.append(("body_null", None, "body"))
    cases.append(("body_list", [], "body"))
    cases.append(("missing_key", {"reason": "撤回"}, "client_request_id"))
    cases.append(("blank_key", {"client_request_id": "   ", "reason": "撤回"}, "client_request_id"))
    cases.append(("long_key", {"client_request_id": "k" * 256, "reason": "撤回"}, "client_request_id"))
    cases.append(("nul_key", {"client_request_id": "k\x00", "reason": "撤回"}, "client_request_id"))
    cases.append(("missing_reason", {"client_request_id": _key()}, "reason"))
    cases.append(("blank_reason", {"client_request_id": _key(), "reason": "  "}, "reason"))
    cases.append(("long_reason", {"client_request_id": _key(), "reason": "r" * 501}, "reason"))
    cases.append(("nul_reason", {"client_request_id": _key(), "reason": "r\x00"}, "reason"))
    cases.append(("unknown_top", {"client_request_id": _key(), "reason": "撤回", "x": 1}, "x"))
    cases.append(("targets_null", {"client_request_id": _key(), "reason": "撤回", "targets": None}, "targets"))
    cases.append(("targets_object", {"client_request_id": _key(), "reason": "撤回", "targets": {}}, "targets"))
    cases.append(("target_not_object", {"client_request_id": _key(), "reason": "撤回", "targets": ["x"]}, "targets[0]"))
    cases.append(("target_unknown_field", {"client_request_id": _key(), "reason": "撤回", "targets": [{"object_id": p2["object_id"], "to_location": "LOC-X", "x": 1}]}, "targets[0].x"))
    cases.append(("target_missing_location", {"client_request_id": _key(), "reason": "撤回", "targets": [{"object_id": p2["object_id"]}]}, "targets[0].to_location"))
    cases.append(("target_bad_object", {"client_request_id": _key(), "reason": "撤回", "targets": [{"object_id": "bad", "to_location": "LOC-X"}]}, "targets[0].object_id"))
    cases.append(("target_foreign", {"client_request_id": _key(), "reason": "撤回", "targets": [{"object_id": foreign_object_id, "to_location": "LOC-X"}]}, "targets[0].object_id"))
    cases.append(("target_blank_location", {"client_request_id": _key(), "reason": "撤回", "targets": [{"object_id": p2["object_id"], "to_location": "   "}]}, "targets[0].to_location"))
    cases.append(("target_long_location", {"client_request_id": _key(), "reason": "撤回", "targets": [{"object_id": p2["object_id"], "to_location": "L" * 256}]}, "targets[0].to_location"))
    cases.append(("target_nul_location", {"client_request_id": _key(), "reason": "撤回", "targets": [{"object_id": p2["object_id"], "to_location": "L\x00"}]}, "targets[0].to_location"))
    cases.append(
        (
            "duplicate_target",
            {
                "client_request_id": _key(),
                "reason": "撤回",
                "targets": [
                    {"object_id": p2["object_id"], "to_location": "LOC-X"},
                    {"object_id": p2["object_id"], "to_location": "LOC-Y"},
                ],
            },
            "targets[1].object_id",
        )
    )
    for name, payload, field in cases:
        response = _withdraw(client, auth_headers, order_id, payload)
        body = _expect_invalid(response, field)
        assert body["error"] == "prewarehouse_outbound_invalid", name
        assert _detail(client, auth_headers, order_id) == before, name
        assert _header_count(order_id) == 0, name
        assert _item_count(order_id) == 0, name

    allowed = _withdraw(client, auth_headers, order_id, _body())
    assert allowed.status_code == 201, allowed.get_json()
    assert allowed.get_json()["withdrawal"]["items"][0]["to_location"] == "LOC-C"


def test_withdraw_effects_on_stock_receipts_and_later_moves(
    client, auth_headers
):
    outbound._seed_standard_stock(client, auth_headers)
    p2 = _obj(client, auth_headers, pallet_no="P-2")
    first_move = client.post(
        f"{OBJECTS_URL}/{p2['object_id']}/moves",
        json={"to_location": "LOC-MOVE-1"},
        headers=auth_headers,
    )
    assert first_move.status_code == 201, first_move.get_json()
    order = _completed(client, auth_headers, pallet="P-2", requested="7")
    order_id = order["order_id"]
    before = _detail(client, auth_headers, order_id)
    receipt_digest = _table_digest("shipyard_prewarehouse_drawing_count_receipts")

    response = _withdraw(
        client,
        auth_headers,
        order_id,
        _body(
            targets=[
                {
                    "object_id": p2["object_id"],
                    "to_location": "LOC-WITHDRAW",
                }
            ]
        ),
    )
    assert response.status_code == 201, response.get_json()
    body = response.get_json()
    assert body["withdrawn"] is True
    assert body["withdrawal"]["items"][0]["source_locations"] == ["LOC-MOVE-1"]
    assert body["withdrawal"]["items"][0]["to_location"] == "LOC-WITHDRAW"
    assert body["allocations"][0]["source_locations"] == ["LOC-MOVE-1"]
    assert body["loading_history"] == before["loading_history"]
    assert _table_digest("shipyard_prewarehouse_drawing_count_receipts") == receipt_digest

    after = _obj(client, auth_headers, pallet_no="P-2")
    assert after["actual_storage_location"] == "LOC-WITHDRAW"
    assert after["actual_storage_locations"] == ["LOC-WITHDRAW"]
    assert len(after["storage_moves"]) == 1
    assert after["storage_moves"][0]["to_location"] == "LOC-MOVE-1"
    assert len(after["withdrawals"]) == 1
    assert after["withdrawals"][0]["to_location"] == "LOC-WITHDRAW"
    assert after["withdrawals"][0]["order_id"] == order_id
    assert after["withdrawals"][0]["quantity"] == "7.0000"
    assert after["outbound_quantity_total"] == "0"
    assert after["withdrawn_quantity_total"] == "7.0000"
    assert after["remaining_quantity_total"] == "7.0000"
    assert after["actual_quantity_total"] == "7.0000"
    assert after["stock_status"] == "IN_STOCK"
    spec = _spec(after, "规格甲")
    assert spec["actual_quantity"] == "7.0000"
    assert spec["outbound_quantity"] == "0"
    assert spec["withdrawn_quantity"] == "7.0000"
    assert spec["remaining_quantity"] == "7.0000"
    assert spec["stock_status"] == "IN_STOCK"
    assert all(
        receipt["actual_storage_location"] == "LOC-C"
        for receipt in spec["receipts"]
    )

    assert _objects(
        client, auth_headers, actual_storage_location="LOC-WITHDRAW"
    )["total"] == 1
    assert _objects(
        client, auth_headers, actual_storage_location="LOC-C"
    )["total"] == 0
    assert _objects(
        client, auth_headers, q="LOC-WITHDRAW", limit=200
    )["total"] == 1
    assert _objects(client, auth_headers, q="LOC-C", limit=200)["total"] == 0
    locations = client.get(
        LOCATIONS_URL, query_string={"warehouse_id": 1}, headers=auth_headers
    )
    assert locations.status_code == 200, locations.get_json()
    by_location = {
        entry["actual_storage_location"]: entry
        for entry in locations.get_json()["locations"]
    }
    assert "LOC-WITHDRAW" in by_location
    assert by_location["LOC-WITHDRAW"]["object_count"] == 1
    assert Decimal(by_location["LOC-WITHDRAW"]["actual_quantity_total"]) == Decimal("7")
    assert "LOC-C" not in by_location

    second_move = client.post(
        f"{OBJECTS_URL}/{p2['object_id']}/moves",
        json={"to_location": "LOC-FINAL"},
        headers=auth_headers,
    )
    assert second_move.status_code == 201, second_move.get_json()
    final = _obj(client, auth_headers, pallet_no="P-2")
    assert final["actual_storage_locations"] == ["LOC-FINAL"]
    assert [item["to_location"] for item in final["storage_moves"]] == [
        "LOC-MOVE-1",
        "LOC-FINAL",
    ]
    assert len(final["withdrawals"]) == 1
    final_locations = client.get(
        LOCATIONS_URL, query_string={"warehouse_id": 1}, headers=auth_headers
    ).get_json()
    final_by_location = {
        entry["actual_storage_location"]: entry
        for entry in final_locations["locations"]
    }
    assert "LOC-FINAL" in final_by_location
    assert "LOC-WITHDRAW" not in final_by_location
    assert _objects(
        client, auth_headers, actual_storage_location="LOC-FINAL"
    )["total"] == 1


def test_withdraw_releases_daily_need_link_and_restores_old_order_display(
    client, auth_headers, manager
):
    outbound._seed_standard_stock(client, auth_headers)
    p2 = _obj(client, auth_headers, pallet_no="P-2")
    need_id = link._approved_need(
        client, manager, ship_no="H-OUT", pallet_no="P-2"
    )
    order = link._create_ok(
        client,
        manager,
        lines=[outbound._line(pallet_no="P-2", requested_quantity="7")],
        daily_need_ids=[need_id],
    )
    order_id = order["order_id"]
    photo = outbound._upload_ok(client, manager, order_id)
    confirmed = outbound._confirm_ok(
        client,
        manager,
        order_id,
        order["lines"][0]["line_id"],
        photos=[photo["photo_id"]],
        mode="PALLET",
    )
    assert confirmed["status"] == "COMPLETED"
    assert confirmed["daily_need_count"] == 1
    need_before = link._need_detail(client, manager, need_id)
    assert need_before["outbound_order_id"] == order_id
    before_summary = summary._summary(client, manager)
    assert before_summary["approved_outbound_progress"]["COMPLETED_NOT_LOADED"] == 1
    assert before_summary["approved_outbound_progress"]["UNLINKED"] == 0
    need_tables = (
        "shipyard_prewarehouse_daily_needs",
        "shipyard_prewarehouse_daily_need_assignments",
        "shipyard_prewarehouse_daily_need_applications",
        "shipyard_prewarehouse_daily_need_application_assignments",
        "shipyard_prewarehouse_daily_need_history",
    )
    before_digests = {table: _table_digest(table) for table in need_tables}
    before_links = _count(LINK_TABLE)
    response = _withdraw(client, manager, order_id, _body(targets=[]))
    assert response.status_code == 201, response.get_json()
    body = response.get_json()
    assert body["withdrawal"]["released_daily_need_ids"] == [need_id]
    assert body["daily_needs"] == [
        {
            "id": need_id,
            "ship_no": "H-OUT",
            "pallet_no": "P-2",
            "application_status": "APPROVED",
        }
    ]
    assert body["daily_need_count"] == 1
    assert _count(LINK_TABLE) == before_links - 1
    for table, digest in before_digests.items():
        assert _table_digest(table) == digest, table
    need_after = link._need_detail(client, manager, need_id)
    assert link._link_fields(need_after) == (None, None, None, None)
    assert need_after["application_status"] == "APPROVED"
    assert need_after["completed_at"] == need_before["completed_at"]
    after_summary = summary._summary(client, manager)
    assert after_summary["approved_outbound_progress"]["UNLINKED"] == 1
    assert after_summary["approved_outbound_progress"]["COMPLETED_NOT_LOADED"] == 0
    assert after_summary["total"] == before_summary["total"]

    replacement = link._create_ok(
        client,
        manager,
        lines=[outbound._line(pallet_no="P-2", requested_quantity="7")],
        daily_need_ids=[need_id],
    )
    assert replacement["order_id"] != order_id
    assert replacement["daily_need_count"] == 1
    new_need = link._need_detail(client, manager, need_id)
    assert link._link_fields(new_need) == (
        replacement["order_id"],
        "PENDING",
        "NOT_LOADED",
        None,
    )
    re_summary = summary._summary(client, manager)
    assert re_summary["approved_outbound_progress"]["UNLINKED"] == 0
    assert re_summary["approved_outbound_progress"]["PENDING"] == 1
    old_order = _detail(client, manager, order_id)
    assert old_order["daily_needs"] == body["daily_needs"]
    assert old_order["daily_need_count"] == 1
    assert old_order["withdrawal"]["released_daily_need_ids"] == [need_id]
    for table, digest in before_digests.items():
        assert _table_digest(table) == digest, table


def test_withdraw_is_blocked_after_signed_and_by_withdrawn_order_writes(
    client, auth_headers
):
    outbound._seed_standard_stock(client, auth_headers)
    order = _completed(client, auth_headers, pallet="P-2", requested="7")
    order_id = order["order_id"]
    loaded = loading._load(
        client, auth_headers, order_id, {"client_request_id": _key("load")}
    )
    assert loaded.status_code == 201, loaded.get_json()
    for cfg in logistics.STAGES:
        confirmed = logistics._confirm(
            client, auth_headers, order_id, cfg, logistics._payload(cfg, _key(cfg["stage"]))
        )
        assert confirmed.status_code == 201, confirmed.get_json()
    signed = _detail(client, auth_headers, order_id)
    counts = {
        HEADER_TABLE: _count(HEADER_TABLE),
        ITEM_TABLE: _count(ITEM_TABLE),
        "audit": _count("audit_log"),
        "outbound": _count("shipyard_prewarehouse_outbound_orders"),
    }
    for payload in (_body(), {"client_request_id": "only-key"}, {"reason": "only-reason"}):
        blocked = _withdraw(client, auth_headers, order_id, payload)
        _expect_conflict(blocked, "SIGNED_IS_FINAL")
    assert _detail(client, auth_headers, order_id) == signed
    assert _count(HEADER_TABLE) == counts[HEADER_TABLE]
    assert _count(ITEM_TABLE) == counts[ITEM_TABLE]
    assert _count("audit_log") == counts["audit"]

    pending = outbound._create_ok(
        client,
        auth_headers,
        lines=[outbound._line(pallet_no="P-NOT-CONFIRMED", requested_quantity="1")],
    )
    pending_blocked = _withdraw(
        client, auth_headers, pending["order_id"], _body()
    )
    _expect_conflict(pending_blocked, "NOTHING_TO_WITHDRAW")
    assert _header_count(pending["order_id"]) == 0


def test_withdraw_allows_historical_voided_signed_rows(client, auth_headers):
    outbound._seed_standard_stock(client, auth_headers)
    order = _completed(client, auth_headers, pallet="P-2", requested="7")
    order_id = order["order_id"]
    loaded = loading._load(
        client, auth_headers, order_id, {"client_request_id": _key("load")}
    )
    assert loaded.status_code == 201, loaded.get_json()
    for cfg in logistics.STAGES:
        confirmed = logistics._confirm(
            client, auth_headers, order_id, cfg, logistics._payload(cfg, _key(cfg["stage"]))
        )
        assert confirmed.status_code == 201, confirmed.get_json()
    # Simulate a legacy row voided before B209 made SIGNED final.
    drawing._sql_exec(
        f"""
        UPDATE {logistics.LOGISTICS_TABLE}
           SET voided_by = 'legacy-operator',
               voided_at = clock_timestamp(),
               void_reason = '历史封口前作废'
         WHERE order_id = %s AND stage = 'SIGNED' AND voided_at IS NULL
        """,
        (order_id,),
    )
    before = _detail(client, auth_headers, order_id)
    assert before["signoff_status"] == "NOT_SIGNED"
    assert before["logistics_status"] == "HANDED_OVER"
    assert len(before["signoff_history"]) == 1
    response = _withdraw(client, auth_headers, order_id, _body())
    assert response.status_code == 201, response.get_json()
    body = response.get_json()
    assert body["withdrawn"] is True
    assert body["signoff_history"] == before["signoff_history"]
    assert body["handover_history"] == before["handover_history"]
    assert body["logistics_status"] == "HANDED_OVER"


def test_withdrawn_order_blocks_every_later_write_without_side_effects(
    client, auth_headers, manager
):
    outbound._seed_standard_stock(client, auth_headers)
    order = _completed(client, auth_headers, pallet="P-2", requested="7")
    order_id = order["order_id"]
    loaded = loading._load(
        client, auth_headers, order_id, {"client_request_id": _key("load")}
    )
    assert loaded.status_code == 201, loaded.get_json()
    for stage in ("SHIPPED",):
        cfg = logistics.STAGE_BY_NAME[stage]
        confirmed = logistics._confirm(
            client, auth_headers, order_id, cfg, logistics._payload(cfg, _key(stage))
        )
        assert confirmed.status_code == 201, confirmed.get_json()
    executed = _withdraw(client, auth_headers, order_id, _body())
    assert executed.status_code == 201, executed.get_json()
    photo = outbound._upload_ok(client, auth_headers, order_id)
    # Label photo upload is not a logistics write and remains allowed; it does
    # not change order logistics or withdrawn state.
    assert _detail(client, auth_headers, order_id)["withdrawn"] is True
    withdrawn = _detail(client, auth_headers, order_id)
    counts = {
        table: _count(table)
        for table in (
            HEADER_TABLE,
            ITEM_TABLE,
            "shipyard_prewarehouse_outbound_orders",
            "shipyard_prewarehouse_outbound_order_lines",
            "shipyard_prewarehouse_outbound_confirmations",
            "shipyard_prewarehouse_outbound_allocations",
            "shipyard_prewarehouse_outbound_loading_confirmations",
            "shipyard_prewarehouse_outbound_logistics_confirmations",
            "audit_log",
        )
    }
    counts = {
        **counts,
        "shipyard_prewarehouse_outbound_label_photos": _count(
            "shipyard_prewarehouse_outbound_label_photos"
        ),
    }

    line_id = order["lines"][0]["line_id"]
    cases = [
        (
            "confirm",
            lambda: outbound._confirm(
                client,
                auth_headers,
                order_id,
                line_id,
                photos=[photo["photo_id"]],
                mode="PALLET",
            ),
        ),
        ("load", lambda: loading._load(client, auth_headers, order_id, {"client_request_id": _key("blocked-load")})),
        ("unload", lambda: loading._unload(client, auth_headers, order_id, {"reason": "撤回后不能撤销装车"})),
        ("shipment", lambda: logistics._confirm(client, auth_headers, order_id, logistics.STAGE_BY_NAME["SHIPPED"], logistics._payload(logistics.STAGE_BY_NAME["SHIPPED"], _key("blocked-ship")))),
        ("handover", lambda: logistics._confirm(client, auth_headers, order_id, logistics.STAGE_BY_NAME["HANDED_OVER"], logistics._payload(logistics.STAGE_BY_NAME["HANDED_OVER"], _key("blocked-handover")))),
        ("signoff", lambda: logistics._confirm(client, auth_headers, order_id, logistics.STAGE_BY_NAME["SIGNED"], logistics._payload(logistics.STAGE_BY_NAME["SIGNED"], _key("blocked-sign")))),
        ("shipment_void", lambda: logistics._void(client, auth_headers, order_id, logistics.STAGE_BY_NAME["SHIPPED"], {"reason": "撤回后不能作废"})),
        ("handover_void", lambda: logistics._void(client, auth_headers, order_id, logistics.STAGE_BY_NAME["HANDED_OVER"], {"reason": "撤回后不能作废"})),
        ("signoff_void", lambda: logistics._void(client, auth_headers, order_id, logistics.STAGE_BY_NAME["SIGNED"], {"reason": "撤回后不能作废"})),
    ]
    for name, action in cases:
        response = action()
        body = _expect_conflict(response, "ORDER_WITHDRAWN")
        assert _detail(client, auth_headers, order_id) == withdrawn, name
        assert _audit_count() == 1, name
        for table, count in counts.items():
            assert _count(table) == count, (name, table)
    # Invalid bodies are also rejected by the withdrawn guard, not by 422.
    for name, action in (
        ("load_invalid", lambda: loading._load(client, auth_headers, order_id, {})),
        ("shipment_invalid", lambda: logistics._confirm(client, auth_headers, order_id, logistics.STAGE_BY_NAME["SHIPPED"], {})),
        ("unload_invalid", lambda: loading._unload(client, auth_headers, order_id, {})),
        ("signoff_void_invalid", lambda: logistics._void(client, auth_headers, order_id, logistics.STAGE_BY_NAME["SIGNED"], {})),
        ("confirm_invalid", lambda: outbound._confirm(client, auth_headers, order_id, line_id, photos=[], mode="SPEC")),
    ):
        response = action()
        _expect_conflict(response, "ORDER_WITHDRAWN")
        assert _audit_count() == 1, name
    _expect_conflict(
        _withdraw(client, auth_headers, order_id, _body()), "ALREADY_WITHDRAWN"
    )


def test_withdraw_idempotency_replay_key_reuse_and_missing_targets(
    client, auth_headers
):
    outbound._seed_standard_stock(client, auth_headers)
    order = _completed(client, auth_headers, pallet="P-2", requested="7")
    order_id = order["order_id"]
    key = _key("idempotent")
    first = _withdraw(client, auth_headers, order_id, _body(key))
    assert first.status_code == 201, first.get_json()
    first_body = first.get_json()
    counts = {
        HEADER_TABLE: _count(HEADER_TABLE),
        ITEM_TABLE: _count(ITEM_TABLE),
        "audit": _audit_count(),
        "confirmations": _count("shipyard_prewarehouse_outbound_confirmations"),
    }
    replay = _withdraw(client, auth_headers, order_id, _body(key))
    assert replay.status_code == 200, replay.get_json()
    assert replay.get_json() == first_body
    assert _audit_count() == counts["audit"]
    assert _count(HEADER_TABLE) == counts[HEADER_TABLE]
    assert _count(ITEM_TABLE) == counts[ITEM_TABLE]
    reused = _withdraw(
        client, auth_headers, order_id, _body(key, reason="不同原因")
    )
    _expect_conflict(reused, "IDEMPOTENCY_KEY_REUSED")
    again = _withdraw(client, auth_headers, order_id, _body())
    _expect_conflict(again, "ALREADY_WITHDRAWN")
    invalid_after = _withdraw(client, auth_headers, order_id, {"reason": "x"})
    _expect_conflict(invalid_after, "ALREADY_WITHDRAWN")
    assert _audit_count() == counts["audit"]

    other = _completed(client, auth_headers, pallet="P-1", requested="5")
    other_id = other["order_id"]
    p1 = _obj(client, auth_headers, pallet_no="P-1")
    used_on_other = _withdraw(
        client,
        auth_headers,
        other_id,
        _body(
            key,
            targets=[
                {"object_id": p1["object_id"], "to_location": "LOC-OTHER"}
            ],
        ),
    )
    _expect_conflict(used_on_other, "IDEMPOTENCY_KEY_REUSED")
    assert _header_count(other_id) == 0
    assert _detail(client, auth_headers, other_id)["withdrawn"] is False


def test_withdraw_permissions_warehouse_scope_and_unknown_order(
    client, auth_headers, app
):
    outbound._seed_standard_stock(client, auth_headers)
    order = _completed(client, auth_headers, pallet="P-2", requested="7")
    order_id = order["order_id"]
    foreign_order = outbound._create_ok(
        client,
        auth_headers,
        warehouse_id=2,
        lines=[outbound._line(ship_no="H-2", pallet_no="P-2", requested_quantity="1")],
    )
    outbound_user = drawing._create_role_user(
        client,
        auth_headers,
        role="OUTBOUND",
        page_keys=["shipyard-outbound"],
        warehouse_ids=[1],
    )
    viewer = drawing._create_role_user(
        client, auth_headers, role="VIEWER", page_keys=["shipyard-outbound"], warehouse_ids=[1]
    )
    receiver = drawing._create_role_user(
        client, auth_headers, role="RECEIVER", page_keys=["shipyard-outbound"], warehouse_ids=[1]
    )
    no_page = drawing._create_role_user(
        client, auth_headers, role="SHIPYARD_MANAGER", page_keys=[], warehouse_ids=[1]
    )
    wrong_page = drawing._create_role_user(
        client, auth_headers, role="SHIPYARD_MANAGER", page_keys=["dashboard"], warehouse_ids=[1]
    )
    foreign_role = drawing._create_role_user(
        client, auth_headers, role="OUTBOUND", page_keys=["shipyard-outbound"], warehouse_ids=[2]
    )
    anonymous = app.test_client().post(
        f"{ORDERS_URL}/{order_id}/withdraw", json=_body()
    )
    assert anonymous.status_code == 401
    for blocked in (viewer, receiver):
        denied = _withdraw(client, blocked, order_id, _body())
        assert denied.status_code == 403, denied.get_json()
        assert denied.get_json()["error"] == "role_forbidden"
    for blocked in (no_page, wrong_page):
        denied = _withdraw(client, blocked, order_id, _body())
        assert denied.status_code == 403, denied.get_json()
    missing = "00000000-0000-0000-0000-000000000000"
    for headers in (auth_headers, foreign_role):
        denied = _withdraw(client, headers, missing, _body())
        assert denied.status_code == 404, denied.get_json()
        assert denied.get_json()["error"] == "prewarehouse_outbound_not_found"
    foreign_denied = _withdraw(client, foreign_role, order_id, _body())
    assert foreign_denied.status_code == 404, foreign_denied.get_json()
    assert foreign_denied.get_json()["error"] == "prewarehouse_outbound_not_found"
    foreign_order_denied = _withdraw(client, outbound_user, foreign_order["order_id"], _body())
    assert foreign_order_denied.status_code == 404, foreign_order_denied.get_json()
    assert _header_count(order_id) == 0
    allowed = _withdraw(client, outbound_user, order_id, _body())
    assert allowed.status_code == 201, allowed.get_json()
    assert allowed.get_json()["withdrawal"]["withdrawn_by"] != "admin"


def test_withdraw_audit_failure_rolls_back_header_items_and_links(
    client, auth_headers, manager, monkeypatch
):
    outbound._seed_standard_stock(client, auth_headers)
    need_id = link._approved_need(
        client, manager, ship_no="H-OUT", pallet_no="P-2"
    )
    order = link._create_ok(
        client,
        manager,
        lines=[outbound._line(pallet_no="P-2", requested_quantity="7")],
        daily_need_ids=[need_id],
    )
    order_id = order["order_id"]
    photo = outbound._upload_ok(client, manager, order_id)
    outbound._confirm_ok(
        client,
        manager,
        order_id,
        order["lines"][0]["line_id"],
        photos=[photo["photo_id"]],
        mode="PALLET",
    )
    before = _detail(client, manager, order_id)
    before_need = link._need_detail(client, manager, need_id)
    counts = {
        HEADER_TABLE: _count(HEADER_TABLE),
        ITEM_TABLE: _count(ITEM_TABLE),
        "audit": _audit_count(),
        "links": _count(LINK_TABLE),
    }

    def fail_audit(*args, **kwargs):
        raise RuntimeError("B212 synthetic audit failure")

    monkeypatch.setattr(outbound_service, "write_audit_log", fail_audit)
    with pytest.raises(RuntimeError, match="B212 synthetic audit failure"):
        _withdraw(client, manager, order_id, _body())
    assert _detail(client, manager, order_id) == before
    assert link._need_detail(client, manager, need_id) == before_need
    assert _count(HEADER_TABLE) == counts[HEADER_TABLE]
    assert _count(ITEM_TABLE) == counts[ITEM_TABLE]
    assert _audit_count() == counts["audit"]
    assert _count(LINK_TABLE) == counts["links"]


def _insert_committed_withdrawable_order(connection, *, warehouse_id=1):
    token = uuid.uuid4().hex[:10]
    ship_no = f"H-B212-{token}"
    pallet_no = f"P-B212-{token}"
    with connection.cursor() as cursor:
        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_outbound_orders
                (warehouse_id, source_document_no, status, created_by)
            VALUES (%s, %s, 'PARTIAL', 'admin')
            RETURNING order_id
            """,
            (warehouse_id, f"B212-concurrent-{token}"),
        )
        order_id = str(cursor.fetchone()[0])
        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_outbound_order_lines
                (order_id, warehouse_id, line_no, ship_no, pallet_no,
                 material_spec, requested_quantity, fulfilled_quantity,
                 status)
            VALUES (%s::uuid, %s, 1, %s, %s, %s, 3, 2, 'PARTIAL')
            RETURNING line_id
            """,
            (order_id, warehouse_id, ship_no, pallet_no, "并发规格"),
        )
        line_id = str(cursor.fetchone()[0])
        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_outbound_confirmations
                (order_id, line_id, warehouse_id, client_request_id,
                 request_fingerprint, mode, created_by)
            VALUES (%s::uuid, %s::uuid, %s, %s, %s, 'PALLET', 'admin')
            RETURNING record_id
            """,
            (
                order_id,
                line_id,
                warehouse_id,
                f"B212-concurrent-conf-{token}",
                "a" * 64,
            ),
        )
        record_id = str(cursor.fetchone()[0])
        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_outbound_allocations
                (record_id, order_id, line_id, warehouse_id, object_type,
                 ship_no, pallet_no, delivery_note_no, material_spec,
                 quantity, source_locations)
            VALUES (%s::uuid, %s::uuid, %s::uuid, %s, 'PALLET',
                    %s, %s, NULL, %s, 2,
                    '["LOC-CONCURRENT"]'::jsonb)
            """,
            (
                record_id,
                order_id,
                line_id,
                warehouse_id,
                ship_no,
                pallet_no,
                "并发规格",
            ),
        )
        return order_id


def _cleanup_committed_orders(order_ids):
    if not order_ids:
        return
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    try:
        with connection.cursor() as cursor:
            # Both tables are append-only for DML; TRUNCATE is the test-only
            # cleanup hatch already used for the B207 append-only ledger.
            cursor.execute(f"TRUNCATE TABLE {ITEM_TABLE}, {HEADER_TABLE}")
            cursor.execute(
                f"DELETE FROM {ALLOCATION_TABLE} WHERE order_id = ANY(%s::uuid[])",
                (list(order_ids),),
            )
            cursor.execute(
                "DELETE FROM shipyard_prewarehouse_outbound_confirmations "
                "WHERE order_id = ANY(%s::uuid[])",
                (list(order_ids),),
            )
            cursor.execute(
                "DELETE FROM shipyard_prewarehouse_outbound_order_lines "
                "WHERE order_id = ANY(%s::uuid[])",
                (list(order_ids),),
            )
            cursor.execute(
                "DELETE FROM shipyard_prewarehouse_outbound_orders "
                "WHERE order_id = ANY(%s::uuid[])",
                (list(order_ids),),
            )
    finally:
        connection.close()


def _direct_scalar(sql, params=None):
    return loading._direct_scalar(sql, params)


def _withdraw_service_action(order_id, key):
    def action(session):
        return outbound_service.withdraw_prewarehouse_outbound_order(
            session,
            order_id=order_id,
            payload={"client_request_id": key, "reason": "并发撤回"},
            withdrawn_by="admin",
        )

    return action


def test_concurrent_withdraw_same_key_replays_once():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    order_ids = []
    try:
        order_id = _insert_committed_withdrawable_order(connection)
        order_ids.append(order_id)
        key = _key("concurrent-same")
        results, conflicts = loading._run_concurrently(
            [
                _withdraw_service_action(order_id, key),
                _withdraw_service_action(order_id, key),
            ]
        )
        assert conflicts == []
        assert len(results) == 2
        assert sorted(created for _detail_value, created in results) == [
            False,
            True,
        ]
        assert _direct_scalar(
            f"SELECT COUNT(*) FROM {HEADER_TABLE} WHERE order_id = %s",
            (order_id,),
        ) == 1
        audit_count = _direct_scalar(
            "SELECT COUNT(*) FROM audit_log WHERE action_type = %s "
            "AND details->>'order_id' = %s",
            (WITHDRAW_ACTION, order_id),
        )
        assert audit_count == 1
    finally:
        _cleanup_committed_orders(order_ids)
        connection.close()


def test_concurrent_withdraw_different_keys_only_one_succeeds():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    order_ids = []
    try:
        order_id = _insert_committed_withdrawable_order(connection)
        order_ids.append(order_id)
        results, conflicts = loading._run_concurrently(
            [
                _withdraw_service_action(order_id, _key("concurrent-a")),
                _withdraw_service_action(order_id, _key("concurrent-b")),
            ]
        )
        assert len(results) == 1
        assert len(conflicts) == 1
        assert conflicts[0].details["reason"] == "ALREADY_WITHDRAWN"
        assert _direct_scalar(
            f"SELECT COUNT(*) FROM {HEADER_TABLE} WHERE order_id = %s",
            (order_id,),
        ) == 1
        assert _direct_scalar(
            f"SELECT COUNT(*) FROM {ITEM_TABLE} i JOIN {HEADER_TABLE} h "
            "ON h.withdrawal_id = i.withdrawal_id WHERE h.order_id = %s",
            (order_id,),
        ) == 1
    finally:
        _cleanup_committed_orders(order_ids)
        connection.close()


def test_concurrent_same_key_different_orders_one_key_reuse():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    order_ids = []
    try:
        first_id = _insert_committed_withdrawable_order(connection)
        second_id = _insert_committed_withdrawable_order(connection)
        order_ids.extend([first_id, second_id])
        key = _key("concurrent-cross-order")
        results, conflicts = loading._run_concurrently(
            [
                _withdraw_service_action(first_id, key),
                _withdraw_service_action(second_id, key),
            ]
        )
        assert len(results) == 1
        assert len(conflicts) == 1
        assert conflicts[0].details["reason"] == "IDEMPOTENCY_KEY_REUSED"
        assert _direct_scalar(
            f"SELECT COUNT(*) FROM {HEADER_TABLE} "
            "WHERE client_request_id = %s AND warehouse_id = 1",
            (key,),
        ) == 1
    finally:
        _cleanup_committed_orders(order_ids)
        connection.close()

"""B197: daily-need <-> outbound link, origin type and derived signoff time."""

from __future__ import annotations

import os
import uuid
from datetime import datetime, timedelta
from pathlib import Path

import psycopg2
import pytest

from services.shipyard import prewarehouse_outbound_service as outbound_service
from tests.shipyard import test_prewarehouse_daily_needs as daily
from tests.shipyard import test_prewarehouse_drawing_counting as drawing
from tests.shipyard import test_prewarehouse_outbound as outbound
from tests.shipyard import test_prewarehouse_outbound_loading as loading


ROOT = Path(__file__).resolve().parents[3]
MIGRATION_131 = (
    ROOT
    / "db"
    / "migrations"
    / "131_shipyard_prewarehouse_daily_need_outbound_links.sql"
)
ORDERS_URL = outbound.ORDERS_URL
NEEDS_URL = daily.NEEDS
LINKS_TABLE = "shipyard_prewarehouse_daily_need_outbound_links"
ORDERS_TABLE = "shipyard_prewarehouse_outbound_orders"
LINES_TABLE = "shipyard_prewarehouse_outbound_order_lines"
ORDER_ACTION = "SHIPYARD_PREWAREHOUSE_OUTBOUND_ORDER_CREATED"
OMIT = object()
LINK_FIELD_NAMES = frozenset(
    {
        "outbound_order_id",
        "outbound_order_status",
        "outbound_logistics_status",
        "outbound_signed_at",
    }
)


def _apply_migration_131():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    try:
        with connection.cursor() as cursor:
            cursor.execute(MIGRATION_131.read_text(encoding="utf-8"))
    finally:
        connection.close()


if MIGRATION_131.is_file():
    _apply_migration_131()


@pytest.fixture(scope="module", autouse=True)
def _link_schema():
    if MIGRATION_131.is_file():
        _apply_migration_131()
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


def _approved_need(
    client,
    headers,
    *,
    ship_no="H-OUT",
    pallet_no="P-1",
    warehouse_id=1,
):
    created = daily._new_need(
        client,
        headers,
        warehouse_id=warehouse_id,
        ship_no=ship_no,
        pallet_no=pallet_no,
    )
    need_id = created["id"]
    resource_id, worker_id = daily._pair(
        client, headers, uuid.uuid4().hex[:8], warehouse_id=warehouse_id
    )
    daily._assign_ok(client, headers, need_id, [(resource_id, worker_id)])
    submitted = daily._submit(client, headers, need_id)
    assert submitted.status_code == 200, submitted.get_json()
    approved = daily._approve(client, headers, need_id)
    assert approved.status_code == 200, approved.get_json()
    return need_id


def _pending_need(client, headers, *, ship_no="H-OUT", pallet_no="P-1"):
    created = daily._new_need(
        client, headers, ship_no=ship_no, pallet_no=pallet_no
    )
    need_id = created["id"]
    resource_id, worker_id = daily._pair(
        client, headers, uuid.uuid4().hex[:8]
    )
    daily._assign_ok(client, headers, need_id, [(resource_id, worker_id)])
    submitted = daily._submit(client, headers, need_id)
    assert submitted.status_code == 200, submitted.get_json()
    return need_id


def _order_body(
    *,
    lines=None,
    warehouse_id=1,
    source_document_no=None,
    daily_need_ids=OMIT,
):
    body = {
        "warehouse_id": warehouse_id,
        "lines": [outbound._line()] if lines is None else lines,
    }
    if source_document_no is not None:
        body["source_document_no"] = source_document_no
    if daily_need_ids is not OMIT:
        body["daily_need_ids"] = daily_need_ids
    return body


def _post_order(client, headers, **kwargs):
    return client.post(
        ORDERS_URL, json=_order_body(**kwargs), headers=headers
    )


def _create_ok(client, headers, **kwargs):
    response = _post_order(client, headers, **kwargs)
    assert response.status_code == 201, response.get_json()
    return response.get_json()


def _list_orders(client, headers, **query):
    query.setdefault("warehouse_id", 1)
    response = client.get(ORDERS_URL, query_string=query, headers=headers)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _order_by_id(client, headers, order_id):
    return next(
        item
        for item in _list_orders(client, headers, limit=200)["orders"]
        if item["order_id"] == order_id
    )


def _order_detail(client, headers, order_id):
    response = client.get(f"{ORDERS_URL}/{order_id}", headers=headers)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _need_detail(client, headers, need_id):
    response = client.get(f"{NEEDS_URL}/{need_id}", headers=headers)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _need_list(client, headers, **query):
    query.setdefault("warehouse_id", 1)
    response = client.get(NEEDS_URL, query_string=query, headers=headers)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _link_fields(detail):
    return (
        detail["outbound_order_id"],
        detail["outbound_order_status"],
        detail["outbound_logistics_status"],
        detail["outbound_signed_at"],
    )


def _counts():
    return {
        table: drawing._count(table)
        for table in (ORDERS_TABLE, LINES_TABLE, LINKS_TABLE)
    }


def _expect_invalid(response, field):
    assert response.status_code == 422, response.get_json()
    body = response.get_json()
    assert body["error"] == "prewarehouse_outbound_invalid", body
    assert body["field"] == field, body
    return body


def _expect_conflict(response, reason):
    assert response.status_code == 409, response.get_json()
    body = response.get_json()
    assert body["error"] == "prewarehouse_outbound_conflict", body
    assert body["reason"] == reason, body
    return body


def _table_digest(table):
    return drawing._sql_one(
        'SELECT md5(coalesce(string_agg(t::text, chr(10) ORDER BY t::text), \'\')) '
        f'FROM "{table}" t'
    )[0]


def _invariant_digests():
    return {
        table: _table_digest(table)
        for table in (
            "inventory",
            "shipyard_stock_ledger",
            "shipyard_outbound_orders",
            "shipyard_outbound_order_lines",
            "shipyard_outbound_tasks",
            "shipyard_outbound_confirmations",
        )
    }


def test_migration_131_is_repeatable_and_enforces_origin_and_same_warehouse_links():
    _apply_migration_131()
    _apply_migration_131()

    column = drawing._sql_one(
        """
        SELECT is_nullable, column_default
          FROM information_schema.columns
         WHERE table_name = %s AND column_name = 'origin_type'
        """,
        (ORDERS_TABLE,),
    )
    assert column is not None
    assert column[0] == "NO"
    assert "PICKUP" in column[1]

    order_constraints = {
        row[0]
        for row in drawing._sql_all(
            "SELECT conname FROM pg_constraint WHERE conrelid = %s::regclass",
            (ORDERS_TABLE,),
        )
    }
    assert "ck_spwout_order_origin_type" in order_constraints
    daily_constraints = {
        row[0]
        for row in drawing._sql_all(
            "SELECT conname FROM pg_constraint WHERE conrelid = %s::regclass",
            ("shipyard_prewarehouse_daily_needs",),
        )
    }
    assert "uq_spwdn_need_scope" in daily_constraints
    link_constraints = {
        row[0]
        for row in drawing._sql_all(
            "SELECT conname FROM pg_constraint WHERE conrelid = %s::regclass",
            (LINKS_TABLE,),
        )
    }
    assert {
        "pk_spwdn_outbound_link",
        "fk_spwdn_outbound_link_need_scope",
        "fk_spwdn_outbound_link_order_scope",
        "ck_spwdn_outbound_link_creator",
    } <= link_constraints
    references = dict(
        drawing._sql_all(
            """
            SELECT conname, confrelid::regclass::text
              FROM pg_constraint
             WHERE conrelid = %s::regclass AND contype = 'f'
            """,
            (LINKS_TABLE,),
        )
    )
    assert references["fk_spwdn_outbound_link_need_scope"].endswith(
        "shipyard_prewarehouse_daily_needs"
    )
    assert references["fk_spwdn_outbound_link_order_scope"].endswith(
        ORDERS_TABLE
    )
    indexes = {
        row[0]
        for row in drawing._sql_all(
            "SELECT indexname FROM pg_indexes WHERE tablename IN (%s, %s)",
            (ORDERS_TABLE, LINKS_TABLE),
        )
    }
    assert {
        "ix_spwout_order_warehouse_origin_page",
        "ix_spwdn_outbound_link_order",
        "ix_spwdn_outbound_link_warehouse_created",
    } <= indexes

    # Stay inside the per-test transaction and recover from intentional SQL
    # errors with savepoints (the transaction is rolled back by conftest).
    connection = drawing.get_raw_connection()
    cursor = connection.cursor()
    try:
        cursor.execute("SAVEPOINT sp131_bad_origin")
        with pytest.raises(psycopg2.Error):
            cursor.execute(
                f"INSERT INTO {ORDERS_TABLE} (warehouse_id, origin_type, created_by) "
                "VALUES (1, 'OTHER', 'admin')"
            )
        cursor.execute("ROLLBACK TO SAVEPOINT sp131_bad_origin")

        cursor.execute(
            f"INSERT INTO {ORDERS_TABLE} (warehouse_id, created_by) "
            "VALUES (1, 'admin') RETURNING order_id, origin_type"
        )
        order_id, origin_type = cursor.fetchone()
        assert origin_type == "PICKUP"
        cursor.execute(
            f"UPDATE {ORDERS_TABLE} SET origin_type = 'DAILY_DELIVERY' "
            "WHERE order_id = %s RETURNING origin_type",
            (order_id,),
        )
        assert cursor.fetchone()[0] == "DAILY_DELIVERY"

        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_daily_needs
                (warehouse_id, ship_no, pallet_no, created_by, updated_by)
            VALUES (1, 'H-MIG', 'P-MIG', 'admin', 'admin')
            RETURNING need_id
            """
        )
        need_id = cursor.fetchone()[0]
        cursor.execute(
            f"INSERT INTO {ORDERS_TABLE} (warehouse_id, created_by) "
            "VALUES (1, 'admin') RETURNING order_id"
        )
        order2 = cursor.fetchone()[0]

        cursor.execute("SAVEPOINT sp131_bad_link_scope")
        with pytest.raises(psycopg2.Error):
            cursor.execute(
                f"INSERT INTO {LINKS_TABLE} "
                "(need_id, order_id, warehouse_id, created_by) "
                "VALUES (%s, %s, 2, 'admin')",
                (need_id, order_id),
            )
        cursor.execute("ROLLBACK TO SAVEPOINT sp131_bad_link_scope")

        cursor.execute(
            f"INSERT INTO {LINKS_TABLE} "
            "(need_id, order_id, warehouse_id, created_by) "
            "VALUES (%s, %s, 1, 'admin')",
            (need_id, order_id),
        )
        cursor.execute("SAVEPOINT sp131_dup_link")
        with pytest.raises(psycopg2.errors.UniqueViolation):
            cursor.execute(
                f"INSERT INTO {LINKS_TABLE} "
                "(need_id, order_id, warehouse_id, created_by) "
                "VALUES (%s, %s, 1, 'admin')",
                (need_id, order2),
            )
        cursor.execute("ROLLBACK TO SAVEPOINT sp131_dup_link")
    finally:
        cursor.close()


def test_pickup_defaults_explicit_empty_null_and_list_filters(client, auth_headers):
    omitted = _create_ok(
        client, auth_headers, source_document_no="PICK-1"
    )
    explicit_empty = _create_ok(client, auth_headers, daily_need_ids=[])
    explicit_null = _create_ok(client, auth_headers, daily_need_ids=None)
    for order in (omitted, explicit_empty, explicit_null):
        assert order["origin_type"] == "PICKUP"
        assert order["daily_needs"] == []
        assert order["daily_need_count"] == 0
        assert order["status"] == "PENDING"
        listed = _order_by_id(client, auth_headers, order["order_id"])
        assert listed["origin_type"] == "PICKUP"
        assert listed["daily_needs"] == []
        assert listed["daily_need_count"] == 0
    assert omitted["source_document_no"] == "PICK-1"
    assert omitted["lines"][0]["requested_quantity"] == "1.0000"
    assert omitted["requested_quantity_total"] == "1.0000"
    assert drawing._count(LINKS_TABLE) == 0

    all_orders = _list_orders(client, auth_headers)
    assert all_orders["total"] == 3
    assert {item["order_id"] for item in all_orders["orders"]} == {
        omitted["order_id"],
        explicit_empty["order_id"],
        explicit_null["order_id"],
    }
    assert all(item["origin_type"] == "PICKUP" for item in all_orders["orders"])

    pickups = _list_orders(client, auth_headers, origin_type="PICKUP")
    assert pickups["total"] == 3
    daily_delivery = _list_orders(
        client, auth_headers, origin_type="DAILY_DELIVERY"
    )
    assert daily_delivery == {
        "warehouse_id": 1,
        "orders": [],
        "total": 0,
        "limit": 50,
        "offset": 0,
    }
    combined = _list_orders(
        client, auth_headers, origin_type="PICKUP", status="PENDING"
    )
    assert combined["total"] == 3
    completed = _list_orders(
        client, auth_headers, origin_type="PICKUP", status="COMPLETED"
    )
    assert completed["total"] == 0
    page = _list_orders(
        client, auth_headers, origin_type="PICKUP", limit=1, offset=1
    )
    assert page["total"] == 3
    assert len(page["orders"]) == 1
    assert page["limit"] == 1 and page["offset"] == 1

    for bad in ("UNKNOWN", "pickup", "DAILY", "xx"):
        response = client.get(
            ORDERS_URL,
            query_string={"warehouse_id": 1, "origin_type": bad},
            headers=auth_headers,
        )
        _expect_invalid(response, "origin_type")
    # Existing status validation stays untouched.
    bad_status = client.get(
        ORDERS_URL,
        query_string={"warehouse_id": 1, "status": "NOPE"},
        headers=auth_headers,
    )
    assert bad_status.status_code == 400
    assert bad_status.get_json()["error"] == "prewarehouse_outbound_request_invalid"

    latest_audit = drawing._sql_one(
        """
        SELECT details FROM audit_log
         WHERE action_type = %s AND details->>'order_id' = %s
         ORDER BY log_id DESC LIMIT 1
        """,
        (ORDER_ACTION, omitted["order_id"]),
    )
    assert latest_audit is not None
    assert latest_audit[0]["origin_type"] == "PICKUP"
    assert latest_audit[0]["daily_need_ids"] == []


def test_daily_delivery_single_and_multi_needs_links_and_derived_reads(
    client, auth_headers, manager
):
    need_a = _approved_need(client, manager, pallet_no="P-1")
    need_b = _approved_need(client, manager, pallet_no="P-2")
    need_c = _approved_need(client, manager, pallet_no="P-3")
    need_unlinked = _approved_need(client, manager, pallet_no="P-4")
    before_a = _need_detail(client, manager, need_a)
    need_list_before = _need_list(client, manager, limit=200)
    assert need_list_before["total"] == 4

    single = _create_ok(
        client,
        manager,
        lines=[outbound._line(pallet_no="P-1")],
        daily_need_ids=[need_a],
        source_document_no="DN-197-A",
    )
    assert single["origin_type"] == "DAILY_DELIVERY"
    assert single["daily_need_count"] == 1
    assert single["daily_needs"] == [
        {
            "id": need_a,
            "ship_no": "H-OUT",
            "pallet_no": "P-1",
            "application_status": "APPROVED",
        }
    ]
    listed_single = _order_by_id(client, manager, single["order_id"])
    assert listed_single["origin_type"] == "DAILY_DELIVERY"
    assert listed_single["daily_needs"] == single["daily_needs"]
    assert listed_single["daily_need_count"] == 1

    multi = _create_ok(
        client,
        manager,
        lines=[
            outbound._line(pallet_no="P-2"),
            outbound._line(pallet_no="P-3"),
        ],
        daily_need_ids=[need_b, need_c],
    )
    assert multi["origin_type"] == "DAILY_DELIVERY"
    assert multi["daily_need_count"] == 2
    assert {item["id"] for item in multi["daily_needs"]} == {
        need_b,
        need_c,
    }
    assert {
        (item["ship_no"], item["pallet_no"], item["application_status"])
        for item in multi["daily_needs"]
    } == {
        ("H-OUT", "P-2", "APPROVED"),
        ("H-OUT", "P-3", "APPROVED"),
    }
    listed_multi = _order_by_id(client, manager, multi["order_id"])
    assert listed_multi["daily_needs"] == multi["daily_needs"]
    assert listed_multi["daily_need_count"] == 2

    audit = drawing._sql_one(
        """
        SELECT details FROM audit_log
         WHERE action_type = %s AND details->>'order_id' = %s
         ORDER BY log_id DESC LIMIT 1
        """,
        (ORDER_ACTION, single["order_id"]),
    )
    assert audit is not None
    assert audit[0]["origin_type"] == "DAILY_DELIVERY"
    assert audit[0]["daily_need_ids"] == [need_a]

    # One need can only ever link to one order.
    counts = _counts()
    reuse = _post_order(
        client,
        manager,
        lines=[outbound._line(pallet_no="P-1")],
        daily_need_ids=[need_a],
    )
    _expect_conflict(reuse, "DAILY_NEED_ALREADY_LINKED")
    assert _counts() == counts

    # Daily-need detail and list derive the four read-only link fields.
    after_a = _need_detail(client, manager, need_a)
    for key, value in before_a.items():
        if key in LINK_FIELD_NAMES:
            continue
        assert after_a[key] == value, key
    assert _link_fields(after_a) == (
        single["order_id"],
        "PENDING",
        "NOT_LOADED",
        None,
    )
    after_b = _need_detail(client, manager, need_b)
    assert _link_fields(after_b) == (
        multi["order_id"],
        "PENDING",
        "NOT_LOADED",
        None,
    )
    after_unlinked = _need_detail(client, manager, need_unlinked)
    assert _link_fields(after_unlinked) == (None, None, None, None)

    after_list = _need_list(client, manager, limit=200)
    assert after_list["total"] == 4
    by_id = {item["id"]: item for item in after_list["items"]}
    for need_id, detail in (
        (need_a, after_a),
        (need_b, after_b),
        (need_unlinked, after_unlinked),
    ):
        assert _link_fields(by_id[need_id]) == _link_fields(detail)
        assert by_id[need_id]["application_status"] == "APPROVED"
        assert "assignments" not in by_id[need_id]
        assert "applications" not in by_id[need_id]

    # Existing filters, search and pagination keep working after linking.
    filtered = _need_list(client, manager, application_status="APPROVED", limit=200)
    assert filtered["total"] == 4
    by_pallet = _need_list(client, manager, pallet_no="P-1")
    assert by_pallet["total"] == 1
    assert by_pallet["items"][0]["id"] == need_a
    assert by_pallet["items"][0]["outbound_order_id"] == single["order_id"]
    searched = _need_list(client, manager, q="h-out", limit=200)
    assert searched["total"] == 4
    page = _need_list(client, manager, limit=2, offset=0)
    assert page["total"] == 4 and len(page["items"]) == 2
    page2 = _need_list(client, manager, limit=2, offset=2)
    assert len(page2["items"]) == 2
    assert {item["id"] for item in page["items"]} | {
        item["id"] for item in page2["items"]
    } == {need_a, need_b, need_c, need_unlinked}

    # Daily-delivery filter returns only the two linked-created orders.
    filtered_orders = _list_orders(
        client, manager, origin_type="DAILY_DELIVERY"
    )
    assert filtered_orders["total"] == 2
    assert {item["order_id"] for item in filtered_orders["orders"]} == {
        single["order_id"],
        multi["order_id"],
    }


def test_create_rejects_invalid_needs_and_mismatched_lines_without_residue(
    client, auth_headers, manager
):
    draft = daily._new_need(
        client, manager, ship_no="H-OUT", pallet_no="P-DRAFT"
    )["id"]
    pending = _pending_need(client, manager, pallet_no="P-PENDING")
    rejected = _pending_need(client, manager, pallet_no="P-REJ")
    rejected_resp = daily._reject(client, manager, rejected, "资料不足")
    assert rejected_resp.status_code == 200, rejected_resp.get_json()

    good = _approved_need(client, manager, pallet_no="P-1")
    good_second = _approved_need(client, manager, pallet_no="P-5")
    good_third = _approved_need(client, manager, pallet_no="P-6")
    cross_warehouse = _approved_need(
        client, manager, warehouse_id=2, pallet_no="P-1"
    )
    unknown = str(uuid.uuid4())
    valid_first = _create_ok(
        client,
        manager,
        lines=[outbound._line(pallet_no="P-1")],
        daily_need_ids=[good],
    )
    assert valid_first["origin_type"] == "DAILY_DELIVERY"

    counts = _counts()
    audit_count = drawing._count("audit_log")

    for need_id, reason in (
        (draft, "DAILY_NEED_NOT_APPROVED"),
        (pending, "DAILY_NEED_NOT_APPROVED"),
        (rejected, "DAILY_NEED_NOT_APPROVED"),
        (good, "DAILY_NEED_ALREADY_LINKED"),
    ):
        response = _post_order(
            client,
            manager,
            lines=[outbound._line(pallet_no="P-1")],
            daily_need_ids=[need_id],
        )
        _expect_conflict(response, reason)

    cross = _post_order(
        client,
        manager,
        lines=[outbound._line(pallet_no="P-1")],
        daily_need_ids=[cross_warehouse],
    )
    cross_body = _expect_conflict(cross, "DAILY_NEED_UNAVAILABLE")
    missing = _post_order(
        client,
        manager,
        lines=[outbound._line(pallet_no="P-1")],
        daily_need_ids=[unknown],
    )
    missing_body = _expect_conflict(missing, "DAILY_NEED_UNAVAILABLE")
    assert cross_body == missing_body

    _expect_invalid(
        _post_order(
            client,
            manager,
            lines=[outbound._line(pallet_no="P-1")],
            daily_need_ids=["not-a-uuid"],
        ),
        "daily_need_ids[0]",
    )
    _expect_invalid(
        _post_order(
            client,
            manager,
            lines=[outbound._line(pallet_no="P-1")],
            daily_need_ids="not-an-array",
        ),
        "daily_need_ids",
    )
    _expect_invalid(
        _post_order(
            client,
            manager,
            lines=[outbound._line(pallet_no="P-1")],
            daily_need_ids=[123],
        ),
        "daily_need_ids[0]",
    )
    _expect_invalid(
        _post_order(
            client,
            manager,
            lines=[outbound._line(pallet_no="P-1")],
            daily_need_ids=[good_second, good_second],
        ),
        "daily_need_ids[1]",
    )

    # Every line must match a linked need and every need must have a line.
    _expect_invalid(
        _post_order(
            client,
            manager,
            lines=[
                outbound._line(pallet_no="P-5"),
                outbound._line(pallet_no="P-9"),
            ],
            daily_need_ids=[good_second],
        ),
        "lines",
    )
    _expect_invalid(
        _post_order(
            client,
            manager,
            lines=[outbound._line(pallet_no="P-5")],
            daily_need_ids=[good_second, good_third],
        ),
        "lines",
    )
    _expect_invalid(
        _post_order(
            client,
            manager,
            lines=[outbound._line(ship_no="H-OTHER", pallet_no="P-5")],
            daily_need_ids=[good_second],
        ),
        "lines",
    )
    _expect_invalid(
        _post_order(
            client,
            manager,
            lines=[outbound._line(pallet_no="P-99")],
            daily_need_ids=[good_second],
        ),
        "lines",
    )
    _expect_invalid(
        _post_order(
            client,
            manager,
            lines=[],
            daily_need_ids=[good_second],
        ),
        "lines",
    )
    _expect_invalid(
        _post_order(
            client,
            manager,
            lines=[outbound._line(pallet_no=None)],
            daily_need_ids=[good_second],
        ),
        "lines",
    )

    assert _counts() == counts
    assert drawing._count("audit_log") == audit_count
    still_unlinked = _need_detail(client, manager, good_second)
    assert _link_fields(still_unlinked) == (None, None, None, None)

    # The same needs can still be linked once by a fully matching request.
    valid_multi = _create_ok(
        client,
        manager,
        lines=[
            outbound._line(pallet_no="P-5"),
            outbound._line(pallet_no="P-6"),
        ],
        daily_need_ids=[good_second, good_third],
    )
    assert valid_multi["origin_type"] == "DAILY_DELIVERY"
    assert valid_multi["daily_need_count"] == 2
    assert _counts() == {
        ORDERS_TABLE: counts[ORDERS_TABLE] + 1,
        LINES_TABLE: counts[LINES_TABLE] + 2,
        LINKS_TABLE: counts[LINKS_TABLE] + 2,
    }


def test_linked_order_creation_rolls_back_on_audit_failure(
    client, auth_headers, manager, monkeypatch
):
    need_id = _approved_need(client, manager, pallet_no="P-1")
    counts = _counts()
    audit_count = drawing._count("audit_log")

    def fail_audit(*args, **kwargs):
        raise RuntimeError("B197 synthetic audit failure")

    monkeypatch.setattr(outbound_service, "write_audit_log", fail_audit)
    with pytest.raises(RuntimeError, match="B197 synthetic audit failure"):
        _post_order(
            client,
            manager,
            lines=[outbound._line(pallet_no="P-1")],
            daily_need_ids=[need_id],
        )
    assert _counts() == counts
    assert drawing._count("audit_log") == audit_count
    assert _link_fields(_need_detail(client, manager, need_id)) == (
        None,
        None,
        None,
        None,
    )
    monkeypatch.undo()

    created = _create_ok(
        client,
        manager,
        lines=[outbound._line(pallet_no="P-1")],
        daily_need_ids=[need_id],
    )
    assert created["origin_type"] == "DAILY_DELIVERY"
    assert _counts() == {
        ORDERS_TABLE: counts[ORDERS_TABLE] + 1,
        LINES_TABLE: counts[LINES_TABLE] + 1,
        LINKS_TABLE: counts[LINKS_TABLE] + 1,
    }
    assert drawing._count("audit_log") == audit_count + 1
    assert _link_fields(_need_detail(client, manager, need_id)) == (
        created["order_id"],
        "PENDING",
        "NOT_LOADED",
        None,
    )


def test_linked_order_logistics_derives_signoff_void_and_keeps_manual_time(
    client, auth_headers, manager
):
    outbound._seed_standard_stock(client, auth_headers)
    invariant_before = _invariant_digests()
    need_id = _approved_need(client, manager, pallet_no="P-1")

    order = _create_ok(
        client,
        manager,
        lines=[outbound._line(pallet_no="P-1", requested_quantity="5")],
        daily_need_ids=[need_id],
    )
    order_id = order["order_id"]
    manual_time = "2026-12-01T08:00:00+08:00"
    patched = client.patch(
        f"{NEEDS_URL}/{need_id}/site-status",
        json={"completed_at": manual_time},
        headers=manager,
    )
    assert patched.status_code == 200, patched.get_json()
    need_before = _need_detail(client, manager, need_id)
    manual_stored = need_before["completed_at"]
    assert manual_stored is not None
    assert _link_fields(need_before) == (
        order_id,
        "PENDING",
        "NOT_LOADED",
        None,
    )

    photo = outbound._upload_ok(client, manager, order_id)
    completed = outbound._confirm_ok(
        client,
        manager,
        order_id,
        order["lines"][0]["line_id"],
        photos=[photo["photo_id"]],
        mode="PALLET",
    )
    assert completed["status"] == "COMPLETED"
    after_confirm = _need_detail(client, manager, need_id)
    assert _link_fields(after_confirm) == (
        order_id,
        "COMPLETED",
        "NOT_LOADED",
        None,
    )
    assert after_confirm["completed_at"] == manual_stored

    loaded = loading._load(
        client,
        manager,
        order_id,
        {"client_request_id": f"B197-load-{uuid.uuid4()}"},
    )
    assert loaded.status_code == 201, loaded.get_json()
    assert assert_need_state(
        client, manager, need_id
    ) == (order_id, "COMPLETED", "LOADED", None)

    for path, payload in (
        ("shipment", {"client_request_id": f"B197-ship-{uuid.uuid4()}"}),
        (
            "handover",
            {
                "client_request_id": f"B197-hand-{uuid.uuid4()}",
                "counterparty": "交接客户",
            },
        ),
    ):
        response = client.post(
            f"{ORDERS_URL}/{order_id}/{path}", json=payload, headers=manager
        )
        assert response.status_code == 201, response.get_json()
        expected_status = "SHIPPED" if path == "shipment" else "HANDED_OVER"
        assert assert_need_state(
            client, manager, need_id
        ) == (order_id, "COMPLETED", expected_status, None)

    signed = client.post(
        f"{ORDERS_URL}/{order_id}/signoff",
        json={
            "client_request_id": f"B197-sign-{uuid.uuid4()}",
            "counterparty": "签收客户",
        },
        headers=manager,
    )
    assert signed.status_code == 201, signed.get_json()
    signed_body = signed.get_json()
    assert signed_body["logistics_status"] == "SIGNED"
    first_confirmed_at = signed_body["signoff"]["confirmed_at"]

    after_sign = _need_detail(client, manager, need_id)
    assert _link_fields(after_sign) == (
        order_id,
        "COMPLETED",
        "SIGNED",
        after_sign["outbound_signed_at"],
    )
    signed_at = datetime.fromisoformat(after_sign["outbound_signed_at"])
    first_confirmed = datetime.fromisoformat(first_confirmed_at)
    assert signed_at == first_confirmed
    assert signed_at.utcoffset() == timedelta(hours=8)
    assert after_sign["outbound_signed_at"].endswith("+08:00")
    assert after_sign["completed_at"] == manual_stored
    assert _invariant_digests() == invariant_before
    assert _order_detail(client, manager, order_id)["status"] == "COMPLETED"

    # The list item exposes exactly the same derived values as the detail.
    listed_need = next(
        item
        for item in _need_list(client, manager, limit=200)["items"]
        if item["id"] == need_id
    )
    assert _link_fields(listed_need) == _link_fields(after_sign)

    # Voiding the live signoff removes the derived time, then a new live
    # signoff supplies its own confirmed_at (never the voided old value).
    voided = client.post(
        f"{ORDERS_URL}/{order_id}/signoff/void",
        json={"reason": "客户撤回签收"},
        headers=manager,
    )
    assert voided.status_code == 200, voided.get_json()
    assert voided.get_json()["signoff_status"] == "NOT_SIGNED"
    assert voided.get_json()["signoff"] is None
    after_void = _need_detail(client, manager, need_id)
    assert _link_fields(after_void) == (
        order_id,
        "COMPLETED",
        "HANDED_OVER",
        None,
    )
    assert after_void["completed_at"] == manual_stored
    assert _order_detail(client, manager, order_id)["status"] == "COMPLETED"

    resigned = client.post(
        f"{ORDERS_URL}/{order_id}/signoff",
        json={
            "client_request_id": f"B197-resign-{uuid.uuid4()}",
            "counterparty": "签收客户",
        },
        headers=manager,
    )
    assert resigned.status_code == 201, resigned.get_json()
    second_confirmed_at = resigned.get_json()["signoff"]["confirmed_at"]
    assert second_confirmed_at != first_confirmed_at
    after_resign = _need_detail(client, manager, need_id)
    assert datetime.fromisoformat(
        after_resign["outbound_signed_at"]
    ) == datetime.fromisoformat(second_confirmed_at)
    assert after_resign["completed_at"] == manual_stored
    assert _invariant_digests() == invariant_before
    assert _order_detail(client, manager, order_id)["status"] == "COMPLETED"


def assert_need_state(client, headers, need_id):
    detail = _need_detail(client, headers, need_id)
    return (
        detail["outbound_order_id"],
        detail["outbound_order_status"],
        detail["outbound_logistics_status"],
        detail["outbound_signed_at"],
    )


def test_permissions_roles_warehouse_scope_and_origin_filter(client, auth_headers):
    manager_headers, _manager_name, _manager_id = daily._create_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["shipyard-outbound"],
        warehouse_ids=(1, 2),
    )
    need_id = _approved_need(client, manager_headers, pallet_no="P-1")
    need_wh2 = _approved_need(
        client,
        manager_headers,
        warehouse_id=2,
        pallet_no="P-1",
    )

    client._cookies.clear()
    assert client.get(
        ORDERS_URL, query_string={"warehouse_id": 1}, headers={}
    ).status_code == 401
    assert client.post(
        ORDERS_URL, json=_order_body(), headers={}
    ).status_code == 401
    assert client.get(
        NEEDS_URL, query_string={"warehouse_id": 1}, headers={}
    ).status_code == 401

    viewer_headers, _u, _i = daily._create_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=["shipyard-outbound"],
        warehouse_ids=(1,),
    )
    receiver_headers, _u, _i = daily._create_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=["shipyard-outbound"],
        warehouse_ids=(1,),
    )
    no_page_headers, _u, _i = daily._create_user(
        client,
        auth_headers,
        role="OUTBOUND",
        page_keys=["inbound"],
        warehouse_ids=(1,),
    )
    outbound_headers, outbound_name, _i = daily._create_user(
        client,
        auth_headers,
        role="OUTBOUND",
        page_keys=["shipyard-outbound"],
        warehouse_ids=(1,),
    )

    denied_page = _post_order(
        client,
        no_page_headers,
        lines=[outbound._line(pallet_no="P-1")],
        daily_need_ids=[need_id],
    )
    assert denied_page.status_code == 403, denied_page.get_json()
    assert denied_page.get_json()["error"] == "Permission denied"
    assert denied_page.get_json()["page_key"] == "shipyard-outbound"
    assert client.get(
        ORDERS_URL, query_string={"warehouse_id": 1}, headers=no_page_headers
    ).status_code == 403
    assert client.get(
        NEEDS_URL, query_string={"warehouse_id": 1}, headers=no_page_headers
    ).status_code == 403

    for headers in (viewer_headers, receiver_headers):
        denied = _post_order(
            client,
            headers,
            lines=[outbound._line(pallet_no="P-1")],
            daily_need_ids=[need_id],
        )
        assert denied.status_code == 403, denied.get_json()
        assert denied.get_json()["error"] == "role_forbidden"
        assert _list_orders(client, headers)["total"] == 0
        assert _need_list(client, headers, limit=200)["total"] == 1
        assert _link_fields(_need_detail(client, headers, need_id)) == (
            None,
            None,
            None,
            None,
        )

    created = _post_order(
        client,
        outbound_headers,
        lines=[outbound._line(pallet_no="P-1")],
        daily_need_ids=[need_id],
    )
    assert created.status_code == 201, created.get_json()
    created_body = created.get_json()
    assert created_body["origin_type"] == "DAILY_DELIVERY"
    assert created_body["created_by"] == outbound_name
    assert _list_orders(
        client, outbound_headers, origin_type="DAILY_DELIVERY"
    )["total"] == 1
    assert _list_orders(
        client, viewer_headers, origin_type="DAILY_DELIVERY"
    )["total"] == 1

    # A wh1-only user cannot read or write wh2, and a wh2 need cannot be
    # linked into a wh1 order: unknown, cross-warehouse and wrong scope do not
    # succeed.
    denied_list = client.get(
        ORDERS_URL, query_string={"warehouse_id": 2}, headers=outbound_headers
    )
    assert denied_list.status_code == 403
    assert denied_list.get_json() == {"error": "Access denied for this warehouse"}
    denied_need_list = client.get(
        NEEDS_URL, query_string={"warehouse_id": 2}, headers=outbound_headers
    )
    assert denied_need_list.status_code == 403
    denied_create = _post_order(
        client,
        outbound_headers,
        warehouse_id=2,
        lines=[outbound._line(pallet_no="P-1")],
        daily_need_ids=[need_wh2],
    )
    assert denied_create.status_code == 403
    assert denied_create.get_json() == {"error": "Access denied for this warehouse"}

    _expect_conflict(
        _post_order(
            client,
            outbound_headers,
            lines=[outbound._line(pallet_no="P-1")],
            daily_need_ids=[need_wh2],
        ),
        "DAILY_NEED_UNAVAILABLE",
    )
    assert _list_orders(client, outbound_headers)["total"] == 1
    wh1_need_ids = {
        item["id"] for item in _need_list(client, outbound_headers, limit=200)["items"]
    }
    assert need_wh2 not in wh1_need_ids
    assert need_id in wh1_need_ids
    wh2_list = _need_list(client, manager_headers, warehouse_id=2, limit=200)
    assert [item["id"] for item in wh2_list["items"]] == [need_wh2]
    assert _link_fields(wh2_list["items"][0]) == (None, None, None, None)

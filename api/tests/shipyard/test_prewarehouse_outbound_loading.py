"""B182: whole-order loading/unloading for the new prewarehouse outbound."""

from __future__ import annotations

import os
import threading
import uuid
from datetime import datetime
from pathlib import Path

import psycopg2
import pytest
from sqlalchemy.orm import sessionmaker

from models import database
from services.shipyard import prewarehouse_outbound_service as outbound_service
from services.shipyard.errors import PreWarehouseOutboundConflictError
from tests.shipyard import test_prewarehouse_drawing_counting as drawing
from tests.shipyard import test_prewarehouse_outbound as outbound


ROOT = Path(__file__).resolve().parents[3]
MIGRATION_127 = (
    ROOT
    / "db"
    / "migrations"
    / "127_shipyard_prewarehouse_outbound_loading.sql"
)
ORDERS_URL = outbound.ORDERS_URL
LOAD_ACTION = "SHIPYARD_PREWAREHOUSE_OUTBOUND_LOADED"
UNLOAD_ACTION = "SHIPYARD_PREWAREHOUSE_OUTBOUND_UNLOADED"
LOADING_TABLE = "shipyard_prewarehouse_outbound_loading_confirmations"
LEGACY_LOADING_TABLE = "shipyard_outbound_loading_confirmations"
LOADING_TABLES = (
    LOADING_TABLE,
    "shipyard_prewarehouse_outbound_orders",
    "shipyard_prewarehouse_outbound_order_lines",
    "shipyard_prewarehouse_outbound_confirmations",
    "shipyard_prewarehouse_outbound_allocations",
    "shipyard_prewarehouse_outbound_label_photos",
    "shipyard_prewarehouse_drawing_count_receipts",
)
_MISSING = object()


def _apply_migration():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    try:
        with connection.cursor() as cursor:
            cursor.execute(MIGRATION_127.read_text(encoding="utf-8"))
    finally:
        connection.close()


if MIGRATION_127.is_file():
    _apply_migration()


@pytest.fixture(scope="module", autouse=True)
def _loading_schema():
    if MIGRATION_127.is_file():
        _apply_migration()
    yield


def _loading_url(order_id):
    return f"{ORDERS_URL}/{order_id}/loading"


def _unload_url(order_id):
    return f"{ORDERS_URL}/{order_id}/unload"


def _load(client, headers, order_id, payload):
    return client.post(_loading_url(order_id), json=payload, headers=headers)


def _unload(client, headers, order_id, payload):
    return client.post(_unload_url(order_id), json=payload, headers=headers)


def _load_payload(key):
    return {"client_request_id": key}


def _completed_order(client, headers, *, pallet="P-1", requested="5"):
    created = outbound._create_ok(
        client,
        headers,
        lines=[outbound._line(pallet_no=pallet, requested_quantity=requested)],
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
    assert confirmed["status"] == "COMPLETED"
    return confirmed


def _counts():
    return {table: drawing._count(table) for table in LOADING_TABLES}


def _audit_count(action_type):
    return drawing._sql_one(
        "SELECT COUNT(*) FROM audit_log WHERE action_type = %s", (action_type,)
    )[0]


def _last_audit(action_type):
    return drawing._sql_one(
        """
        SELECT action_type, entity_type, entity_id, user_id, warehouse_id,
               details, created_at
          FROM audit_log
         WHERE action_type = %s
         ORDER BY log_id DESC
         LIMIT 1
        """,
        (action_type,),
    )


def _insert_committed_completed_order(connection, *, warehouse_id=1):
    token = uuid.uuid4().hex[:10]
    with connection.cursor() as cursor:
        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_outbound_orders
                (warehouse_id, source_document_no, status, created_by)
            VALUES (%s, %s, 'COMPLETED', 'admin')
            RETURNING order_id
            """,
            (warehouse_id, f"B182-concurrent-{token}"),
        )
        order_id = str(cursor.fetchone()[0])
        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_outbound_order_lines
                (order_id, warehouse_id, line_no, ship_no, pallet_no,
                 material_spec, requested_quantity, fulfilled_quantity,
                 status)
            VALUES (%s::uuid, %s, 1, %s, %s, %s, 2, 2, 'COMPLETED')
            """,
            (
                order_id,
                warehouse_id,
                f"H-CONC-{token}",
                f"P-CONC-{token}",
                f"S-CONC-{token}",
            ),
        )
    return order_id


def _direct_scalar(sql, params):
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    try:
        with connection.cursor() as cursor:
            cursor.execute(sql, params)
            row = cursor.fetchone()
            return row[0] if row else None
    finally:
        connection.close()


def _cleanup_committed_orders(order_ids):
    if not order_ids:
        return
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    try:
        with connection.cursor() as cursor:
            cursor.execute(
                f"DELETE FROM {LOADING_TABLE} WHERE order_id = ANY(%s::uuid[])",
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


def _run_concurrently(actions):
    barrier = threading.Barrier(len(actions))
    results = []
    conflicts = []
    unexpected = []
    results_lock = threading.Lock()

    def worker(action):
        session = sessionmaker(bind=database.engine, expire_on_commit=False)()
        try:
            barrier.wait(timeout=10)
            try:
                value = action(session)
                with results_lock:
                    results.append(value)
            except PreWarehouseOutboundConflictError as exc:
                with results_lock:
                    conflicts.append(exc)
            except Exception as exc:  # pragma: no cover - asserted below
                with results_lock:
                    unexpected.append(exc)
        finally:
            session.close()

    threads = [threading.Thread(target=worker, args=(action,)) for action in actions]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=25)
    assert all(not thread.is_alive() for thread in threads)
    assert unexpected == [], [repr(exc) for exc in unexpected]
    return results, conflicts


def test_migration_127_is_repeatable_and_has_expected_constraints():
    assert MIGRATION_127.is_file()
    _apply_migration()
    _apply_migration()
    columns = {
        row[0]
        for row in drawing._sql_all(
            """
            SELECT column_name
              FROM information_schema.columns
             WHERE table_schema = current_schema()
               AND table_name = %s
            """,
            (LOADING_TABLE,),
        )
    }
    assert {
        "loading_id",
        "warehouse_id",
        "order_id",
        "client_request_id",
        "request_fingerprint",
        "notes",
        "loaded_by",
        "loaded_at",
        "voided_by",
        "voided_at",
        "void_reason",
    } <= columns
    indexes = {
        row[0]
        for row in drawing._sql_all(
            "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = %s",
            (LOADING_TABLE,),
        )
    }
    assert {
        "uq_spwload_live_order",
        "uq_spwload_warehouse_request",
        "ix_spwload_order_history",
    } <= indexes


def test_completed_order_load_populates_read_model_and_preserves_stock(
    client, auth_headers
):
    outbound._seed_standard_stock(client, auth_headers)
    completed = _completed_order(client, auth_headers)
    order_id = completed["order_id"]
    assert completed["loading_status"] == "NOT_LOADED"
    assert completed["loading"] is None
    assert completed["loading_history"] == []

    counts_before = _counts()
    objects_before = outbound._objects(client, auth_headers)
    loaded_audit_before = _audit_count(LOAD_ACTION)
    unloaded_audit_before = _audit_count(UNLOAD_ACTION)
    key = f"  B182-load-{uuid.uuid4()}  "
    notes = "  第一车装车  "
    response = _load(
        client,
        auth_headers,
        order_id,
        {"client_request_id": key, "notes": notes},
    )
    assert response.status_code == 201, response.get_json()
    loaded = response.get_json()
    assert loaded["loading_status"] == "LOADED"
    assert loaded["loading"] is not None
    loading = loaded["loading"]
    assert set(loading) == {
        "loading_id",
        "client_request_id",
        "notes",
        "loaded_by",
        "loaded_at",
    }
    assert loading["client_request_id"] == key.strip()
    assert loading["notes"] == notes.strip()
    assert loading["loaded_by"] == "admin"
    datetime.fromisoformat(loading["loaded_at"])
    assert loaded["loading_history"] == [
        {
            **loading,
            "voided_by": None,
            "voided_at": None,
            "void_reason": None,
        }
    ]
    assert loaded["status"] == completed["status"] == "COMPLETED"
    for field in (
        "source_document_no",
        "requested_quantity_total",
        "fulfilled_quantity_total",
        "remaining_quantity_total",
        "created_by",
        "created_at",
        "lines",
        "confirmations",
        "allocations",
        "photos",
    ):
        assert loaded[field] == completed[field], field

    detail = outbound._detail_ok(client, auth_headers, order_id)
    assert detail == loaded
    listed = client.get(
        ORDERS_URL, query_string={"warehouse_id": 1}, headers=auth_headers
    ).get_json()
    listed_order = next(item for item in listed["orders"] if item["order_id"] == order_id)
    assert listed_order["loading_status"] == "LOADED"
    assert listed_order["loading"] == loading
    assert listed_order["loading_history"] == loaded["loading_history"]

    after = _counts()
    assert after[LOADING_TABLE] == counts_before[LOADING_TABLE] + 1
    for table in LOADING_TABLES:
        if table != LOADING_TABLE:
            assert after[table] == counts_before[table], table
    assert outbound._objects(client, auth_headers) == objects_before
    assert _audit_count(LOAD_ACTION) == loaded_audit_before + 1
    assert _audit_count(UNLOAD_ACTION) == unloaded_audit_before
    audit = _last_audit(LOAD_ACTION)
    assert str(audit[3]) == "admin" and audit[4] == 1
    details = audit[5]
    assert details["loading_id"] == loading["loading_id"]
    assert details["order_id"] == order_id
    assert details["notes"] == notes.strip()
    assert details["loaded_by"] == "admin"
    assert details["loaded_at"] == loading["loaded_at"]


def test_load_idempotency_unload_replay_and_reload_cycle(client, auth_headers):
    outbound._seed_standard_stock(client, auth_headers)
    first = _completed_order(client, auth_headers, pallet="P-1")
    second = _completed_order(client, auth_headers, pallet="P-2")
    order_id = first["order_id"]
    other_id = second["order_id"]
    key = f"B182-cycle-{uuid.uuid4()}"
    notes = "首装"
    created = _load(
        client, auth_headers, order_id, {"client_request_id": key, "notes": notes}
    )
    assert created.status_code == 201, created.get_json()
    original = created.get_json()
    loading_id = original["loading"]["loading_id"]
    baseline = _counts()
    objects_before = outbound._objects(client, auth_headers)
    audits = _audit_count(LOAD_ACTION)

    replay = _load(
        client, auth_headers, order_id, {"client_request_id": f" {key} ", "notes": f" {notes} "}
    )
    assert replay.status_code == 200, replay.get_json()
    assert replay.get_json() == original
    assert _counts() == baseline
    assert _audit_count(LOAD_ACTION) == audits

    reused_notes = _load(
        client, auth_headers, order_id, {"client_request_id": key, "notes": "改备注"}
    )
    assert reused_notes.status_code == 409, reused_notes.get_json()
    assert reused_notes.get_json()["reason"] == "IDEMPOTENCY_KEY_REUSED"
    reused_order = _load(
        client, auth_headers, other_id, {"client_request_id": key, "notes": notes}
    )
    assert reused_order.status_code == 409, reused_order.get_json()
    assert reused_order.get_json()["reason"] == "IDEMPOTENCY_KEY_REUSED"
    assert outbound._detail_ok(client, auth_headers, other_id)["loading_status"] == "NOT_LOADED"

    other_key = _load(
        client,
        auth_headers,
        order_id,
        {"client_request_id": f"B182-other-{uuid.uuid4()}"},
    )
    assert other_key.status_code == 409, other_key.get_json()
    assert other_key.get_json()["reason"] == "ALREADY_LOADED"
    assert _counts() == baseline

    unloaded = _unload(
        client, auth_headers, order_id, {"reason": "  装错车，撤销  "}
    )
    assert unloaded.status_code == 200, unloaded.get_json()
    unloaded_body = unloaded.get_json()
    assert unloaded_body["loading_status"] == "NOT_LOADED"
    assert unloaded_body["loading"] is None
    assert len(unloaded_body["loading_history"]) == 1
    for field in (
        "status",
        "requested_quantity_total",
        "fulfilled_quantity_total",
        "remaining_quantity_total",
        "lines",
        "confirmations",
        "allocations",
        "photos",
    ):
        assert unloaded_body[field] == original[field], field
    voided = unloaded_body["loading_history"][0]
    assert voided["loading_id"] == loading_id
    assert voided["void_reason"] == "装错车，撤销"
    assert voided["voided_by"] == "admin"
    assert datetime.fromisoformat(voided["voided_at"]) >= datetime.fromisoformat(
        voided["loaded_at"]
    )
    assert _counts()[LOADING_TABLE] == baseline[LOADING_TABLE]
    assert outbound._objects(client, auth_headers) == objects_before
    assert _audit_count(LOAD_ACTION) == audits
    assert _audit_count(UNLOAD_ACTION) == 1
    unload_audit = _last_audit(UNLOAD_ACTION)
    assert unload_audit[5]["loading_id"] == loading_id
    assert unload_audit[5]["order_id"] == order_id
    assert unload_audit[5]["void_reason"] == "装错车，撤销"
    assert str(unload_audit[3]) == "admin" and unload_audit[4] == 1

    old_replay = _load(
        client, auth_headers, order_id, {"client_request_id": key, "notes": notes}
    )
    assert old_replay.status_code == 200, old_replay.get_json()
    old_replay_body = old_replay.get_json()
    assert old_replay_body["loading_status"] == "NOT_LOADED"
    assert old_replay_body["loading"] is None
    assert old_replay_body["loading_history"] == unloaded_body["loading_history"]
    assert _counts() == baseline
    old_changed = _load(
        client, auth_headers, order_id, {"client_request_id": key, "notes": "换内容"}
    )
    assert old_changed.status_code == 409
    assert old_changed.get_json()["reason"] == "IDEMPOTENCY_KEY_REUSED"

    second_key = f"B182-reload-{uuid.uuid4()}"
    reloaded = _load(
        client,
        auth_headers,
        order_id,
        {"client_request_id": second_key, "notes": "重新装车"},
    )
    assert reloaded.status_code == 201, reloaded.get_json()
    reloaded_body = reloaded.get_json()
    assert reloaded_body["loading_status"] == "LOADED"
    assert reloaded_body["loading"]["loading_id"] != loading_id
    assert reloaded_body["loading"]["client_request_id"] == second_key
    assert [item["loading_id"] for item in reloaded_body["loading_history"]] == [
        loading_id,
        reloaded_body["loading"]["loading_id"],
    ]
    assert reloaded_body["loading_history"][0] == voided

    old_after_reload = _load(
        client, auth_headers, order_id, {"client_request_id": key, "notes": notes}
    )
    assert old_after_reload.status_code == 200, old_after_reload.get_json()
    assert old_after_reload.get_json() == reloaded_body

    missing_unload = _unload(
        client, auth_headers, other_id, {"reason": "从未装车"}
    )
    assert missing_unload.status_code == 409, missing_unload.get_json()
    assert missing_unload.get_json()["reason"] == "NOT_LOADED"


def test_incomplete_partial_empty_and_inconsistent_orders_are_not_loadable(
    client, auth_headers
):
    pending = outbound._create_ok(client, auth_headers)
    for status in ("PENDING", "PARTIAL", "COMPLETED"):
        if status == "PENDING":
            order_id = pending["order_id"]
        elif status == "PARTIAL":
            outbound._seed_standard_stock(client, auth_headers)
            order = outbound._create_ok(
                client,
                auth_headers,
                lines=[outbound._line(pallet_no="P-1", requested_quantity="20")],
            )
            photo = outbound._upload_ok(client, auth_headers, order["order_id"])
            partial = outbound._confirm_ok(
                client,
                auth_headers,
                order["order_id"],
                order["lines"][0]["line_id"],
                photos=[photo["photo_id"]],
                mode="PALLET",
            )
            assert partial["status"] == "PARTIAL"
            order_id = order["order_id"]
            assert partial["remaining_quantity_total"] != "0.0000"
        else:
            order_id = str(
                drawing._sql_one(
                    """
                    INSERT INTO shipyard_prewarehouse_outbound_orders
                        (warehouse_id, status, created_by)
                    VALUES (1, 'COMPLETED', 'admin')
                    RETURNING order_id
                    """
                )[0]
            )
        before = _counts()
        audits = _audit_count(LOAD_ACTION)
        response = _load(
            client,
            auth_headers,
            order_id,
            {"client_request_id": f"B182-not-ready-{uuid.uuid4()}"},
        )
        assert response.status_code == 409, (status, response.get_json())
        body = response.get_json()
        assert body["reason"] == "ORDER_NOT_COMPLETED"
        assert body["order_status"] == status
        assert _counts() == before
        assert _audit_count(LOAD_ACTION) == audits
        if status == "COMPLETED":
            outbound_d = outbound._detail_ok(client, auth_headers, order_id)
            assert outbound_d["loading_status"] == "NOT_LOADED"

    # A corrupted header must not make an empty or partially completed order
    # loadable even when the header happens to say COMPLETED.
    for line_status, fulfilled, requested in (
        (None, None, None),
        ("PARTIAL", 1, 2),
        ("PENDING", 0, 2),
    ):
        bad_order_id = str(
            drawing._sql_one(
                """
                INSERT INTO shipyard_prewarehouse_outbound_orders
                    (warehouse_id, status, created_by)
                VALUES (1, 'COMPLETED', 'admin')
                RETURNING order_id
                """
            )[0]
        )
        if line_status is not None:
            drawing._sql_exec(
                """
                INSERT INTO shipyard_prewarehouse_outbound_order_lines
                    (order_id, warehouse_id, line_no, ship_no, material_spec,
                     requested_quantity, fulfilled_quantity, status)
                VALUES (%s::uuid, 1, 1, 'H-INCONSISTENT', 'S-INCONSISTENT',
                        %s, %s, %s)
                """,
                (bad_order_id, requested, fulfilled, line_status),
            )
        before = _counts()
        audits = _audit_count(LOAD_ACTION)
        response = _load(
            client,
            auth_headers,
            bad_order_id,
            {"client_request_id": f"B182-inconsistent-{uuid.uuid4()}"},
        )
        assert response.status_code == 409, response.get_json()
        assert response.get_json()["reason"] == "ORDER_NOT_COMPLETED"
        assert _counts() == before
        assert _audit_count(LOAD_ACTION) == audits


def test_loading_rejects_bad_payloads_without_writes(client, auth_headers):
    outbound._seed_standard_stock(client, auth_headers)
    order = _completed_order(client, auth_headers)
    order_id = order["order_id"]
    valid_key = f"B182-validation-{uuid.uuid4()}"
    cases = [
        ("body_null", None, "body"),
        ("body_list", [], "body"),
        ("missing_key", {}, "client_request_id"),
        ("blank_key", {"client_request_id": "   "}, "client_request_id"),
        ("null_key", {"client_request_id": None}, "client_request_id"),
        ("bool_key", {"client_request_id": True}, "client_request_id"),
        ("number_key", {"client_request_id": 7}, "client_request_id"),
        (
            "long_key",
            {"client_request_id": "K" * 256},
            "client_request_id",
        ),
        ("nul_key", {"client_request_id": "K\x00"}, "client_request_id"),
        (
            "number_notes",
            {"client_request_id": valid_key, "notes": 7},
            "notes",
        ),
        (
            "bool_notes",
            {"client_request_id": valid_key, "notes": False},
            "notes",
        ),
        (
            "list_notes",
            {"client_request_id": valid_key, "notes": []},
            "notes",
        ),
        (
            "long_notes",
            {"client_request_id": valid_key, "notes": "N" * 501},
            "notes",
        ),
        (
            "nul_notes",
            {"client_request_id": valid_key, "notes": "N\x00"},
            "notes",
        ),
        (
            "unknown_field",
            {"client_request_id": valid_key, "loaded_by": "someone"},
            "loaded_by",
        ),
    ]
    for name, payload, field in cases:
        before = _counts()
        audits = _audit_count(LOAD_ACTION)
        response = _load(client, auth_headers, order_id, payload)
        assert response.status_code == 422, (name, response.get_json())
        body = response.get_json()
        assert body["error"] == "prewarehouse_outbound_invalid", name
        assert body["field"] == field, name
        assert _counts() == before, name
        assert _audit_count(LOAD_ACTION) == audits, name
    detail = outbound._detail_ok(client, auth_headers, order_id)
    assert detail["loading_status"] == "NOT_LOADED"
    assert detail["loading_history"] == []


def test_unloading_rejects_bad_payloads_without_writes(client, auth_headers):
    outbound._seed_standard_stock(client, auth_headers)
    order = _completed_order(client, auth_headers)
    order_id = order["order_id"]
    loaded = _load(
        client,
        auth_headers,
        order_id,
        {"client_request_id": f"B182-unload-validation-{uuid.uuid4()}"},
    )
    assert loaded.status_code == 201, loaded.get_json()
    loaded_body = loaded.get_json()
    cases = [
        ("body_null", None, "body"),
        ("body_list", [], "body"),
        ("missing_reason", {}, "reason"),
        ("blank_reason", {"reason": "   "}, "reason"),
        ("null_reason", {"reason": None}, "reason"),
        ("bool_reason", {"reason": True}, "reason"),
        ("number_reason", {"reason": 7}, "reason"),
        ("list_reason", {"reason": []}, "reason"),
        ("long_reason", {"reason": "R" * 501}, "reason"),
        ("nul_reason", {"reason": "R\x00"}, "reason"),
        (
            "unknown_field",
            {"reason": "撤销", "loading_id": loaded_body["loading"]["loading_id"]},
            "loading_id",
        ),
    ]
    for name, payload, field in cases:
        before = _counts()
        load_audits = _audit_count(LOAD_ACTION)
        unload_audits = _audit_count(UNLOAD_ACTION)
        response = _unload(client, auth_headers, order_id, payload)
        assert response.status_code == 422, (name, response.get_json())
        body = response.get_json()
        assert body["error"] == "prewarehouse_outbound_invalid", name
        assert body["field"] == field, name
        assert _counts() == before, name
        assert _audit_count(LOAD_ACTION) == load_audits, name
        assert _audit_count(UNLOAD_ACTION) == unload_audits, name
    assert outbound._detail_ok(client, auth_headers, order_id) == loaded_body


def test_loading_and_unloading_accept_length_limits_and_blank_notes(
    client, auth_headers
):
    outbound._seed_standard_stock(client, auth_headers)
    order = _completed_order(client, auth_headers)
    order_id = order["order_id"]
    longest_key = "K" * 255
    longest_notes = "N" * 500
    loaded = _load(
        client,
        auth_headers,
        order_id,
        {"client_request_id": longest_key, "notes": longest_notes},
    )
    assert loaded.status_code == 201, loaded.get_json()
    assert loaded.get_json()["loading"]["client_request_id"] == longest_key
    assert loaded.get_json()["loading"]["notes"] == longest_notes
    reason = "R" * 500
    unloaded = _unload(client, auth_headers, order_id, {"reason": reason})
    assert unloaded.status_code == 200, unloaded.get_json()
    assert unloaded.get_json()["loading_history"][0]["void_reason"] == reason
    blank_notes = _load(
        client,
        auth_headers,
        order_id,
        {
            "client_request_id": f"B182-blank-notes-{uuid.uuid4()}",
            "notes": "   ",
        },
    )
    assert blank_notes.status_code == 201, blank_notes.get_json()
    assert blank_notes.get_json()["loading"]["notes"] is None


def test_permissions_roles_warehouse_scope_and_unknowns(
    client, auth_headers, app
):
    outbound._seed_standard_stock(client, auth_headers)
    order = _completed_order(client, auth_headers)
    order_id = order["order_id"]
    missing_order = str(uuid.uuid4())
    outbound_user = drawing._create_role_user(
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
    anonymous = app.test_client()
    request_id = f"B182-permission-{uuid.uuid4()}"
    assert anonymous.post(
        _loading_url(order_id),
        json={"client_request_id": request_id},
    ).status_code == 401
    assert anonymous.post(
        _unload_url(order_id),
        json={"reason": "anonymous"},
    ).status_code == 401

    for reader in (viewer, receiver):
        denied_load = _load(
            client, reader, order_id, {"client_request_id": request_id}
        )
        assert denied_load.status_code == 403
        assert denied_load.get_json()["error"] == "role_forbidden"
        denied_unload = _unload(
            client, reader, order_id, {"reason": "not allowed"}
        )
        assert denied_unload.status_code == 403
        assert denied_unload.get_json()["error"] == "role_forbidden"

    for blocked in (no_page, wrong_page):
        for response in (
            _load(client, blocked, order_id, {"client_request_id": request_id}),
            _unload(client, blocked, order_id, {"reason": "not allowed"}),
        ):
            assert response.status_code == 403, response.get_json()
            assert response.get_json()["error"] == "Permission denied"
            assert response.get_json()["page_key"] == "shipyard-outbound"

    denied_body = {"error": "Access denied for this warehouse"}
    for response in (
        _load(
            client,
            scoped_other,
            order_id,
            {"client_request_id": request_id},
        ),
        _unload(client, scoped_other, order_id, {"reason": "cross warehouse"}),
        _load(
            client,
            scoped_other,
            missing_order,
            {"client_request_id": request_id},
        ),
        _unload(
            client,
            scoped_other,
            missing_order,
            {"reason": "cross warehouse"},
        ),
    ):
        assert response.status_code == 403, response.get_json()
        assert response.get_json() == denied_body

    for action in ("load", "unload"):
        response = (
            _load(
                client,
                auth_headers,
                missing_order,
                {"client_request_id": request_id},
            )
            if action == "load"
            else _unload(
                client,
                auth_headers,
                missing_order,
                {"reason": "unknown order"},
            )
        )
        assert response.status_code == 404, response.get_json()
        assert response.get_json()["error"] == "prewarehouse_outbound_not_found"

    loaded = _load(
        client,
        outbound_user,
        order_id,
        {"client_request_id": request_id, "notes": "outbound loaded"},
    )
    assert loaded.status_code == 201, loaded.get_json()
    assert loaded.get_json()["loading"]["loaded_by"] != "admin"
    assert outbound._detail_ok(client, auth_headers, order_id)["loading_status"] == "LOADED"
    assert _unload(client, viewer, order_id, {"reason": "still denied"}).status_code == 403
    unloaded = _unload(
        client, manager, order_id, {"reason": "manager unloaded"}
    )
    assert unloaded.status_code == 200, unloaded.get_json()
    history = unloaded.get_json()["loading_history"]
    assert len(history) == 1 and history[0]["voided_by"] != "admin"
    assert history[0]["loaded_by"] != "admin"
    assert history[0]["void_reason"] == "manager unloaded"


def test_audit_failure_rolls_back_load_and_unload(client, auth_headers, monkeypatch):
    outbound._seed_standard_stock(client, auth_headers)
    order = _completed_order(client, auth_headers)
    order_id = order["order_id"]
    initial = _counts()
    initial_load_audits = _audit_count(LOAD_ACTION)
    initial_unload_audits = _audit_count(UNLOAD_ACTION)

    def fail_audit(*args, **kwargs):
        raise RuntimeError("B182 synthetic audit failure")

    monkeypatch.setattr(outbound_service, "write_audit_log", fail_audit)
    with pytest.raises(RuntimeError, match="B182 synthetic audit failure"):
        _load(
            client,
            auth_headers,
            order_id,
            {"client_request_id": f"B182-audit-fail-load-{uuid.uuid4()}"},
        )
    assert _counts() == initial
    assert _audit_count(LOAD_ACTION) == initial_load_audits
    assert outbound._detail_ok(client, auth_headers, order_id)["loading_status"] == "NOT_LOADED"

    monkeypatch.undo()
    loaded = _load(
        client,
        auth_headers,
        order_id,
        {"client_request_id": f"B182-audit-ok-load-{uuid.uuid4()}", "notes": "ok"},
    )
    assert loaded.status_code == 201, loaded.get_json()
    loaded_body = loaded.get_json()
    with monkeypatch.context() as patch:
        patch.setattr(outbound_service, "write_audit_log", fail_audit)
        with pytest.raises(RuntimeError, match="B182 synthetic audit failure"):
            _unload(client, auth_headers, order_id, {"reason": "should roll back"})
    assert _counts() == {**initial, LOADING_TABLE: initial[LOADING_TABLE] + 1}
    assert _audit_count(LOAD_ACTION) == initial_load_audits + 1
    assert _audit_count(UNLOAD_ACTION) == initial_unload_audits
    after_failed_unload = outbound._detail_ok(client, auth_headers, order_id)
    assert after_failed_unload == loaded_body


def test_same_request_key_may_be_used_by_different_warehouses(client, auth_headers):
    outbound._seed_standard_stock(client, auth_headers)
    first = _completed_order(client, auth_headers)
    other_order_id = str(
        drawing._sql_one(
            """
            INSERT INTO shipyard_prewarehouse_outbound_orders
                (warehouse_id, status, created_by)
            VALUES (2, 'COMPLETED', 'admin')
            RETURNING order_id
            """
        )[0]
    )
    drawing._sql_exec(
        """
        INSERT INTO shipyard_prewarehouse_outbound_order_lines
            (order_id, warehouse_id, line_no, ship_no, material_spec,
             requested_quantity, fulfilled_quantity, status)
        VALUES (%s::uuid, 2, 1, 'H-W2', 'S-W2', 2, 2, 'COMPLETED')
        """,
        (other_order_id,),
    )
    key = f"B182-shared-warehouse-key-{uuid.uuid4()}"
    first_loaded = _load(
        client, auth_headers, first["order_id"], {"client_request_id": key}
    )
    second_loaded = _load(
        client, auth_headers, other_order_id, {"client_request_id": key}
    )
    assert first_loaded.status_code == 201, first_loaded.get_json()
    assert second_loaded.status_code == 201, second_loaded.get_json()
    assert first_loaded.get_json()["warehouse_id"] == 1
    assert second_loaded.get_json()["warehouse_id"] == 2
    assert (
        first_loaded.get_json()["loading"]["loading_id"]
        != second_loaded.get_json()["loading"]["loading_id"]
    )
    replay = _load(
        client, auth_headers, other_order_id, {"client_request_id": key}
    )
    assert replay.status_code == 200, replay.get_json()
    assert replay.get_json() == second_loaded.get_json()
    assert _counts()[LOADING_TABLE] == 2


def test_two_different_keys_concurrently_only_one_live_confirmation():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    order_ids = []
    try:
        order_ids.append(_insert_committed_completed_order(connection))
        order_id = order_ids[0]
        actions = [
            lambda session, key=key: outbound_service.load_prewarehouse_outbound_order(
                session,
                order_id=order_id,
                payload={"client_request_id": key, "notes": "same"},
                loaded_by="admin",
            )
            for key in (
                f"B182-concurrent-a-{uuid.uuid4()}",
                f"B182-concurrent-b-{uuid.uuid4()}",
            )
        ]
        results, conflicts = _run_concurrently(actions)
        assert len(results) == 1 and len(conflicts) == 1
        detail, created = results[0]
        assert created is True
        assert detail["loading_status"] == "LOADED"
        assert conflicts[0].details["reason"] == "ALREADY_LOADED"
        assert _direct_scalar(
            f"SELECT COUNT(*) FROM {LOADING_TABLE} WHERE order_id = %s",
            (order_id,),
        ) == 1
        assert _direct_scalar(
            "SELECT COUNT(*) FROM audit_log "
            "WHERE action_type = %s AND details->>'order_id' = %s",
            (LOAD_ACTION, order_id),
        ) == 1
    finally:
        _cleanup_committed_orders(order_ids)
        connection.close()


def test_same_key_concurrently_replays_once_for_same_order():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    order_ids = []
    try:
        order_ids.append(_insert_committed_completed_order(connection))
        order_id = order_ids[0]
        key = f"B182-concurrent-same-{uuid.uuid4()}"
        actions = [
            lambda session: outbound_service.load_prewarehouse_outbound_order(
                session,
                order_id=order_id,
                payload={"client_request_id": key, "notes": "同一备注"},
                loaded_by="admin",
            )
            for _ in range(2)
        ]
        results, conflicts = _run_concurrently(actions)
        assert conflicts == []
        assert len(results) == 2
        assert sorted(created for _detail, created in results) == [False, True]
        assert results[0][0]["loading"]["loading_id"] == results[1][0]["loading"]["loading_id"]
        assert results[0][0]["loading_status"] == results[1][0]["loading_status"] == "LOADED"
        assert len(results[0][0]["loading_history"]) == 1
        assert len(results[1][0]["loading_history"]) == 1
        assert _direct_scalar(
            f"SELECT COUNT(*) FROM {LOADING_TABLE} WHERE order_id = %s",
            (order_id,),
        ) == 1
        assert _direct_scalar(
            "SELECT COUNT(*) FROM audit_log "
            "WHERE action_type = %s AND details->>'order_id' = %s",
            (LOAD_ACTION, order_id),
        ) == 1
    finally:
        _cleanup_committed_orders(order_ids)
        connection.close()


def test_same_key_concurrently_across_two_orders_is_reused_once():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    order_ids = []
    try:
        order_ids.extend(
            [
                _insert_committed_completed_order(connection),
                _insert_committed_completed_order(connection),
            ]
        )
        key = f"B182-concurrent-different-order-{uuid.uuid4()}"
        actions = [
            lambda session, order_id=order_id: outbound_service.load_prewarehouse_outbound_order(
                session,
                order_id=order_id,
                payload={"client_request_id": key, "notes": "同 key 不同单"},
                loaded_by="admin",
            )
            for order_id in order_ids
        ]
        results, conflicts = _run_concurrently(actions)
        assert len(results) == 1 and len(conflicts) == 1
        assert results[0][1] is True
        assert conflicts[0].details["reason"] == "IDEMPOTENCY_KEY_REUSED"
        assert _direct_scalar(
            f"SELECT COUNT(*) FROM {LOADING_TABLE} WHERE client_request_id = %s",
            (key,),
        ) == 1
        assert _direct_scalar(
            "SELECT COUNT(*) FROM audit_log "
            "WHERE action_type = %s AND details->>'client_request_id' = %s",
            (LOAD_ACTION, key),
        ) == 1
        assert _direct_scalar(
            f"SELECT COUNT(*) FROM {LOADING_TABLE} "
            "WHERE order_id = ANY(%s::uuid[]) AND voided_at IS NULL",
            (order_ids,),
        ) == 1
    finally:
        _cleanup_committed_orders(order_ids)
        connection.close()


def test_double_unload_concurrently_and_load_unload_races_keep_one_live():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    order_ids = []
    try:
        order_ids.append(_insert_committed_completed_order(connection))
        order_id = order_ids[0]
        setup_session = sessionmaker(bind=database.engine, expire_on_commit=False)()
        try:
            loaded, created = outbound_service.load_prewarehouse_outbound_order(
                setup_session,
                order_id=order_id,
                payload={"client_request_id": f"B182-double-unload-setup-{uuid.uuid4()}"},
                loaded_by="admin",
            )
        finally:
            setup_session.close()
        assert created is True and loaded["loading_status"] == "LOADED"
        loading_id = loaded["loading"]["loading_id"]
        actions = [
            lambda session, reason=reason: outbound_service.unload_prewarehouse_outbound_order(
                session,
                order_id=order_id,
                payload={"reason": reason},
                voided_by="admin",
            )
            for reason in ("双击甲", "双击乙")
        ]
        results, conflicts = _run_concurrently(actions)
        assert len(results) == 1 and len(conflicts) == 1
        assert conflicts[0].details["reason"] == "NOT_LOADED"
        assert results[0]["loading_status"] == "NOT_LOADED"
        history = results[0]["loading_history"]
        assert len(history) == 1 and history[0]["loading_id"] == loading_id
        assert history[0]["voided_at"] is not None
        assert history[0]["void_reason"] in ("双击甲", "双击乙")
        assert _direct_scalar(
            "SELECT COUNT(*) FROM audit_log "
            "WHERE action_type = %s AND details->>'order_id' = %s",
            (UNLOAD_ACTION, order_id),
        ) == 1

        # Loading and unloading race on another order. Either ordering is valid,
        # but both must serialize on the order row and finish with at most one
        # live confirmation and at most one history row.
        race_order_id = _insert_committed_completed_order(connection)
        order_ids.append(race_order_id)
        race_key = f"B182-load-unload-race-{uuid.uuid4()}"
        race_actions = [
            lambda session: outbound_service.load_prewarehouse_outbound_order(
                session,
                order_id=race_order_id,
                payload={"client_request_id": race_key, "notes": "并发装车"},
                loaded_by="admin",
            ),
            lambda session: outbound_service.unload_prewarehouse_outbound_order(
                session,
                order_id=race_order_id,
                payload={"reason": "并发卸车"},
                voided_by="admin",
            ),
        ]
        race_results, race_conflicts = _run_concurrently(race_actions)
        load_results = [item for item in race_results if isinstance(item, tuple)]
        unload_results = [item for item in race_results if isinstance(item, dict)]
        assert len(load_results) == 1 and load_results[0][1] is True
        total_rows = _direct_scalar(
            f"SELECT COUNT(*) FROM {LOADING_TABLE} WHERE order_id = %s",
            (race_order_id,),
        )
        live_rows = _direct_scalar(
            f"SELECT COUNT(*) FROM {LOADING_TABLE} "
            "WHERE order_id = %s AND voided_at IS NULL",
            (race_order_id,),
        )
        assert total_rows == 1 and live_rows in (0, 1)
        if unload_results:
            assert race_conflicts == []
            assert unload_results[0]["loading_status"] == "NOT_LOADED"
            assert live_rows == 0
        else:
            assert len(race_conflicts) == 1
            assert race_conflicts[0].details["reason"] == "NOT_LOADED"
            assert race_results[0][0]["loading_status"] == "LOADED"
            assert live_rows == 1
    finally:
        _cleanup_committed_orders(order_ids)
        connection.close()

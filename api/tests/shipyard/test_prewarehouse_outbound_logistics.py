"""B184: whole-order shipment, handover, signoff and void logistics facts."""

from __future__ import annotations

import os
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

import psycopg2
import pytest
from sqlalchemy.orm import sessionmaker

from models import database
from services.shipyard import prewarehouse_outbound_service as outbound_service
from services.shipyard.errors import PreWarehouseOutboundConflictError
from tests.shipyard import test_prewarehouse_drawing_counting as drawing
from tests.shipyard import test_prewarehouse_outbound as outbound
from tests.shipyard import test_prewarehouse_outbound_loading as loading


ROOT = Path(__file__).resolve().parents[3]
MIGRATION_128 = (
    ROOT
    / "db"
    / "migrations"
    / "128_shipyard_prewarehouse_outbound_logistics.sql"
)
ORDERS_URL = outbound.ORDERS_URL
LOGISTICS_TABLE = "shipyard_prewarehouse_outbound_logistics_confirmations"
LOGISTICS_FIELDS = {
    "logistics_id",
    "stage",
    "client_request_id",
    "counterparty",
    "notes",
    "confirmed_by",
    "confirmed_at",
    "voided_by",
    "voided_at",
    "void_reason",
}
STAGES = (
    {
        "stage": "SHIPPED",
        "path": "shipment",
        "live": "shipment",
        "history": "shipment_history",
        "status": "shipment_status",
        "not_status": "NOT_SHIPPED",
        "already": "ALREADY_SHIPPED",
        "requires": "SHIPMENT_REQUIRES_LOADING",
        "not_live": "NOT_SHIPPED",
        "action": "SHIPYARD_PREWAREHOUSE_OUTBOUND_SHIPPED",
        "void_action": "SHIPYARD_PREWAREHOUSE_OUTBOUND_SHIPMENT_VOIDED",
        "has_counterparty": False,
    },
    {
        "stage": "HANDED_OVER",
        "path": "handover",
        "live": "handover",
        "history": "handover_history",
        "status": "handover_status",
        "not_status": "NOT_HANDED_OVER",
        "already": "ALREADY_HANDED_OVER",
        "requires": "HANDOVER_REQUIRES_SHIPMENT",
        "not_live": "NOT_HANDED_OVER",
        "action": "SHIPYARD_PREWAREHOUSE_OUTBOUND_HANDED_OVER",
        "void_action": "SHIPYARD_PREWAREHOUSE_OUTBOUND_HANDOVER_VOIDED",
        "has_counterparty": True,
    },
    {
        "stage": "SIGNED",
        "path": "signoff",
        "live": "signoff",
        "history": "signoff_history",
        "status": "signoff_status",
        "not_status": "NOT_SIGNED",
        "already": "ALREADY_SIGNED",
        "requires": "SIGNOFF_REQUIRES_HANDOVER",
        "not_live": "NOT_SIGNED",
        "action": "SHIPYARD_PREWAREHOUSE_OUTBOUND_SIGNED",
        "void_action": "SHIPYARD_PREWAREHOUSE_OUTBOUND_SIGNOFF_VOIDED",
        "has_counterparty": True,
    },
)
STAGE_BY_NAME = {cfg["stage"]: cfg for cfg in STAGES}
VOID_ACTIONS = {cfg["void_action"] for cfg in STAGES}
ALL_ACTIONS = {cfg["action"] for cfg in STAGES} | VOID_ACTIONS
LOGISTICS_TABLES = loading.LOADING_TABLES + (LOGISTICS_TABLE,)
PROTECTED_TABLES = (
    "shipyard_prewarehouse_drawing_count_receipts",
    "shipyard_prewarehouse_outbound_allocations",
    "shipyard_prewarehouse_outbound_confirmations",
    "shipyard_prewarehouse_outbound_label_photos",
    "shipyard_prewarehouse_outbound_orders",
    "shipyard_prewarehouse_outbound_order_lines",
)


def _apply_migration():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    try:
        with connection.cursor() as cursor:
            cursor.execute(MIGRATION_128.read_text(encoding="utf-8"))
    finally:
        connection.close()


if MIGRATION_128.is_file():
    _apply_migration()


@pytest.fixture(scope="module", autouse=True)
def _logistics_schema():
    if MIGRATION_128.is_file():
        _apply_migration()
    yield


def _url(cfg, order_id, suffix=""):
    return f"{ORDERS_URL}/{order_id}/{cfg['path']}{suffix}"


def _confirm(client, headers, order_id, cfg, payload):
    return client.post(_url(cfg, order_id), json=payload, headers=headers)


def _void(client, headers, order_id, cfg, payload):
    return client.post(_url(cfg, order_id, "/void"), json=payload, headers=headers)


def _new_key(label):
    return f"B184-{label}-{uuid.uuid4()}"


def _payload(cfg, key, *, notes=None, counterparty="交接客户"):
    body = {"client_request_id": key}
    if cfg["has_counterparty"]:
        body["counterparty"] = counterparty
    if notes is not None:
        body["notes"] = notes
    return body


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


def _loaded_order(client, headers, *, pallet="P-1"):
    order = loading._completed_order(client, headers, pallet=pallet)
    response = loading._load(
        client,
        headers,
        order["order_id"],
        {"client_request_id": _new_key("loading")},
    )
    assert response.status_code == 201, response.get_json()
    return order, response.get_json()


def _counts():
    return {table: drawing._count(table) for table in LOGISTICS_TABLES}


def _audit_count(action):
    return drawing._sql_one(
        "SELECT COUNT(*) FROM audit_log WHERE action_type = %s", (action,)
    )[0]


def _last_audit(action):
    return drawing._sql_one(
        """
        SELECT action_type, entity_type, entity_id, user_id, warehouse_id,
               details, created_at
          FROM audit_log
         WHERE action_type = %s
         ORDER BY log_id DESC
         LIMIT 1
        """,
        (action,),
    )


def _protected_snapshot():
    return {
        table: [
            row[0]
            for row in drawing._sql_all(
                f"SELECT row_to_json(t)::text AS row_json FROM {table} t "
                "ORDER BY row_json"
            )
        ]
        for table in PROTECTED_TABLES
    }


def _detail(client, headers, order_id):
    response = outbound._detail(client, headers, order_id)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _listed_order(client, headers, order_id):
    response = client.get(
        ORDERS_URL, query_string={"warehouse_id": 1}, headers=headers
    )
    assert response.status_code == 200, response.get_json()
    return next(
        item for item in response.get_json()["orders"] if item["order_id"] == order_id
    )


def _assert_fields(payload, stage):
    assert set(payload) == LOGISTICS_FIELDS
    assert payload["stage"] == stage
    assert payload["voided_by"] is None
    assert payload["voided_at"] is None
    assert payload["void_reason"] is None


def _aware(value):
    parsed = datetime.fromisoformat(value)
    assert parsed.tzinfo is not None, value
    return parsed


def _direct_scalar(sql, params):
    return loading._direct_scalar(sql, params)


def _insert_loading(connection, order_id, warehouse_id=1, *, key=None):
    with connection.cursor() as cursor:
        cursor.execute(
            f"""
            INSERT INTO {loading.LOADING_TABLE}
                (warehouse_id, order_id, client_request_id,
                 request_fingerprint, loaded_by)
            VALUES (%s, %s::uuid, %s, %s, 'admin')
            RETURNING loading_id
            """,
            (warehouse_id, order_id, key or _new_key("concurrent-loading"), "a" * 64),
        )
        return str(cursor.fetchone()[0])


def _insert_logistics(connection, order_id, stage, warehouse_id=1, *, key=None):
    cfg = STAGE_BY_NAME[stage]
    counterparty = "并发客户" if cfg["has_counterparty"] else None
    with connection.cursor() as cursor:
        cursor.execute(
            f"""
            INSERT INTO {LOGISTICS_TABLE}
                (warehouse_id, order_id, stage, client_request_id,
                 request_fingerprint, counterparty, confirmed_by)
            VALUES (%s, %s::uuid, %s, %s, %s, %s, 'admin')
            RETURNING logistics_id
            """,
            (
                warehouse_id,
                order_id,
                stage,
                key or _new_key(f"concurrent-{stage}"),
                "b" * 64,
                counterparty,
            ),
        )
        return str(cursor.fetchone()[0])


def _committed_completed_order(connection, warehouse_id=1, *, loaded=False):
    order_id = loading._insert_committed_completed_order(
        connection, warehouse_id=warehouse_id
    )
    if loaded:
        _insert_loading(connection, order_id, warehouse_id)
    return order_id


def _cleanup_orders(order_ids):
    if not order_ids:
        return
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    try:
        with connection.cursor() as cursor:
            cursor.execute(
                f"DELETE FROM {LOGISTICS_TABLE} "
                "WHERE order_id = ANY(%s::uuid[])",
                (list(order_ids),),
            )
            cursor.execute(
                f"DELETE FROM {loading.LOADING_TABLE} "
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


def _run_concurrently(actions):
    return loading._run_concurrently(actions)


def _service_detail(order_id):
    session = sessionmaker(bind=database.engine, expire_on_commit=False)()
    try:
        detail = outbound_service.get_prewarehouse_outbound_order(
            session, order_id=order_id
        )
        assert detail is not None
        return detail
    finally:
        session.close()


def test_migration_128_is_repeatable_and_has_expected_constraints():
    assert MIGRATION_128.is_file()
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
            (LOGISTICS_TABLE,),
        )
    }
    assert columns == LOGISTICS_FIELDS | {
        "warehouse_id",
        "order_id",
        "request_fingerprint",
    }
    indexes = {
        row[0]: row[1]
        for row in drawing._sql_all(
            """
            SELECT indexname, indexdef
              FROM pg_indexes
             WHERE schemaname = current_schema()
               AND tablename = %s
            """,
            (LOGISTICS_TABLE,),
        )
    }
    warehouse_key = indexes["uq_spwlog_warehouse_request"]
    assert "UNIQUE" in warehouse_key
    assert "warehouse_id, client_request_id" in warehouse_key
    live_stage = indexes["uq_spwlog_live_order_stage"]
    assert "UNIQUE" in live_stage
    assert "order_id, stage" in live_stage
    assert "voided_at IS NULL" in live_stage
    order_history = indexes["ix_spwlog_order_history"]
    assert "order_id, confirmed_at, logistics_id" in order_history
    constraints = {
        row[0]: row[1]
        for row in drawing._sql_all(
            """
            SELECT conname, contype
              FROM pg_constraint
             WHERE conrelid = %s::regclass
            """,
            (LOGISTICS_TABLE,),
        )
    }
    assert constraints["fk_spwlog_order_scope"] == "f"
    assert constraints["uq_spwlog_warehouse_request"] == "u"
    for name in (
        "ck_spwlog_stage",
        "ck_spwlog_request_id",
        "ck_spwlog_fingerprint",
        "ck_spwlog_counterparty",
        "ck_spwlog_notes",
        "ck_spwlog_confirmed_by",
        "ck_spwlog_void_binding",
    ):
        assert constraints[name] == "c", name
    comment_count = drawing._sql_one(
        """
        SELECT COUNT(*) FROM pg_description d
          JOIN pg_class c ON c.oid = d.objoid
         WHERE c.oid = %s::regclass AND d.objsubid = 0
        """,
        (LOGISTICS_TABLE,),
    )[0]
    assert comment_count == 1


def test_migration_128_checks_and_unique_indexes_reject_bad_logistics_rows():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    order_ids = []
    try:
        order_id = _committed_completed_order(connection)
        order_ids.append(order_id)
        insert_sql = f"""
            INSERT INTO {LOGISTICS_TABLE}
                (warehouse_id, order_id, stage, client_request_id,
                 request_fingerprint, counterparty, notes, confirmed_by,
                 voided_by, voided_at, void_reason)
            VALUES (%s, %s::uuid, %s, %s, %s, %s, %s, %s, %s, %s, %s)
            RETURNING logistics_id
        """

        def insert(**overrides):
            values = {
                "warehouse_id": 1,
                "order_id": order_id,
                "stage": "SHIPPED",
                "client_request_id": _new_key("check"),
                "request_fingerprint": "c" * 64,
                "counterparty": None,
                "notes": None,
                "confirmed_by": "admin",
                "voided_by": None,
                "voided_at": None,
                "void_reason": None,
            }
            values.update(overrides)
            with connection.cursor() as cursor:
                cursor.execute(
                    insert_sql,
                    (
                        values["warehouse_id"],
                        values["order_id"],
                        values["stage"],
                        values["client_request_id"],
                        values["request_fingerprint"],
                        values["counterparty"],
                        values["notes"],
                        values["confirmed_by"],
                        values["voided_by"],
                        values["voided_at"],
                        values["void_reason"],
                    ),
                )
                return str(cursor.fetchone()[0])

        invalid_rows = [
            ("bad_stage", {"stage": "LOADED"}),
            ("shipment_counterparty", {"counterparty": "不该有"}),
            ("handover_missing_counterparty", {"stage": "HANDED_OVER"}),
            ("counterparty_padding", {"stage": "HANDED_OVER", "counterparty": " 对方 "}),
            ("counterparty_blank", {"stage": "SIGNED", "counterparty": "   "}),
            ("key_blank", {"client_request_id": "   "}),
            ("key_padding", {"client_request_id": " K-1 "}),
            ("fingerprint_not_sha256", {"request_fingerprint": "z" * 64}),
            ("notes_blank", {"notes": "   "}),
            ("notes_padding", {"notes": " 备注 "}),
            ("confirmed_by_blank", {"confirmed_by": "   "}),
            ("void_partial_by", {"voided_by": "admin"}),
            ("void_partial_at", {"voided_at": datetime.now(timezone.utc)}),
            ("void_partial_reason", {"void_reason": "只有原因"}),
            (
                "void_all_blank_reason",
                {
                    "voided_by": "admin",
                    "voided_at": datetime.now(timezone.utc),
                    "void_reason": "   ",
                },
            ),
        ]
        for name, overrides in invalid_rows:
            with pytest.raises(psycopg2.Error):
                insert(**overrides)
            assert _direct_scalar(
                f"SELECT COUNT(*) FROM {LOGISTICS_TABLE} WHERE order_id = %s",
                (order_id,),
            ) == 0, name

        shared_key = _new_key("shared-key")
        live_id = insert(client_request_id=shared_key)
        with pytest.raises(psycopg2.errors.UniqueViolation):
            insert(
                stage="HANDED_OVER",
                counterparty="交接客户",
                client_request_id=shared_key,
            )
        with pytest.raises(psycopg2.errors.UniqueViolation):
            insert(client_request_id=_new_key("second-live-stage"))
        with connection.cursor() as cursor:
            with pytest.raises(psycopg2.Error):
                cursor.execute(
                    f"UPDATE {LOGISTICS_TABLE} SET voided_by = 'admin' "
                    "WHERE logistics_id = %s",
                    (live_id,),
                )
        with connection.cursor() as cursor:
            cursor.execute(
                f"""
                UPDATE {LOGISTICS_TABLE}
                   SET voided_by = 'admin',
                       voided_at = clock_timestamp(),
                       void_reason = '作废后允许新周期'
                 WHERE logistics_id = %s
                """,
                (live_id,),
            )
        second_live_id = insert(client_request_id=_new_key("second-live-cycle"))
        assert second_live_id != live_id
        assert _direct_scalar(
            f"SELECT COUNT(*) FROM {LOGISTICS_TABLE} "
            "WHERE order_id = %s AND voided_at IS NULL",
            (order_id,),
        ) == 1
    finally:
        _cleanup_orders(order_ids)
        connection.close()


def test_full_logistics_chain_read_model_audit_history_and_stock_unchanged(
    client, auth_headers
):
    outbound._seed_standard_stock(client, auth_headers)
    completed = loading._completed_order(client, auth_headers)
    order_id = completed["order_id"]
    loaded_response = loading._load(
        client,
        auth_headers,
        order_id,
        {"client_request_id": _new_key("chain-load"), "notes": "已装车"},
    )
    assert loaded_response.status_code == 201, loaded_response.get_json()
    loaded = loaded_response.get_json()
    assert loaded["logistics_status"] == "LOADED"
    assert loaded["shipment"] is None and loaded["shipment_history"] == []
    assert loaded["handover"] is None and loaded["handover_history"] == []
    assert loaded["signoff"] is None and loaded["signoff_history"] == []
    assert loaded["shipment_status"] == "NOT_SHIPPED"
    assert loaded["handover_status"] == "NOT_HANDED_OVER"
    assert loaded["signoff_status"] == "NOT_SIGNED"
    before_rows = _counts()
    before_protected = _protected_snapshot()
    before_audit = {action: _audit_count(action) for action in ALL_ACTIONS}
    events = {}
    final = None
    for cfg in STAGES:
        before_call = datetime.now(timezone.utc)
        key = f"  {_new_key(cfg['stage'])}  "
        notes = f"  {cfg['stage']} 的备注  "
        counterparty = f"  {cfg['stage']} 客户  "
        response = _confirm(
            client,
            auth_headers,
            order_id,
            cfg,
            _payload(cfg, key, notes=notes, counterparty=counterparty),
        )
        after_call = datetime.now(timezone.utc)
        assert response.status_code == 201, response.get_json()
        body = response.get_json()
        live = body[cfg["live"]]
        _assert_fields(live, cfg["stage"])
        assert live["client_request_id"] == key.strip()
        assert live["counterparty"] == (
            counterparty.strip() if cfg["has_counterparty"] else None
        )
        assert live["notes"] == notes.strip()
        assert live["confirmed_by"] == "admin"
        confirmed_at = _aware(live["confirmed_at"])
        assert before_call - timedelta(seconds=2) <= confirmed_at
        assert confirmed_at <= after_call + timedelta(seconds=2)
        assert body[cfg["status"]] == cfg["stage"]
        assert body["logistics_status"] == cfg["stage"]
        assert body[cfg["history"]] == [live]
        assert body["loading_status"] == "LOADED"
        assert body["loading"] == loaded["loading"]
        assert body["loading_history"] == loaded["loading_history"]
        events[cfg["stage"]] = live
        final = body
        assert _detail(client, auth_headers, order_id) == body
        audit = _last_audit(cfg["action"])
        assert audit[1] == "shipyard_prewarehouse_outbound_logistics"
        assert audit[2] == 0
        assert str(audit[3]) == "admin" and audit[4] == 1
        assert audit[5] == {
            "logistics_id": live["logistics_id"],
            "order_id": order_id,
            "warehouse_id": 1,
            "stage": cfg["stage"],
            "client_request_id": key.strip(),
            "counterparty": live["counterparty"],
            "notes": notes.strip(),
            "confirmed_by": "admin",
            "confirmed_at": live["confirmed_at"],
        }
        assert _audit_count(cfg["action"]) == before_audit[cfg["action"]] + 1
        time.sleep(0.01)

    assert final is not None
    for cfg in STAGES:
        assert final[cfg["live"]] == events[cfg["stage"]]
        assert final[cfg["history"]] == [events[cfg["stage"]]]
        assert final[cfg["status"]] == cfg["stage"]
    assert final["logistics_status"] == "SIGNED"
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
        assert final[field] == completed[field], field
    listed = _listed_order(client, auth_headers, order_id)
    for field in (
        "logistics_status",
        "shipment_status",
        "handover_status",
        "signoff_status",
        "shipment",
        "shipment_history",
        "handover",
        "handover_history",
        "signoff",
        "signoff_history",
        "loading_status",
        "loading",
        "loading_history",
    ):
        assert listed[field] == final[field], field
    after_rows = _counts()
    for table in LOGISTICS_TABLES:
        if table == LOGISTICS_TABLE:
            assert after_rows[table] == before_rows[table] + 3
        else:
            assert after_rows[table] == before_rows[table], table
    assert _protected_snapshot() == before_protected
    for action in VOID_ACTIONS:
        assert _audit_count(action) == before_audit[action]


def test_idempotent_replay_reuse_across_stages_orders_and_signed_is_final(
    client, auth_headers
):
    outbound._seed_standard_stock(client, auth_headers)
    _order, loaded = _loaded_order(client, auth_headers, pallet="P-1")
    order_id = loaded["order_id"]
    _other, other_loaded = _loaded_order(client, auth_headers, pallet="P-2")
    other_id = other_loaded["order_id"]
    protected = _protected_snapshot()
    counts = _counts()
    audits = {action: _audit_count(action) for action in ALL_ACTIONS}

    shipment = STAGE_BY_NAME["SHIPPED"]
    handover = STAGE_BY_NAME["HANDED_OVER"]
    signoff = STAGE_BY_NAME["SIGNED"]
    k1 = _new_key("ship")
    first_payload = {"client_request_id": f"  {k1}  ", "notes": "  发运备注  "}
    first = _confirm(client, auth_headers, order_id, shipment, first_payload)
    assert first.status_code == 201, first.get_json()
    first_body = first.get_json()
    assert first_body["shipment"]["client_request_id"] == k1
    assert first_body["shipment"]["notes"] == "发运备注"
    assert first_body["logistics_status"] == "SHIPPED"
    assert _counts()[LOGISTICS_TABLE] == counts[LOGISTICS_TABLE] + 1
    assert _audit_count(shipment["action"]) == audits[shipment["action"]] + 1

    replay = _confirm(
        client, auth_headers, order_id, shipment, {"client_request_id": k1, "notes": "发运备注"}
    )
    assert replay.status_code == 200, replay.get_json()
    assert replay.get_json() == first_body
    assert _counts()[LOGISTICS_TABLE] == counts[LOGISTICS_TABLE] + 1
    assert _audit_count(shipment["action"]) == audits[shipment["action"]] + 1

    for payload in (
        {"client_request_id": k1, "notes": "改了备注"},
        {"client_request_id": k1, "notes": None},
    ):
        _expect_conflict(
            _confirm(client, auth_headers, order_id, shipment, payload),
            "IDEMPOTENCY_KEY_REUSED",
        )
    cross_order = _confirm(
        client, auth_headers, other_id, shipment, {"client_request_id": k1, "notes": "发运备注"}
    )
    _expect_conflict(cross_order, "IDEMPOTENCY_KEY_REUSED")
    _expect_conflict(
        _confirm(
            client,
            auth_headers,
            order_id,
            handover,
            {"client_request_id": k1, "counterparty": "交接客户"},
        ),
        "IDEMPOTENCY_KEY_REUSED",
    )
    _expect_conflict(
        _confirm(
            client,
            auth_headers,
            order_id,
            shipment,
            {"client_request_id": _new_key("ship-other-key")},
        ),
        "ALREADY_SHIPPED",
    )
    assert _counts()[LOGISTICS_TABLE] == counts[LOGISTICS_TABLE] + 1
    assert _detail(client, auth_headers, order_id) == first_body

    k2 = _new_key("handover")
    h1 = _confirm(
        client,
        auth_headers,
        order_id,
        handover,
        {"client_request_id": k2, "counterparty": "交接客户"},
    )
    assert h1.status_code == 201, h1.get_json()
    _expect_conflict(
        _confirm(
            client,
            auth_headers,
            order_id,
            handover,
            {"client_request_id": k2, "counterparty": "另一个交接客户"},
        ),
        "IDEMPOTENCY_KEY_REUSED",
    )
    assert len(_detail(client, auth_headers, order_id)["handover_history"]) == 1
    k3 = _new_key("signoff")
    s1 = _confirm(
        client,
        auth_headers,
        order_id,
        signoff,
        {"client_request_id": k3, "counterparty": "签收客户"},
    )
    assert s1.status_code == 201, s1.get_json()
    signed = s1.get_json()
    assert signed["logistics_status"] == "SIGNED"
    assert len(signed["shipment_history"]) == 1
    assert len(signed["handover_history"]) == 1
    assert len(signed["signoff_history"]) == 1
    assert _counts()[LOGISTICS_TABLE] == counts[LOGISTICS_TABLE] + 3

    old_handover_replay = _confirm(
        client,
        auth_headers,
        order_id,
        handover,
        {"client_request_id": k2, "counterparty": "交接客户"},
    )
    assert old_handover_replay.status_code == 200
    assert old_handover_replay.get_json() == signed
    assert _audit_count(handover["action"]) == audits[handover["action"]] + 1

    detail_before_final = _detail(client, auth_headers, order_id)
    assert detail_before_final == signed
    counts_before_final = _counts()
    audits_before_final = {action: _audit_count(action) for action in ALL_ACTIONS}

    # SIGNED is final: a valid reason, invalid bodies and repeats all get the
    # same 409 without audit, history, logistics or stock-summary changes.
    for payload in (
        {"reason": "  签收后不能撤销  "},
        {"reason": "重复点击"},
        None,
        [],
        {},
        {"reason": "   "},
        {"reason": "撤销", "extra": 1},
    ):
        body = _expect_conflict(
            _void(client, auth_headers, order_id, signoff, payload),
            "SIGNED_IS_FINAL",
        )
        assert body["message"]
    _expect_conflict(
        _void(client, auth_headers, order_id, handover, {"reason": "仍有签收"}),
        "LATER_LOGISTICS_STAGE_EXISTS",
    )
    _expect_conflict(
        _void(client, auth_headers, order_id, shipment, {"reason": "仍有交接"}),
        "LATER_LOGISTICS_STAGE_EXISTS",
    )
    assert _detail(client, auth_headers, order_id) == detail_before_final
    assert _counts() == counts_before_final
    assert {
        action: _audit_count(action) for action in ALL_ACTIONS
    } == audits_before_final
    assert _protected_snapshot() == protected
    assert loaded["loading"]["loading_id"] == detail_before_final["loading"]["loading_id"]


def test_non_final_stage_void_and_resign_cycles_still_work(client, auth_headers):
    outbound._seed_standard_stock(client, auth_headers)
    _completed, loaded = _loaded_order(client, auth_headers, pallet="P-2")
    order_id = loaded["order_id"]
    protected = _protected_snapshot()
    base_counts = _counts()
    base_audits = {action: _audit_count(action) for action in ALL_ACTIONS}
    shipment = STAGE_BY_NAME["SHIPPED"]
    handover = STAGE_BY_NAME["HANDED_OVER"]
    signoff = STAGE_BY_NAME["SIGNED"]

    ship_key = _new_key("cycle-ship-1")
    shipped = _confirm(
        client,
        auth_headers,
        order_id,
        shipment,
        {"client_request_id": ship_key, "notes": "第一次发运"},
    )
    assert shipped.status_code == 201, shipped.get_json()
    hand_key = _new_key("cycle-hand-1")
    handed = _confirm(
        client,
        auth_headers,
        order_id,
        handover,
        {"client_request_id": hand_key, "counterparty": "第一任交接客户"},
    )
    assert handed.status_code == 201, handed.get_json()
    first_handover = handed.get_json()["handover"]
    _expect_conflict(
        _void(client, auth_headers, order_id, shipment, {"reason": "交接仍有效"}),
        "LATER_LOGISTICS_STAGE_EXISTS",
    )

    voided_handover = _void(
        client, auth_headers, order_id, handover, {"reason": "  交接信息有误  "}
    )
    assert voided_handover.status_code == 200, voided_handover.get_json()
    body = voided_handover.get_json()
    assert body["logistics_status"] == "SHIPPED"
    assert body["handover"] is None and body["handover_status"] == "NOT_HANDED_OVER"
    assert body["signoff"] is None and body["signoff_status"] == "NOT_SIGNED"
    assert body["shipment"] == shipped.get_json()["shipment"]
    assert len(body["handover_history"]) == 1
    history = body["handover_history"][0]
    assert history["logistics_id"] == first_handover["logistics_id"]
    assert history["voided_by"] == "admin"
    assert history["void_reason"] == "交接信息有误"
    _aware(history["voided_at"])

    # A replay of the voided handover key is a no-op returning current detail;
    # a new key creates the next live handover cycle and keeps the history row.
    counts_after_handover_void = _counts()
    replay = _confirm(
        client,
        auth_headers,
        order_id,
        handover,
        {"client_request_id": hand_key, "counterparty": "第一任交接客户"},
    )
    assert replay.status_code == 200, replay.get_json()
    assert replay.get_json() == body
    assert _counts() == counts_after_handover_void
    handover2 = _confirm(
        client,
        auth_headers,
        order_id,
        handover,
        {"client_request_id": _new_key("cycle-hand-2"), "counterparty": "第二任交接客户"},
    )
    assert handover2.status_code == 201, handover2.get_json()
    assert handover2.get_json()["handover_history"][0] == history
    voided_handover2 = _void(
        client, auth_headers, order_id, handover, {"reason": "再次纠错"}
    )
    assert voided_handover2.status_code == 200, voided_handover2.get_json()
    assert len(voided_handover2.get_json()["handover_history"]) == 2

    voided_shipment = _void(
        client, auth_headers, order_id, shipment, {"reason": "发运信息有误"}
    )
    assert voided_shipment.status_code == 200, voided_shipment.get_json()
    body = voided_shipment.get_json()
    assert body["logistics_status"] == "LOADED"
    assert body["shipment"] is None and body["shipment_status"] == "NOT_SHIPPED"
    assert body["handover"] is None and body["signoff"] is None
    assert body["shipment_history"][0]["voided_by"] == "admin"
    assert body["shipment_history"][0]["void_reason"] == "发运信息有误"
    assert body["shipment_history"][0]["voided_at"] is not None
    counts_after_shipment_void = _counts()
    replay = _confirm(
        client,
        auth_headers,
        order_id,
        shipment,
        {"client_request_id": ship_key, "notes": "第一次发运"},
    )
    assert replay.status_code == 200, replay.get_json()
    assert replay.get_json() == body
    assert _counts() == counts_after_shipment_void

    # New keys complete the chain again; SIGNED remains reachable and final.
    assert _confirm(
        client,
        auth_headers,
        order_id,
        shipment,
        {"client_request_id": _new_key("cycle-ship-2"), "notes": "第二次发运"},
    ).status_code == 201
    assert _confirm(
        client,
        auth_headers,
        order_id,
        handover,
        {"client_request_id": _new_key("cycle-hand-3"), "counterparty": "第三任交接客户"},
    ).status_code == 201
    signed = _confirm(
        client,
        auth_headers,
        order_id,
        signoff,
        {"client_request_id": _new_key("cycle-sign-1"), "counterparty": "签收客户"},
    )
    assert signed.status_code == 201, signed.get_json()
    final = signed.get_json()
    assert final["logistics_status"] == "SIGNED"
    assert [len(final[cfg["history"]]) for cfg in STAGES] == [2, 3, 1]
    assert _counts()[LOGISTICS_TABLE] == base_counts[LOGISTICS_TABLE] + 6
    assert _audit_count(shipment["action"]) == base_audits[shipment["action"]] + 2
    assert _audit_count(handover["action"]) == base_audits[handover["action"]] + 3
    assert _audit_count(signoff["action"]) == base_audits[signoff["action"]] + 1
    assert _audit_count(shipment["void_action"]) == base_audits[shipment["void_action"]] + 1
    assert _audit_count(handover["void_action"]) == base_audits[handover["void_action"]] + 2
    assert _audit_count(signoff["void_action"]) == base_audits[signoff["void_action"]]
    assert _protected_snapshot() == protected


def test_legacy_voided_signed_row_stays_readable_as_handed_over(client, auth_headers):
    outbound._seed_standard_stock(client, auth_headers)
    _completed, loaded = _loaded_order(client, auth_headers)
    order_id = loaded["order_id"]
    for cfg in STAGES:
        response = _confirm(
            client, auth_headers, order_id, cfg, _payload(cfg, _new_key(cfg["stage"]))
        )
        assert response.status_code == 201, response.get_json()
    signed = _detail(client, auth_headers, order_id)
    logistics_id = signed["signoff"]["logistics_id"]

    # Simulate a legacy row voided before SIGNED became final: direct SQL is
    # the only way to produce it now; the read model must still ignore it.
    drawing._sql_exec(
        f"UPDATE {LOGISTICS_TABLE} "
        "SET voided_by = %s, voided_at = clock_timestamp(), void_reason = %s "
        "WHERE logistics_id = %s",
        ("legacy-operator", "历史封口前作废", logistics_id),
    )

    legacy = _detail(client, auth_headers, order_id)
    assert legacy["logistics_status"] == "HANDED_OVER"
    assert legacy["signoff_status"] == "NOT_SIGNED" and legacy["signoff"] is None
    assert legacy["handover"] == signed["handover"]
    assert legacy["shipment"] == signed["shipment"]
    history = legacy["signoff_history"]
    assert len(history) == 1
    assert history[0]["logistics_id"] == logistics_id
    assert history[0]["voided_by"] == "legacy-operator"
    assert history[0]["void_reason"] == "历史封口前作废"
    _aware(history[0]["voided_at"])
    assert history[0]["stage"] == "SIGNED"
    assert history[0]["confirmed_by"] == signed["signoff"]["confirmed_by"]


def test_stage_prerequisites_and_live_stage_conflicts_do_not_write(
    client, auth_headers
):
    outbound._seed_standard_stock(client, auth_headers)
    completed = loading._completed_order(client, auth_headers)
    order_id = completed["order_id"]
    protected = _protected_snapshot()
    early_keys = {}
    for cfg in STAGES:
        key = _new_key(f"early-{cfg['stage']}")
        early_keys[cfg["stage"]] = key
        _expect_conflict(
            _confirm(client, auth_headers, order_id, cfg, _payload(cfg, key)),
            cfg["requires"],
        )
    assert _counts()[LOGISTICS_TABLE] == 0
    for cfg in STAGES:
        assert _audit_count(cfg["action"]) == 0
    before_failures = _detail(client, auth_headers, order_id)
    assert before_failures == {
        key: value for key, value in completed.items() if key != "confirmation"
    }
    assert before_failures["logistics_status"] == "NOT_LOADED"
    assert before_failures["shipment"] is None
    loaded = loading._load(
        client, auth_headers, order_id, {"client_request_id": _new_key("load")}
    )
    assert loaded.status_code == 201
    handover = STAGE_BY_NAME["HANDED_OVER"]
    signoff = STAGE_BY_NAME["SIGNED"]
    shipment = STAGE_BY_NAME["SHIPPED"]
    _expect_conflict(
        _confirm(
            client,
            auth_headers,
            order_id,
            handover,
            _payload(handover, early_keys["HANDED_OVER"]),
        ),
        "HANDOVER_REQUIRES_SHIPMENT",
    )
    _expect_conflict(
        _confirm(
            client,
            auth_headers,
            order_id,
            signoff,
            _payload(signoff, _new_key("signoff-too-early")),
        ),
        "SIGNOFF_REQUIRES_HANDOVER",
    )

    shipped = _confirm(
        client,
        auth_headers,
        order_id,
        shipment,
        _payload(shipment, _new_key("ship")),
    )
    assert shipped.status_code == 201, shipped.get_json()
    _expect_conflict(
        _confirm(
            client,
            auth_headers,
            order_id,
            signoff,
            _payload(signoff, _new_key("signoff-before-handover")),
        ),
        "SIGNOFF_REQUIRES_HANDOVER",
    )
    _expect_conflict(
        _confirm(
            client,
            auth_headers,
            order_id,
            shipment,
            _payload(shipment, _new_key("ship-second-key")),
        ),
        "ALREADY_SHIPPED",
    )

    handed = _confirm(
        client,
        auth_headers,
        order_id,
        handover,
        _payload(handover, early_keys["HANDED_OVER"]),
    )
    assert handed.status_code == 201, handed.get_json()
    _expect_conflict(
        _confirm(
            client,
            auth_headers,
            order_id,
            handover,
            _payload(handover, _new_key("handover-second-key")),
        ),
        "ALREADY_HANDED_OVER",
    )
    _expect_conflict(
        _confirm(
            client,
            auth_headers,
            order_id,
            shipment,
            _payload(shipment, _new_key("ship-third-key")),
        ),
        "ALREADY_SHIPPED",
    )
    signed = _confirm(
        client,
        auth_headers,
        order_id,
        signoff,
        _payload(signoff, _new_key("signoff")),
    )
    assert signed.status_code == 201, signed.get_json()
    _expect_conflict(
        _confirm(
            client,
            auth_headers,
            order_id,
            signoff,
            _payload(signoff, _new_key("signoff-second-key")),
        ),
        "ALREADY_SIGNED",
    )
    _expect_conflict(
        _confirm(
            client,
            auth_headers,
            order_id,
            handover,
            _payload(handover, _new_key("handover-third-key")),
        ),
        "ALREADY_HANDED_OVER",
    )
    final = _detail(client, auth_headers, order_id)
    assert final["logistics_status"] == "SIGNED"
    assert [len(final[cfg["history"]]) for cfg in STAGES] == [1, 1, 1]
    assert _counts()[LOGISTICS_TABLE] == 3
    for cfg in STAGES:
        assert _audit_count(cfg["action"]) == 1
    assert _protected_snapshot() == protected


def test_payload_validation_length_limits_and_normalization(client, auth_headers):
    outbound._seed_standard_stock(client, auth_headers)
    _completed, loaded = _loaded_order(client, auth_headers)
    order_id = loaded["order_id"]
    protected = _protected_snapshot()
    rows_before = _counts()
    audit_before = {action: _audit_count(action) for action in ALL_ACTIONS}
    cases = []
    for cfg in STAGES:
        key = _new_key(f"invalid-{cfg['stage']}")
        valid = _payload(cfg, key)
        missing_key = dict(valid)
        missing_key.pop("client_request_id")
        cases.extend(
            [
                (cfg, "body_null", None, "body"),
                (cfg, "body_list", [], "body"),
                (cfg, "body_string", "bad", "body"),
                (cfg, "missing_key", missing_key, "client_request_id"),
                (cfg, "null_key", {**valid, "client_request_id": None}, "client_request_id"),
                (cfg, "bool_key", {**valid, "client_request_id": True}, "client_request_id"),
                (cfg, "number_key", {**valid, "client_request_id": 7}, "client_request_id"),
                (cfg, "blank_key", {**valid, "client_request_id": "   "}, "client_request_id"),
                (cfg, "long_key", {**valid, "client_request_id": "K" * 256}, "client_request_id"),
                (cfg, "nul_key", {**valid, "client_request_id": "K\x00"}, "client_request_id"),
                (cfg, "number_notes", {**valid, "notes": 7}, "notes"),
                (cfg, "bool_notes", {**valid, "notes": False}, "notes"),
                (cfg, "list_notes", {**valid, "notes": []}, "notes"),
                (cfg, "long_notes", {**valid, "notes": "N" * 501}, "notes"),
                (cfg, "nul_notes", {**valid, "notes": "N\x00"}, "notes"),
                (cfg, "unknown_field", {**valid, "extra": 1}, "extra"),
            ]
        )
        if cfg["has_counterparty"]:
            no_counterparty = dict(valid)
            no_counterparty.pop("counterparty")
            cases.extend(
                [
                    (cfg, "missing_counterparty", no_counterparty, "counterparty"),
                    (cfg, "null_counterparty", {**valid, "counterparty": None}, "counterparty"),
                    (cfg, "number_counterparty", {**valid, "counterparty": 1}, "counterparty"),
                    (cfg, "blank_counterparty", {**valid, "counterparty": "   "}, "counterparty"),
                    (cfg, "long_counterparty", {**valid, "counterparty": "C" * 101}, "counterparty"),
                    (cfg, "nul_counterparty", {**valid, "counterparty": "C\x00"}, "counterparty"),
                    (cfg, "shipment_only_field", {**valid, "loaded_at": "2020-01-01"}, "loaded_at"),
                ]
            )
        else:
            cases.extend(
                [
                    (
                        cfg,
                        "shipment_counterparty_forbidden",
                        {**valid, "counterparty": "不该收"},
                        "counterparty",
                    ),
                    (
                        cfg,
                        "shipment_counterparty_null_forbidden",
                        {**valid, "counterparty": None},
                        "counterparty",
                    ),
                ]
            )
    for cfg, name, payload, field in cases:
        response = _confirm(client, auth_headers, order_id, cfg, payload)
        _expect_invalid(response, field)
        assert _counts() == rows_before, name
        assert _protected_snapshot() == protected, name
        for action in ALL_ACTIONS:
            assert _audit_count(action) == audit_before[action], (name, action)
    assert _detail(client, auth_headers, order_id) == loaded

    long_ship_key = "S" * 255
    long_handover_key = "H" * 255
    long_signoff_key = "G" * 255
    shipment = STAGE_BY_NAME["SHIPPED"]
    handover = STAGE_BY_NAME["HANDED_OVER"]
    signoff = STAGE_BY_NAME["SIGNED"]
    shipped = _confirm(
        client,
        auth_headers,
        order_id,
        shipment,
        {"client_request_id": f"  {long_ship_key}  ", "notes": f"  {'N' * 500}  "},
    )
    assert shipped.status_code == 201, shipped.get_json()
    assert shipped.get_json()["shipment"]["client_request_id"] == long_ship_key
    assert shipped.get_json()["shipment"]["notes"] == "N" * 500
    handed = _confirm(
        client,
        auth_headers,
        order_id,
        handover,
        {
            "client_request_id": long_handover_key,
            "counterparty": f"  {'C' * 100}  ",
            "notes": "   ",
        },
    )
    assert handed.status_code == 201, handed.get_json()
    assert handed.get_json()["handover"]["counterparty"] == "C" * 100
    assert handed.get_json()["handover"]["notes"] is None
    signed = _confirm(
        client,
        auth_headers,
        order_id,
        signoff,
        {
            "client_request_id": long_signoff_key,
            "counterparty": f"  {'签' * 100}  ",
            "notes": f"  {'字' * 500}  ",
        },
    )
    assert signed.status_code == 201, signed.get_json()
    assert signed.get_json()["signoff"]["counterparty"] == "签" * 100
    assert signed.get_json()["signoff"]["notes"] == "字" * 500
    assert _counts()[LOGISTICS_TABLE] == rows_before[LOGISTICS_TABLE] + 3
    for cfg in STAGES:
        assert _audit_count(cfg["action"]) == audit_before[cfg["action"]] + 1
    assert _protected_snapshot() == protected


def test_void_rules_reason_validation_later_stage_guard_and_signed_final(
    client, auth_headers
):
    outbound._seed_standard_stock(client, auth_headers)
    _completed, loaded = _loaded_order(client, auth_headers)
    order_id = loaded["order_id"]
    protected = _protected_snapshot()
    shipment = STAGE_BY_NAME["SHIPPED"]
    handover = STAGE_BY_NAME["HANDED_OVER"]
    signoff = STAGE_BY_NAME["SIGNED"]
    invalid_reasons = [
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
        ("unknown_field", {"reason": "撤销", "stage": "SIGNED"}, "stage"),
    ]
    # Invalid bodies are still validated (422) for a stage that is not sealed.
    counts_before_invalid = _counts()
    audits_before_invalid = {action: _audit_count(action) for action in ALL_ACTIONS}
    for name, payload, field in invalid_reasons:
        response = _void(client, auth_headers, order_id, shipment, payload)
        _expect_invalid(response, field)
        assert _detail(client, auth_headers, order_id) == loaded, name
    assert _counts() == counts_before_invalid
    assert {
        action: _audit_count(action) for action in ALL_ACTIONS
    } == audits_before_invalid
    assert _protected_snapshot() == protected

    for cfg in STAGES:
        _expect_conflict(
            _void(client, auth_headers, order_id, cfg, {"reason": "尚无可撤销记录"}),
            cfg["not_live"],
        )
    assert _detail(client, auth_headers, order_id) == loaded
    for cfg in STAGES:
        response = _confirm(
            client, auth_headers, order_id, cfg, _payload(cfg, _new_key(cfg["stage"]))
        )
        assert response.status_code == 201, response.get_json()
    signed = _detail(client, auth_headers, order_id)
    assert signed["logistics_status"] == "SIGNED"
    _expect_conflict(
        _void(client, auth_headers, order_id, shipment, {"reason": "不能跳级"}),
        "LATER_LOGISTICS_STAGE_EXISTS",
    )
    _expect_conflict(
        _void(client, auth_headers, order_id, handover, {"reason": "不能跳级"}),
        "LATER_LOGISTICS_STAGE_EXISTS",
    )
    assert _detail(client, auth_headers, order_id) == signed
    assert _counts()[LOGISTICS_TABLE] == 3

    # Once live SIGNED exists, seal wins over body validation: every attempt
    # is 409 SIGNED_IS_FINAL with no history/void/audit/stock-summary change.
    counts_before_sealed = _counts()
    audits_before_sealed = {action: _audit_count(action) for action in ALL_ACTIONS}
    for name, payload, _field in invalid_reasons:
        response = _void(client, auth_headers, order_id, signoff, payload)
        _expect_conflict(response, "SIGNED_IS_FINAL")
        assert _detail(client, auth_headers, order_id) == signed, name
    body = _expect_conflict(
        _void(client, auth_headers, order_id, signoff, {"reason": "  客户撤回签收  "}),
        "SIGNED_IS_FINAL",
    )
    assert body["message"]
    _expect_conflict(
        _void(client, auth_headers, order_id, signoff, {"reason": "重复点击"}),
        "SIGNED_IS_FINAL",
    )
    assert _detail(client, auth_headers, order_id) == signed
    assert _counts() == counts_before_sealed
    assert {
        action: _audit_count(action) for action in ALL_ACTIONS
    } == audits_before_sealed
    assert _protected_snapshot() == protected


def test_unload_guard_blocked_until_shipment_void_and_preserves_rows(
    client, auth_headers
):
    outbound._seed_standard_stock(client, auth_headers)
    _completed, loaded = _loaded_order(client, auth_headers)
    order_id = loaded["order_id"]
    protected = _protected_snapshot()
    load_audits = _audit_count(loading.LOAD_ACTION)
    unload_audits = _audit_count(loading.UNLOAD_ACTION)
    shipment = STAGE_BY_NAME["SHIPPED"]
    handover = STAGE_BY_NAME["HANDED_OVER"]
    shipped = _confirm(
        client, auth_headers, order_id, shipment, _payload(shipment, _new_key("ship"))
    )
    assert shipped.status_code == 201, shipped.get_json()
    shipped_body = shipped.get_json()
    counts_after_ship = _counts()
    _expect_conflict(
        loading._unload(client, auth_headers, order_id, {"reason": "发运后不能直接卸车"}),
        "ORDER_ALREADY_SHIPPED",
    )
    assert _detail(client, auth_headers, order_id) == shipped_body
    assert _counts() == counts_after_ship
    assert _audit_count(loading.UNLOAD_ACTION) == unload_audits
    assert _protected_snapshot() == protected

    handed = _confirm(
        client,
        auth_headers,
        order_id,
        handover,
        _payload(handover, _new_key("handover")),
    )
    assert handed.status_code == 201, handed.get_json()
    counts_before_voids = _counts()
    before_voids = _detail(client, auth_headers, order_id)
    _expect_conflict(
        loading._unload(client, auth_headers, order_id, {"reason": "仍然不能卸车"}),
        "ORDER_ALREADY_SHIPPED",
    )
    assert _detail(client, auth_headers, order_id) == before_voids
    assert _counts() == counts_before_voids
    response = _void(client, auth_headers, order_id, handover, {"reason": "撤销交接"})
    assert response.status_code == 200, response.get_json()
    after_voids = _detail(client, auth_headers, order_id)
    assert after_voids["logistics_status"] == "SHIPPED"
    _expect_conflict(
        loading._unload(client, auth_headers, order_id, {"reason": "发运仍有效"}),
        "ORDER_ALREADY_SHIPPED",
    )
    assert _detail(client, auth_headers, order_id) == after_voids
    voided_shipment = _void(
        client, auth_headers, order_id, shipment, {"reason": "撤销售后发运"}
    )
    assert voided_shipment.status_code == 200, voided_shipment.get_json()
    before_unload = voided_shipment.get_json()
    assert before_unload["logistics_status"] == "LOADED"
    assert before_unload["loading_status"] == "LOADED"
    assert len(before_unload["shipment_history"]) == 1
    assert before_unload["shipment_history"][0]["voided_at"] is not None
    unloaded = loading._unload(
        client, auth_headers, order_id, {"reason": "  发运作废后卸车  "}
    )
    assert unloaded.status_code == 200, unloaded.get_json()
    body = unloaded.get_json()
    assert body["logistics_status"] == "NOT_LOADED"
    assert body["loading_status"] == "NOT_LOADED" and body["loading"] is None
    assert body["loading_history"][0]["void_reason"] == "发运作废后卸车"
    assert len(body["loading_history"]) == 1
    assert body["shipment"] is None and len(body["shipment_history"]) == 1
    assert body["handover"] is None and len(body["handover_history"]) == 1
    assert body["signoff"] is None and body["signoff_history"] == []
    final_counts = _counts()
    for table in LOGISTICS_TABLES:
        assert final_counts[table] == counts_before_voids[table], table
    assert _audit_count(loading.UNLOAD_ACTION) == unload_audits + 1
    assert _audit_count(loading.LOAD_ACTION) == load_audits
    assert _protected_snapshot() == protected


def test_permissions_roles_warehouse_scope_and_unknowns(client, auth_headers, app):
    outbound._seed_standard_stock(client, auth_headers)
    _completed, loaded = _loaded_order(client, auth_headers)
    order_id = loaded["order_id"]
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

    for cfg in STAGES:
        for action in ("create", "void"):
            url = _url(cfg, order_id, "" if action == "create" else "/void")
            payload = _payload(cfg, _new_key("anonymous")) if action == "create" else {"reason": "匿名"}
            assert anonymous.post(url, json=payload).status_code == 401
        for reader in (viewer, receiver):
            denied_create = _confirm(
                client, reader, order_id, cfg, _payload(cfg, _new_key("role-denied"))
            )
            assert denied_create.status_code == 403
            assert denied_create.get_json()["error"] == "role_forbidden"
            denied_void = _void(client, reader, order_id, cfg, {"reason": "角色不允许"})
            assert denied_void.status_code == 403
            assert denied_void.get_json()["error"] == "role_forbidden"
        for blocked in (no_page, wrong_page):
            denied_create = _confirm(
                client, blocked, order_id, cfg, _payload(cfg, _new_key("page-denied"))
            )
            assert denied_create.status_code == 403, denied_create.get_json()
            assert denied_create.get_json()["error"] == "Permission denied"
            assert denied_create.get_json()["page_key"] == "shipyard-outbound"
            denied_void = _void(client, blocked, order_id, cfg, {"reason": "页面不允许"})
            assert denied_void.status_code == 403, denied_void.get_json()
            assert denied_void.get_json()["error"] == "Permission denied"
            assert denied_void.get_json()["page_key"] == "shipyard-outbound"
        for target in (order_id, missing_order):
            denied_create = _confirm(
                client, scoped_other, target, cfg, _payload(cfg, _new_key("cross-denied"))
            )
            assert denied_create.status_code == 403, denied_create.get_json()
            assert denied_create.get_json() == {"error": "Access denied for this warehouse"}
            denied_void = _void(
                client, scoped_other, target, cfg, {"reason": "跨仓不允许"}
            )
            assert denied_void.status_code == 403, denied_void.get_json()
            assert denied_void.get_json() == {"error": "Access denied for this warehouse"}
        for action in ("create", "void"):
            if action == "create":
                missing_response = _confirm(
                    client, auth_headers, missing_order, cfg, _payload(cfg, _new_key("missing"))
                )
            else:
                missing_response = _void(
                    client, auth_headers, missing_order, cfg, {"reason": "未知订单"}
                )
            assert missing_response.status_code == 404, missing_response.get_json()
            assert missing_response.get_json()["error"] == "prewarehouse_outbound_not_found"
    assert _detail(client, auth_headers, order_id) == loaded
    assert _counts()[LOGISTICS_TABLE] == 0

    shipment = STAGE_BY_NAME["SHIPPED"]
    handover = STAGE_BY_NAME["HANDED_OVER"]
    signoff = STAGE_BY_NAME["SIGNED"]
    by_outbound = _confirm(
        client, outbound_user, order_id, shipment, _payload(shipment, _new_key("actor-ship"))
    )
    assert by_outbound.status_code == 201, by_outbound.get_json()
    assert by_outbound.get_json()["shipment"]["confirmed_by"] != "admin"
    actor_ship = by_outbound.get_json()["shipment"]["confirmed_by"]
    assert str(_last_audit(shipment["action"])[3]) == actor_ship

    # Non-final stages still allow role-authorized void and a new cycle.
    voided_ship = _void(
        client, manager, order_id, shipment, {"reason": "发运角色可撤销"}
    )
    assert voided_ship.status_code == 200, voided_ship.get_json()
    assert voided_ship.get_json()["logistics_status"] == "LOADED"
    assert voided_ship.get_json()["shipment_history"][0]["voided_by"] != "admin"
    by_outbound = _confirm(
        client,
        outbound_user,
        order_id,
        shipment,
        _payload(shipment, _new_key("actor-ship-2")),
    )
    assert by_outbound.status_code == 201, by_outbound.get_json()
    by_manager = _confirm(
        client, manager, order_id, handover, _payload(handover, _new_key("actor-handover"))
    )
    assert by_manager.status_code == 201, by_manager.get_json()
    assert by_manager.get_json()["handover"]["confirmed_by"] != "admin"
    voided_hand = _void(
        client, outbound_user, order_id, handover, {"reason": "交接角色可撤销"}
    )
    assert voided_hand.status_code == 200, voided_hand.get_json()
    assert voided_hand.get_json()["logistics_status"] == "SHIPPED"
    assert voided_hand.get_json()["handover_history"][0]["voided_by"] != "admin"
    by_manager = _confirm(
        client,
        manager,
        order_id,
        handover,
        _payload(handover, _new_key("actor-handover-2")),
    )
    assert by_manager.status_code == 201, by_manager.get_json()
    by_outbound = _confirm(
        client, outbound_user, order_id, signoff, _payload(signoff, _new_key("actor-signoff"))
    )
    assert by_outbound.status_code == 201, by_outbound.get_json()
    assert by_outbound.get_json()["signoff"]["confirmed_by"] != "admin"
    signed = by_outbound.get_json()
    counts_before_final = _counts()
    denied_final = _void(
        client, manager, order_id, signoff, {"reason": "角色允许也不能撤签收"}
    )
    _expect_conflict(denied_final, "SIGNED_IS_FINAL")
    assert _detail(client, auth_headers, order_id) == signed
    assert _counts() == counts_before_final
    final = _detail(client, auth_headers, order_id)
    assert final["logistics_status"] == "SIGNED"
    assert _counts()[LOGISTICS_TABLE] == 5


def test_same_request_key_is_scoped_to_warehouse():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    order_ids = []
    try:
        first = _committed_completed_order(connection, warehouse_id=1, loaded=True)
        second = _committed_completed_order(connection, warehouse_id=2, loaded=True)
        third = _committed_completed_order(connection, warehouse_id=2, loaded=True)
        order_ids.extend([first, second, third])
        shipment = STAGE_BY_NAME["SHIPPED"]
        key = _new_key("warehouse-key")
        payload = {"client_request_id": key}

        def call(order_id):
            session = sessionmaker(bind=database.engine, expire_on_commit=False)()
            try:
                return outbound_service.confirm_prewarehouse_outbound_shipment(
                    session,
                    order_id=order_id,
                    payload=payload,
                    confirmed_by="admin",
                )
            finally:
                session.close()

        first_detail, first_created = call(first)
        second_detail, second_created = call(second)
        assert first_created is True and second_created is True
        assert first_detail["warehouse_id"] == 1
        assert second_detail["warehouse_id"] == 2
        assert (
            first_detail["shipment"]["logistics_id"]
            != second_detail["shipment"]["logistics_id"]
        )
        with pytest.raises(PreWarehouseOutboundConflictError) as exc_info:
            call(third)
        assert exc_info.value.details["reason"] == "IDEMPOTENCY_KEY_REUSED"
        assert _direct_scalar(
            f"SELECT COUNT(*) FROM {LOGISTICS_TABLE} WHERE client_request_id = %s", (key,)
        ) == 2
        replay_detail, replay_created = call(second)
        assert replay_created is False
        assert replay_detail == second_detail
    finally:
        _cleanup_orders(order_ids)
        connection.close()


def test_audit_failure_rolls_back_logistics_create_and_void(
    client, auth_headers, monkeypatch
):
    outbound._seed_standard_stock(client, auth_headers)
    _completed, loaded = _loaded_order(client, auth_headers)
    order_id = loaded["order_id"]
    protected = _protected_snapshot()
    shipment = STAGE_BY_NAME["SHIPPED"]
    handover = STAGE_BY_NAME["HANDED_OVER"]
    base_counts = _counts()
    audits = {action: _audit_count(action) for action in ALL_ACTIONS}

    def fail_audit(*args, **kwargs):
        raise RuntimeError("B184 synthetic audit failure")

    monkeypatch.setattr(outbound_service, "write_audit_log", fail_audit)
    with pytest.raises(RuntimeError, match="B184 synthetic audit failure"):
        _confirm(
            client, auth_headers, order_id, shipment, _payload(shipment, _new_key("audit-fail-ship"))
        )
    assert _counts() == base_counts
    for action in ALL_ACTIONS:
        assert _audit_count(action) == audits[action]
    assert _detail(client, auth_headers, order_id) == loaded
    monkeypatch.undo()

    shipped = _confirm(
        client, auth_headers, order_id, shipment, _payload(shipment, _new_key("audit-ok-ship"))
    )
    assert shipped.status_code == 201, shipped.get_json()
    shipped_body = shipped.get_json()
    counts_after_ship = _counts()
    with monkeypatch.context() as patch:
        patch.setattr(outbound_service, "write_audit_log", fail_audit)
        with pytest.raises(RuntimeError, match="B184 synthetic audit failure"):
            _confirm(
                client, auth_headers, order_id, handover, _payload(handover, _new_key("audit-fail-handover"))
            )
    assert _counts() == counts_after_ship
    assert _audit_count(handover["action"]) == audits[handover["action"]]
    assert _detail(client, auth_headers, order_id) == shipped_body
    monkeypatch.undo()

    handed = _confirm(
        client, auth_headers, order_id, handover, _payload(handover, _new_key("audit-ok-handover"))
    )
    assert handed.status_code == 201, handed.get_json()
    handed_body = handed.get_json()
    counts_after_handover = _counts()
    with monkeypatch.context() as patch:
        patch.setattr(outbound_service, "write_audit_log", fail_audit)
        with pytest.raises(RuntimeError, match="B184 synthetic audit failure"):
            _void(client, auth_headers, order_id, handover, {"reason": "审计失败不能作废"})
    assert _counts() == counts_after_handover
    assert _audit_count(handover["void_action"]) == audits[handover["void_action"]]
    assert _detail(client, auth_headers, order_id) == handed_body
    monkeypatch.undo()

    voided = _void(client, auth_headers, order_id, handover, {"reason": "失败回滚后可重试"})
    assert voided.status_code == 200, voided.get_json()
    assert voided.get_json()["logistics_status"] == "SHIPPED"
    assert _audit_count(handover["void_action"]) == audits[handover["void_action"]] + 1
    assert _audit_count(handover["action"]) == audits[handover["action"]] + 1
    assert _audit_count(shipment["action"]) == audits[shipment["action"]] + 1
    assert _counts()[LOGISTICS_TABLE] == base_counts[LOGISTICS_TABLE] + 2
    for table in PROTECTED_TABLES:
        assert _counts()[table] == base_counts[table], table
    assert _protected_snapshot() == protected


def test_concurrent_different_keys_only_one_live_same_stage():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    order_ids = []
    try:
        order_id = _committed_completed_order(connection, loaded=True)
        order_ids.append(order_id)
        actions = [
            lambda session, key=key: outbound_service.confirm_prewarehouse_outbound_shipment(
                session,
                order_id=order_id,
                payload={"client_request_id": key, "notes": "同一发运"},
                confirmed_by="admin",
            )
            for key in (_new_key("concurrent-a"), _new_key("concurrent-b"))
        ]
        results, conflicts = _run_concurrently(actions)
        assert len(results) == 1 and len(conflicts) == 1
        detail, created = results[0]
        assert created is True and detail["logistics_status"] == "SHIPPED"
        assert conflicts[0].details["reason"] == "ALREADY_SHIPPED"
        assert _direct_scalar(
            f"SELECT COUNT(*) FROM {LOGISTICS_TABLE} WHERE order_id = %s", (order_id,)
        ) == 1
        assert _direct_scalar(
            f"SELECT COUNT(*) FROM {LOGISTICS_TABLE} "
            "WHERE order_id = %s AND voided_at IS NULL",
            (order_id,),
        ) == 1
        assert _direct_scalar(
            "SELECT COUNT(*) FROM audit_log "
            "WHERE action_type = %s AND details->>'order_id' = %s",
            (STAGE_BY_NAME["SHIPPED"]["action"], order_id),
        ) == 1
    finally:
        _cleanup_orders(order_ids)
        connection.close()


def test_concurrent_same_key_same_stage_replays_once():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    order_ids = []
    try:
        order_id = _committed_completed_order(connection, loaded=True)
        order_ids.append(order_id)
        key = _new_key("concurrent-same")
        actions = [
            lambda session: outbound_service.confirm_prewarehouse_outbound_shipment(
                session,
                order_id=order_id,
                payload={"client_request_id": key, "notes": "同 key 同内容"},
                confirmed_by="admin",
            )
            for _ in range(2)
        ]
        results, conflicts = _run_concurrently(actions)
        assert conflicts == []
        assert len(results) == 2
        assert sorted(created for _detail, created in results) == [False, True]
        assert results[0][0]["logistics_status"] == results[1][0]["logistics_status"] == "SHIPPED"
        assert (
            results[0][0]["shipment"]["logistics_id"]
            == results[1][0]["shipment"]["logistics_id"]
        )
        assert len(results[0][0]["shipment_history"]) == 1
        assert len(results[1][0]["shipment_history"]) == 1
        assert _direct_scalar(
            f"SELECT COUNT(*) FROM {LOGISTICS_TABLE} WHERE order_id = %s", (order_id,)
        ) == 1
        assert _direct_scalar(
            "SELECT COUNT(*) FROM audit_log "
            "WHERE action_type = %s AND details->>'order_id' = %s",
            (STAGE_BY_NAME["SHIPPED"]["action"], order_id),
        ) == 1
    finally:
        _cleanup_orders(order_ids)
        connection.close()


def test_concurrent_same_key_across_orders_reused_once():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    order_ids = []
    try:
        order_ids.extend(
            [
                _committed_completed_order(connection, loaded=True),
                _committed_completed_order(connection, loaded=True),
            ]
        )
        key = _new_key("concurrent-different-order")
        actions = [
            lambda session, order_id=order_id: outbound_service.confirm_prewarehouse_outbound_shipment(
                session,
                order_id=order_id,
                payload={"client_request_id": key, "notes": "同 key 不同单"},
                confirmed_by="admin",
            )
            for order_id in order_ids
        ]
        results, conflicts = _run_concurrently(actions)
        assert len(results) == 1 and len(conflicts) == 1
        assert results[0][1] is True
        assert conflicts[0].details["reason"] == "IDEMPOTENCY_KEY_REUSED"
        assert _direct_scalar(
            f"SELECT COUNT(*) FROM {LOGISTICS_TABLE} WHERE client_request_id = %s", (key,)
        ) == 1
        assert _direct_scalar(
            "SELECT COUNT(*) FROM audit_log "
            "WHERE action_type = %s AND details->>'client_request_id' = %s",
            (STAGE_BY_NAME["SHIPPED"]["action"], key),
        ) == 1
        assert _direct_scalar(
            f"SELECT COUNT(*) FROM {LOGISTICS_TABLE} "
            "WHERE order_id = ANY(%s::uuid[]) AND voided_at IS NULL",
            (order_ids,),
        ) == 1
    finally:
        _cleanup_orders(order_ids)
        connection.close()


def test_concurrent_signoff_void_always_rejected_as_signed_final():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    order_ids = []
    try:
        order_id = _committed_completed_order(connection, loaded=True)
        order_ids.append(order_id)
        for stage in ("SHIPPED", "HANDED_OVER", "SIGNED"):
            _insert_logistics(connection, order_id, stage)
        signoff = STAGE_BY_NAME["SIGNED"]
        before_detail = _service_detail(order_id)
        counts_before = _counts()
        protected_before = _protected_snapshot()
        void_audits_before = _audit_count(signoff["void_action"])
        actions = [
            lambda session, reason=reason: outbound_service.void_prewarehouse_outbound_signoff(
                session,
                order_id=order_id,
                payload={"reason": reason},
                voided_by="admin",
            )
            for reason in ("并发撤签收甲", "并发撤签收乙")
        ]
        results, conflicts = _run_concurrently(actions)
        assert results == []
        assert len(conflicts) == 2
        for conflict in conflicts:
            assert isinstance(conflict, PreWarehouseOutboundConflictError)
            assert conflict.details["reason"] == "SIGNED_IS_FINAL"
        assert _service_detail(order_id) == before_detail
        assert _counts() == counts_before
        assert _protected_snapshot() == protected_before
        assert _audit_count(signoff["void_action"]) == void_audits_before
        assert _direct_scalar(
            f"SELECT COUNT(*) FROM {LOGISTICS_TABLE} "
            "WHERE order_id = %s AND stage = 'SIGNED' AND voided_at IS NULL",
            (order_id,),
        ) == 1
    finally:
        _cleanup_orders(order_ids)
        connection.close()


def test_concurrent_double_void_only_succeeds_once():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    order_ids = []
    try:
        order_id = _committed_completed_order(connection, loaded=True)
        order_ids.append(order_id)
        logistics_id = _insert_logistics(connection, order_id, "SHIPPED")
        cfg = STAGE_BY_NAME["SHIPPED"]
        actions = [
            lambda session, reason=reason: outbound_service.void_prewarehouse_outbound_shipment(
                session,
                order_id=order_id,
                payload={"reason": reason},
                voided_by="admin",
            )
            for reason in ("双击作废甲", "双击作废乙")
        ]
        results, conflicts = _run_concurrently(actions)
        assert len(results) == 1 and len(conflicts) == 1
        assert conflicts[0].details["reason"] == "NOT_SHIPPED"
        detail = results[0]
        assert detail["logistics_status"] == "LOADED"
        assert detail["shipment"] is None
        history = detail["shipment_history"]
        assert len(history) == 1 and history[0]["logistics_id"] == logistics_id
        assert history[0]["void_reason"] in ("双击作废甲", "双击作废乙")
        assert history[0]["voided_at"] is not None
        assert _direct_scalar(
            f"SELECT COUNT(*) FROM {LOGISTICS_TABLE} WHERE order_id = %s", (order_id,)
        ) == 1
        assert _direct_scalar(
            f"SELECT COUNT(*) FROM {LOGISTICS_TABLE} "
            "WHERE order_id = %s AND voided_at IS NULL",
            (order_id,),
        ) == 0
        assert _direct_scalar(
            "SELECT COUNT(*) FROM audit_log "
            "WHERE action_type = %s AND details->>'order_id' = %s",
            (cfg["void_action"], order_id),
        ) == 1
    finally:
        _cleanup_orders(order_ids)
        connection.close()


def test_two_stage_races_keep_the_logistics_prefix_consistent():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    order_ids = []
    try:
        shipment = STAGE_BY_NAME["SHIPPED"]
        handover = STAGE_BY_NAME["HANDED_OVER"]
        for _ in range(3):
            order_id = _committed_completed_order(connection, loaded=True)
            order_ids.append(order_id)
            ship_key = _new_key("race-ship")
            actions = [
                lambda session: outbound_service.confirm_prewarehouse_outbound_shipment(
                    session,
                    order_id=order_id,
                    payload={"client_request_id": ship_key},
                    confirmed_by="admin",
                ),
                lambda session: outbound_service.unload_prewarehouse_outbound_order(
                    session,
                    order_id=order_id,
                    payload={"reason": "与发运并发卸车"},
                    voided_by="admin",
                ),
            ]
            results, conflicts = _run_concurrently(actions)
            assert len(results) == 1 and len(conflicts) == 1
            live_loading = _direct_scalar(
                f"SELECT COUNT(*) FROM {loading.LOADING_TABLE} "
                "WHERE order_id = %s AND voided_at IS NULL",
                (order_id,),
            )
            live_shipment = _direct_scalar(
                f"SELECT COUNT(*) FROM {LOGISTICS_TABLE} "
                "WHERE order_id = %s AND stage = 'SHIPPED' AND voided_at IS NULL",
                (order_id,),
            )
            if isinstance(results[0], tuple):
                assert results[0][1] is True
                assert conflicts[0].details["reason"] == "ORDER_ALREADY_SHIPPED"
                assert live_loading == 1 and live_shipment == 1
            else:
                assert results[0]["loading_status"] == "NOT_LOADED"
                assert conflicts[0].details["reason"] == "SHIPMENT_REQUIRES_LOADING"
                assert live_loading == 0 and live_shipment == 0

        for _ in range(3):
            order_id = _committed_completed_order(connection, loaded=True)
            order_ids.append(order_id)
            _insert_logistics(connection, order_id, "SHIPPED")
            handover_key = _new_key("race-handover")
            actions = [
                lambda session: outbound_service.confirm_prewarehouse_outbound_handover(
                    session,
                    order_id=order_id,
                    payload={
                        "client_request_id": handover_key,
                        "counterparty": "并发交接客户",
                    },
                    confirmed_by="admin",
                ),
                lambda session: outbound_service.void_prewarehouse_outbound_shipment(
                    session,
                    order_id=order_id,
                    payload={"reason": "与交接并发作废发运"},
                    voided_by="admin",
                ),
            ]
            results, conflicts = _run_concurrently(actions)
            assert len(results) == 1 and len(conflicts) == 1
            live_handover = _direct_scalar(
                f"SELECT COUNT(*) FROM {LOGISTICS_TABLE} "
                "WHERE order_id = %s AND stage = 'HANDED_OVER' AND voided_at IS NULL",
                (order_id,),
            )
            live_shipment = _direct_scalar(
                f"SELECT COUNT(*) FROM {LOGISTICS_TABLE} "
                "WHERE order_id = %s AND stage = 'SHIPPED' AND voided_at IS NULL",
                (order_id,),
            )
            if isinstance(results[0], tuple):
                assert results[0][1] is True
                assert conflicts[0].details["reason"] == "LATER_LOGISTICS_STAGE_EXISTS"
                assert live_handover == 1 and live_shipment == 1
            else:
                assert results[0]["logistics_status"] == "LOADED"
                assert conflicts[0].details["reason"] == "HANDOVER_REQUIRES_SHIPMENT"
                assert live_handover == 0 and live_shipment == 0
            assert live_handover + live_shipment <= 2
    finally:
        _cleanup_orders(order_ids)
        connection.close()

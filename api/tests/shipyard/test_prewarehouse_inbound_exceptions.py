"""B186: close-time inbound exception snapshots and their resolutions."""

from __future__ import annotations

import os
import uuid
from io import BytesIO
from pathlib import Path

import psycopg2
import pytest

import models.database as database
from constants import (
    ACTION_SHIPYARD_PREWAREHOUSE_DRAWING_COUNT_REGISTERED,
    ACTION_SHIPYARD_PREWAREHOUSE_INBOUND_EXCEPTION_GENERATED,
    ACTION_SHIPYARD_PREWAREHOUSE_INBOUND_EXCEPTION_RESOLVED,
)
from services.shipyard import prewarehouse_inbound_exception_service as service
from tests.shipyard import test_prewarehouse_drawing_counting as drawing
from tests.shipyard import test_prewarehouse_outbound as outbound
from tests.shipyard.helpers import PNG_BYTES


ROOT = Path(__file__).resolve().parents[3]
MIGRATION_129 = (
    ROOT
    / "db"
    / "migrations"
    / "129_shipyard_prewarehouse_inbound_exceptions.sql"
)
BASE = "/api/shipyard/prewarehouse"
EXCEPTIONS_URL = f"{BASE}/inbound-exceptions"
SESSIONS_URL = f"{BASE}/drawing-counting/sessions"
NOTES_URL = f"{BASE}/drawing-counting/delivery-notes"
IN_STOCK_URL = f"{BASE}/in-stock-objects"
IN_STOCK_LOCATIONS_URL = f"{BASE}/in-stock-locations"
OUTBOUND_URL = f"{BASE}/outbound-orders"


def _apply_migration():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    try:
        with connection.cursor() as cursor:
            cursor.execute(MIGRATION_129.read_text(encoding="utf-8"))
    finally:
        connection.close()


if MIGRATION_129.is_file():
    _apply_migration()


@pytest.fixture(scope="module", autouse=True)
def _inbound_exception_schema():
    if MIGRATION_129.is_file():
        _apply_migration()
    yield


def _new_key(label):
    return f"B186-{label}-{uuid.uuid4()}"


def _row(note, *, pallet="P-1", qty="5", ship="H-B186", spec="规格甲", drawing_no="D-A", item="物资甲"):
    return drawing._row(
        送货单号=note,
        ship_no=ship,
        托盘号=pallet,
        托盘描述=spec,
        图号=drawing_no,
        物资名称=item,
        到货数量=qty,
    )


def _import(client, headers, note, rows=None, *, warehouse_id=1):
    return drawing._import_rows(
        client,
        headers,
        [_row(note)] if rows is None else rows,
        filename=f"B186-{note}.xlsx",
        warehouse_id=warehouse_id,
    )


def _open(client, headers, note, *, warehouse_id=1):
    return drawing._open(client, headers, note, warehouse_id=warehouse_id)


def _open_ok(client, headers, note, *, warehouse_id=1):
    response = _open(client, headers, note, warehouse_id=warehouse_id)
    assert response.status_code == 201, response.get_json()
    return response.get_json()


def _register(client, headers, session_id, payload):
    return drawing._register(client, headers, session_id, payload)


def _register_ok(client, headers, session_id, payload):
    response = _register(client, headers, session_id, payload)
    assert response.status_code == 201, response.get_json()
    return response.get_json()


def _pallet(pallet="P-1", qty="1", *, ship="H-B186", spec="规格甲"):
    return drawing._pallet_payload(
        pallet, qty, ship=ship, material_spec=spec, location="LOC-B186"
    )


def _drawing_register(drawing_no="D-DRAW", qty="1", *, ship="H-B186", spec="规格甲"):
    return drawing._drawing_payload(
        drawing_no, qty, ship=ship, material_spec=spec, location="LOC-B186-D"
    )


def _manual_register(item="人工物", qty="1", *, ship="H-B186", spec=None):
    return drawing._manual_payload(
        item, qty, ship=ship, material_spec=spec, location="LOC-B186-M"
    )


def _unexpected(
    *,
    target_kind="MANUAL",
    ship_no="H-B186",
    pallet_no=None,
    drawing_no=None,
    item_name="计划外物",
    material_spec="规格X",
    actual_quantity="2",
    location="LOC-U",
    photo_ids=None,
):
    payload = {
        "target_kind": target_kind,
        "ship_no": ship_no,
        "material_spec": material_spec,
        "actual_quantity": actual_quantity,
        "actual_storage_location": location,
    }
    if pallet_no is not None:
        payload["pallet_no"] = pallet_no
    if drawing_no is not None:
        payload["drawing_no"] = drawing_no
    if item_name is not None:
        payload["item_name"] = item_name
    if photo_ids is not None:
        payload["label_photo_ids"] = photo_ids
    return payload


def _post_unexpected(client, headers, session_id, payload):
    return client.post(
        f"{SESSIONS_URL}/{session_id}/unexpected-receipts",
        json=payload,
        headers=headers,
    )


def _close(client, headers, session_id):
    return drawing._close(client, headers, session_id)


def _list(client, headers, *, warehouse_id=1, **query):
    query["warehouse_id"] = warehouse_id
    return client.get(EXCEPTIONS_URL, query_string=query, headers=headers)


def _list_ok(client, headers, *, warehouse_id=1, **query):
    response = _list(client, headers, warehouse_id=warehouse_id, **query)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _detail(client, headers, exception_id):
    return client.get(f"{EXCEPTIONS_URL}/{exception_id}", headers=headers)


def _detail_ok(client, headers, exception_id):
    response = _detail(client, headers, exception_id)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _session_detail(client, headers, session_id):
    response = client.get(f"{SESSIONS_URL}/{session_id}", headers=headers)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _resolve(client, headers, exception_id, payload):
    return client.post(
        f"{EXCEPTIONS_URL}/{exception_id}/resolve", json=payload, headers=headers
    )


def _resolve_ok(client, headers, exception_id, payload):
    response = _resolve(client, headers, exception_id, payload)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _conflict(response, reason):
    assert response.status_code == 409, response.get_json()
    body = response.get_json()
    assert body["error"] == "prewarehouse_inbound_exception_conflict", body
    assert body["reason"] == reason, body
    return body


def _invalid(response, field=None):
    assert response.status_code == 422, response.get_json()
    body = response.get_json()
    assert body["error"] == "prewarehouse_inbound_exception_invalid", body
    if field is not None:
        assert body["field"] == field, body
    return body


def _sql_all(sql, params=None):
    return drawing._sql_all(sql, params)


def _sql_one(sql, params=None):
    return drawing._sql_one(sql, params)


def _sql_exec(sql, params=None):
    return drawing._sql_exec(sql, params)


def _count(table, where=""):
    return drawing._count(table, where)


def _audit_count(action, where=""):
    suffix = f" AND {where}" if where else ""
    return _sql_one(
        "SELECT COUNT(*) FROM audit_log WHERE action_type = %s" + suffix, (action,)
    )[0]


def _db_rejects(sql, params=None):
    _sql_exec("SAVEPOINT b186_reject")
    try:
        with pytest.raises(psycopg2.Error):
            _sql_exec(sql, params)
    finally:
        _sql_exec("ROLLBACK TO SAVEPOINT b186_reject")
        _sql_exec("RELEASE SAVEPOINT b186_reject")


def _upload_label_photo(client, headers, session_id):
    response = client.post(
        f"{SESSIONS_URL}/{session_id}/label-photos",
        data={"file": (BytesIO(PNG_BYTES), "B186-label.png")},
        content_type="multipart/form-data",
        headers=headers,
    )
    assert response.status_code == 201, response.get_json()
    return response.get_json()["photo"]["photo_id"]


def _get_object(client, headers, object_id):
    response = client.get(f"{IN_STOCK_URL}/{object_id}", headers=headers)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _objects(client, headers, **query):
    query.setdefault("warehouse_id", 1)
    query.setdefault("limit", 200)
    response = client.get(IN_STOCK_URL, query_string=query, headers=headers)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _locations(client, headers, **query):
    query.setdefault("warehouse_id", 1)
    response = client.get(IN_STOCK_LOCATIONS_URL, query_string=query, headers=headers)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _object_by_pallet(client, headers, *, ship="H-B186", pallet="P-1"):
    objects = _objects(client, headers)
    matches = [
        obj
        for obj in objects["objects"]
        if obj["object_type"] == "PALLET"
        and obj["ship_no"] == ship
        and obj["pallet_no"] == pallet
    ]
    assert len(matches) == 1, objects["objects"]
    return matches[0]


def _spec(obj, material_spec):
    matches = [s for s in obj["specifications"] if s["material_spec"] == material_spec]
    assert len(matches) == 1, obj["specifications"]
    return matches[0]


def test_migration_129_is_repeatable_and_has_expected_objects():
    _apply_migration()
    _apply_migration()
    tables = {
        "shipyard_prewarehouse_inbound_exception_cases",
        "shipyard_prewarehouse_inbound_exceptions",
        "shipyard_prewarehouse_inbound_expected_transfers",
        "shipyard_prewarehouse_inbound_manual_expectations",
        "shipyard_prewarehouse_inbound_returns",
        "shipyard_prewarehouse_unexpected_receipts",
    }
    actual = {
        row[0]
        for row in _sql_all(
            "SELECT tablename FROM pg_tables WHERE schemaname = 'public'"
        )
    }
    assert tables <= actual
    columns = {
        row[0]
        for row in _sql_all(
            """
            SELECT column_name FROM information_schema.columns
             WHERE table_name = 'shipyard_prewarehouse_inbound_exceptions'
            """
        )
    }
    assert {
        "exception_id",
        "case_id",
        "warehouse_id",
        "delivery_note_no",
        "type",
        "status",
        "expected_quantity",
        "actual_quantity",
        "difference_quantity",
        "resolution_action",
        "client_request_id",
        "request_fingerprint",
        "source_refs",
        "receipt_refs",
        "resolution_audit_log_id",
    } <= columns
    case_columns = {
        row[0]
        for row in _sql_all(
            """
            SELECT column_name FROM information_schema.columns
             WHERE table_name = 'shipyard_prewarehouse_inbound_exception_cases'
            """
        )
    }
    assert {"case_id", "session_id", "warehouse_id"} <= case_columns
    constraints = {
        row[0]
        for row in _sql_all(
            """
            SELECT conname FROM pg_constraint
             WHERE conrelid = ANY(ARRAY[
                 'shipyard_prewarehouse_inbound_exception_cases'::regclass,
                 'shipyard_prewarehouse_inbound_exceptions'::regclass,
                 'shipyard_prewarehouse_inbound_expected_transfers'::regclass,
                 'shipyard_prewarehouse_inbound_manual_expectations'::regclass,
                 'shipyard_prewarehouse_inbound_returns'::regclass,
                 'shipyard_prewarehouse_unexpected_receipts'::regclass
             ])
            """
        )
    }
    assert {
        "ck_spwbie_exception_formula",
        "ck_spwbie_exception_processing",
        "ck_spwbie_transfer_bucket",
        "ck_spwbie_transfer_quantity",
        "ck_spwbie_manual_bucket",
        "ck_spwbie_return_quantity",
        "fk_spwbie_return_exception",
        "uq_spwbie_exception_wh",
        "uq_spwbie_transfer_exception",
        "uq_spwbie_manual_exception",
        "uq_spwbie_return_exception",
    } <= constraints
    indexes = {
        row[0]
        for row in _sql_all(
            "SELECT indexname FROM pg_indexes WHERE schemaname = 'public'"
        )
    }
    assert {
        "uq_spwbie_exception_bucket",
        "uq_spwbie_exception_idempotency",
        "uq_spwbie_manual_bucket",
        "ix_spwbie_exception_generated",
        "ix_spwbie_transfer_to_note",
        "ix_spwbie_transfer_from_note",
    } <= indexes


def _seed_mixed_exception_note(client, headers):
    note = f"DN-B186-MIX-{uuid.uuid4().hex[:8]}"
    rows = [
        _row(note, pallet="P-SHORT", qty="5", spec="规格甲"),
        _row(note, pallet="P-NONE", qty="4", spec="规格甲"),
        _row(note, pallet="P-OVER", qty="2", spec="规格甲"),
        _row(note, pallet="P-EQUAL", qty="2", spec="规格甲"),
    ]
    _import(client, headers, note, rows)
    opened = _open_ok(client, headers, note)["session"]["session_id"]
    _register_ok(client, headers, opened, _pallet("P-SHORT", "3"))
    _register_ok(client, headers, opened, _pallet("P-OVER", "5"))
    _register_ok(client, headers, opened, _pallet("P-EQUAL", "2"))
    unexpected = _post_unexpected(client, headers, opened, _unexpected(actual_quantity="2"))
    assert unexpected.status_code == 201, unexpected.get_json()
    closed = _close(client, headers, opened)
    assert closed.status_code == 200, closed.get_json()
    return note, opened


def test_close_snapshots_four_types_exactly_and_keeps_equal_bucket_out(
    client, auth_headers
):
    note, session_id = _seed_mixed_exception_note(client, auth_headers)
    listed = _list_ok(client, auth_headers, delivery_note_no=note)
    assert listed["total"] == 4
    by_type = {item["type"]: item for item in listed["items"]}
    assert set(by_type) == {"SHORT", "NOT_ARRIVED", "OVER", "UNEXPECTED"}
    assert "NOT_ARRIVED" in by_type and by_type["NOT_ARRIVED"]["pallet_no"] == "P-NONE"

    expected = {
        "SHORT": ("5.0000", "3.0000", "-2.0000", "P-SHORT"),
        "NOT_ARRIVED": ("4.0000", "0.0000", "-4.0000", "P-NONE"),
        "OVER": ("2.0000", "5.0000", "3.0000", "P-OVER"),
        "UNEXPECTED": ("0.0000", "2.0000", "2.0000", None),
    }
    for kind, (exp, act, diff, pallet) in expected.items():
        item = by_type[kind]
        assert (
            item["expected_quantity"],
            item["actual_quantity"],
            item["difference_quantity"],
            item["pallet_no"],
        ) == (exp, act, diff, pallet)
        assert item["status"] == "OPEN"
        assert item["resolution"] is None
        assert item["session_id"] == session_id
        assert item["case_id"]
        assert item["delivery_note_no"] == note
        assert item["generated_at"]
        assert item["resolved_by"] is None and item["resolved_at"] is None

    short = _detail_ok(client, auth_headers, by_type["SHORT"]["exception_id"])
    assert short["source_refs"], short
    assert short["source_refs"][0]["source_kind"] == "IMPORT_LINE"
    assert short["source_refs"][0]["delivery_note_no"] == note
    assert short["source_refs"][0]["import_id"]
    assert short["receipt_refs"] and short["receipt_refs"][0]["receipt_id"]
    assert short["transfer"] is None and short["return"] is None
    assert short["reassign_candidates"] == []
    unexpected_detail = _detail_ok(
        client, auth_headers, by_type["UNEXPECTED"]["exception_id"]
    )
    assert unexpected_detail["source_refs"] == []
    assert unexpected_detail["receipt_refs"]
    assert unexpected_detail["target_kind"] == "MANUAL"
    assert unexpected_detail["item_name"] == "计划外物"
    assert unexpected_detail["material_spec"] == "规格X"

    # Replaying close neither duplicates rows nor changes the frozen snapshot.
    repeated = _close(client, auth_headers, session_id)
    assert repeated.status_code == 200, repeated.get_json()
    again = _list_ok(client, auth_headers, delivery_note_no=note)
    assert again["items"] == listed["items"]
    assert _count("shipyard_prewarehouse_inbound_exception_cases") == 1
    assert _count("shipyard_prewarehouse_inbound_exceptions") == 4
    assert _audit_count(
        ACTION_SHIPYARD_PREWAREHOUSE_INBOUND_EXCEPTION_GENERATED
    ) == 4

    # A later import on the same closed note does not rewrite or extend the snapshot.
    _import(client, headers=auth_headers, note=note, rows=[_row(note, pallet="P-LATER", qty="9")])
    after_import = _list_ok(client, auth_headers, delivery_note_no=note)
    assert after_import["items"] == listed["items"]
    assert _count("shipyard_prewarehouse_inbound_exceptions") == 4


def test_close_without_differences_creates_no_empty_case(client, auth_headers):
    note = f"DN-B186-EQUAL-{uuid.uuid4().hex[:8]}"
    _import(client, auth_headers, note)
    session_id = _open_ok(client, auth_headers, note)["session"]["session_id"]
    _register_ok(client, auth_headers, session_id, _pallet("P-1", "5"))
    closed = _close(client, auth_headers, session_id)
    assert closed.status_code == 200, closed.get_json()
    assert _count("shipyard_prewarehouse_inbound_exception_cases") == 0
    assert _count("shipyard_prewarehouse_inbound_exceptions") == 0
    assert _list_ok(client, auth_headers, delivery_note_no=note)["total"] == 0
    assert _audit_count(ACTION_SHIPYARD_PREWAREHOUSE_INBOUND_EXCEPTION_GENERATED) == 0


def test_database_constraints_reject_bad_exception_snapshots(client, auth_headers):
    note, _session_id = _seed_mixed_exception_note(client, auth_headers)
    items = _list_ok(client, auth_headers, delivery_note_no=note)["items"]
    short = next(item for item in items if item["type"] == "SHORT")
    over = next(item for item in items if item["type"] == "OVER")
    short_id = short["exception_id"]
    for sql, params in (
        (
            "UPDATE shipyard_prewarehouse_inbound_exceptions SET expected_quantity = 4 WHERE exception_id = %s",
            (short_id,),
        ),
        (
            "UPDATE shipyard_prewarehouse_inbound_exceptions SET type = 'NOT_REAL' WHERE exception_id = %s",
            (short_id,),
        ),
        (
            "UPDATE shipyard_prewarehouse_inbound_exceptions SET material_spec = ' 规格甲 ' WHERE exception_id = %s",
            (short_id,),
        ),
        (
            "UPDATE shipyard_prewarehouse_inbound_exceptions SET drawing_no = 'D-A' WHERE exception_id = %s",
            (short_id,),
        ),
        (
            "UPDATE shipyard_prewarehouse_inbound_exceptions SET status = 'PROCESSED' WHERE exception_id = %s",
            (short_id,),
        ),
        (
            "UPDATE shipyard_prewarehouse_inbound_exceptions SET difference_quantity = 2 WHERE exception_id = %s",
            (short_id,),
        ),
        (
            "UPDATE shipyard_prewarehouse_inbound_exceptions SET actual_quantity = 0 WHERE exception_id = %s",
            (short_id,),
        ),
        (
            "UPDATE shipyard_prewarehouse_inbound_exceptions SET difference_quantity = 2 WHERE exception_id = %s",
            (over["exception_id"],),
        ),
        (
            """
            INSERT INTO shipyard_prewarehouse_inbound_exceptions
                (case_id, warehouse_id, delivery_note_no, type, status,
                 target_kind, ship_no, pallet_no, drawing_no, item_name,
                 material_spec, expected_quantity, actual_quantity,
                 difference_quantity, source_refs, receipt_refs, generated_at)
            SELECT case_id, warehouse_id, delivery_note_no, type, 'OPEN',
                   target_kind, ship_no, pallet_no, drawing_no, item_name,
                   material_spec, expected_quantity, actual_quantity,
                   difference_quantity, source_refs, receipt_refs, generated_at
              FROM shipyard_prewarehouse_inbound_exceptions
             WHERE exception_id = %s
            """,
            (short_id,),
        ),
    ):
        _db_rejects(sql, params)
    assert _count("shipyard_prewarehouse_inbound_exceptions") == 4


def test_unexpected_receipt_validation_separate_area_photo_and_permissions(
    client, auth_headers
):
    note = f"DN-B186-UNEXP-{uuid.uuid4().hex[:8]}"
    _import(client, auth_headers, note)
    opened = _open_ok(client, auth_headers, note)
    session_id = opened["session"]["session_id"]
    before = _session_detail(client, auth_headers, session_id)
    # A normal expected bucket cannot bypass normal registration.
    same_expected = _unexpected(
        target_kind="PALLET",
        pallet_no="P-1",
        material_spec="规格甲",
        item_name=None,
        actual_quantity="1",
    )
    response = _post_unexpected(client, auth_headers, session_id, same_expected)
    _conflict(response, "USE_NORMAL_REGISTRATION")
    assert _count("shipyard_prewarehouse_drawing_count_receipts") == 0

    # Shape, quantity, location, field and photo validation is atomic.
    bad_payloads = [
        (_unexpected(target_kind="PALLET", pallet_no="/", item_name=None), "pallet_no"),
        (_unexpected(target_kind="DRAWING", drawing_no="/", item_name=None), "drawing_no"),
        (_unexpected(target_kind="MANUAL", item_name=None), "item_name"),
        (_unexpected(target_kind="PALLET", pallet_no="P-U", drawing_no="D-1"), "drawing_no"),
        (_unexpected(actual_quantity="0"), "actual_quantity"),
        (_unexpected(actual_quantity="1.00001"), "actual_quantity"),
        (_unexpected(location="   "), "actual_storage_location"),
        ({**_unexpected(), "extra": "x"}, "extra"),
        (_unexpected(photo_ids=["not-a-uuid"]), "label_photo_ids[0]"),
    ]
    for payload, field in bad_payloads:
        _invalid(_post_unexpected(client, auth_headers, session_id, payload), field)
    assert _session_detail(client, auth_headers, session_id) == before

    photo_id = _upload_label_photo(client, auth_headers, session_id)
    payload = _unexpected(
        target_kind="MANUAL",
        item_name="完全计划外",
        material_spec=None,
        actual_quantity="2.5000",
        photo_ids=[photo_id],
    )
    created = _post_unexpected(client, auth_headers, session_id, payload)
    assert created.status_code == 201, created.get_json()
    created_body = created.get_json()
    receipt = created_body["unexpected_receipt"]
    assert receipt["recorded_by"] == "admin"
    assert receipt["actual_quantity"] == "2.5000"
    assert receipt["material_spec"] is None
    assert len(created_body["unexpected_receipts"]) == 1
    assert created_body["targets"] == opened["targets"]
    assert created_body["registrations"] == before["registrations"]
    assert created_body["session"]["bucket_total"] == before["session"]["bucket_total"]
    assert created_body["session"]["bucket_registered"] == 0
    photo_row = _sql_one(
        """
        SELECT event_id FROM shipyard_prewarehouse_drawing_count_event_label_photos
         WHERE photo_id = %s
        """,
        (photo_id,),
    )
    assert str(photo_row[0]) == receipt["event_id"]
    audit_details = _sql_one(
        """
        SELECT details FROM audit_log
         WHERE action_type = %s
           AND entity_type = 'shipyard_prewarehouse_drawing_count_event'
         ORDER BY log_id DESC LIMIT 1
        """,
        (ACTION_SHIPYARD_PREWAREHOUSE_DRAWING_COUNT_REGISTERED,),
    )[0]
    if isinstance(audit_details, str):
        import json

        audit_details = json.loads(audit_details)
    assert audit_details["unexpected"] is True
    assert audit_details["allocations"][0]["receipt_id"] == receipt["receipt_id"]
    assert audit_details["source_snapshot_count"] == 0
    assert _count(
        "shipyard_prewarehouse_drawing_count_receipt_sources",
        f"WHERE session_id = '{session_id}'",
    ) == 0
    in_stock = _objects(client, auth_headers)
    assert any(
        obj["object_type"] == "MANUAL" and obj["item_name"] == "完全计划外"
        for obj in in_stock["objects"]
    )

    duplicate = _post_unexpected(client, auth_headers, session_id, payload)
    _conflict(duplicate, "UNEXPECTED_RECEIPT_ALREADY_EXISTS")
    assert _count("shipyard_prewarehouse_drawing_count_receipts") == 1
    assert len(_session_detail(client, auth_headers, session_id)["unexpected_receipts"]) == 1

    # New write endpoint uses the same role/page gate as B163.
    forbidden = drawing._create_role_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    denied = _post_unexpected(
        client,
        forbidden,
        session_id,
        _unexpected(item_name="不可写", material_spec=None),
    )
    assert denied.status_code == 403, denied.get_json()
    assert _count("shipyard_prewarehouse_drawing_count_receipts") == 1

    closed = _close(client, auth_headers, session_id)
    assert closed.status_code == 200, closed.get_json()
    closed_attempt = _post_unexpected(
        client,
        auth_headers,
        session_id,
        _unexpected(item_name="已关闭不可写", material_spec=None),
    )
    assert closed_attempt.status_code == 409, closed_attempt.get_json()
    exceptions = _list_ok(client, auth_headers, delivery_note_no=note)["items"]
    unexpected_items = [item for item in exceptions if item["type"] == "UNEXPECTED"]
    assert len(unexpected_items) == 1
    assert unexpected_items[0]["actual_quantity"] == "2.5000"
    assert {item["type"] for item in exceptions} == {"UNEXPECTED", "NOT_ARRIVED"}


def test_unexpected_receipt_audit_failure_rolls_back_receipt_and_registry(
    client, auth_headers, monkeypatch
):
    note = f"DN-B186-UAUDIT-{uuid.uuid4().hex[:8]}"
    _import(client, auth_headers, note)
    session_id = _open_ok(client, auth_headers, note)["session"]["session_id"]
    before = _session_detail(client, auth_headers, session_id)
    registered_audits_before = _audit_count(
        ACTION_SHIPYARD_PREWAREHOUSE_DRAWING_COUNT_REGISTERED
    )

    def fail_audit(*args, **kwargs):
        raise RuntimeError("B186 synthetic unexpected audit failure")

    monkeypatch.setattr(service, "write_audit_log", fail_audit)
    with pytest.raises(RuntimeError, match="B186 synthetic unexpected audit failure"):
        _post_unexpected(
            client, auth_headers, session_id, _unexpected(item_name="审计失败物")
        )
    assert _session_detail(client, auth_headers, session_id) == before
    assert _count("shipyard_prewarehouse_unexpected_receipts") == 0
    assert _count("shipyard_prewarehouse_drawing_count_receipts") == 0
    assert _count("shipyard_prewarehouse_drawing_count_events") == 0
    assert (
        _audit_count(ACTION_SHIPYARD_PREWAREHOUSE_DRAWING_COUNT_REGISTERED)
        == registered_audits_before
    )


def test_normal_registration_after_unexpected_remains_separate_and_counts_stable(
    client, auth_headers
):
    note = f"DN-B186-NORMAL-AFTER-{uuid.uuid4().hex[:8]}"
    _import(client, auth_headers, note)
    opened = _open_ok(client, auth_headers, note)
    session_id = opened["session"]["session_id"]
    unexpected = _post_unexpected(
        client,
        auth_headers,
        session_id,
        _unexpected(item_name="独立登记物", actual_quantity="2"),
    )
    assert unexpected.status_code == 201, unexpected.get_json()
    after_unexpected = _session_detail(client, auth_headers, session_id)
    assert after_unexpected["registrations"] == []
    assert len(after_unexpected["unexpected_receipts"]) == 1
    assert after_unexpected["session"]["bucket_total"] == 1
    assert after_unexpected["session"]["bucket_registered"] == 0

    normal = _register(
        client, auth_headers, session_id, _pallet("P-1", "4")
    )
    assert normal.status_code == 201, normal.get_json()
    body = normal.get_json()
    assert len(body["registrations"]) == 1
    assert body["registrations"][0]["allocations"][0]["target_kind"] == "PALLET"
    assert body["registrations"][0]["allocations"][0]["receipt_id"] == (
        body["registration"]["allocations"][0]["receipt_id"]
    )
    assert len(body["unexpected_receipts"]) == 1
    assert body["unexpected_receipts"][0]["receipt_id"] == (
        after_unexpected["unexpected_receipts"][0]["receipt_id"]
    )
    assert body["session"]["bucket_total"] == 1
    assert body["session"]["bucket_registered"] == 1
    closed = _close(client, auth_headers, session_id)
    assert closed.status_code == 200, closed.get_json()
    assert {item["type"] for item in _list_ok(client, auth_headers, delivery_note_no=note)["items"]} == {
        "SHORT",
        "UNEXPECTED",
    }


def _note_by_name(client, headers, note):
    payload = drawing._notes(client, headers)
    return next(
        (item for item in payload["delivery_notes"] if item["delivery_note_no"] == note),
        None,
    )


def _target_for_note(client, headers, session_id):
    return _session_detail(client, headers, session_id)["targets"]


def _one_pallet_exception(
    client,
    headers,
    *,
    prefix,
    expected,
    actual,
    pallet,
    ship,
    spec="规格甲",
):
    note = f"DN-B186-{prefix}-{uuid.uuid4().hex[:8]}"
    _import(
        client,
        headers,
        note,
        [_row(note, pallet=pallet, qty=expected, ship=ship, spec=spec)],
    )
    session_id = _open_ok(client, headers, note)["session"]["session_id"]
    if actual is not None:
        _register_ok(client, headers, session_id, _pallet(pallet, actual, ship=ship, spec=spec))
    closed = _close(client, headers, session_id)
    assert closed.status_code == 200, closed.get_json()
    items = _list_ok(client, headers, delivery_note_no=note)["items"]
    assert len(items) == 1, items
    return note, session_id, items[0]


def test_reship_creates_new_target_expectation_and_consumes_exactly_once(
    client, auth_headers
):
    note, session_id, short = _one_pallet_exception(
        client,
        auth_headers,
        prefix="RESHIP",
        expected="5",
        actual="3",
        pallet="P-RS",
        ship="H-B186-RS",
    )
    assert short["type"] == "SHORT"
    assert short["difference_quantity"] == "-2.0000"
    # A CLOSED target cannot accept a reship expectation.
    closed_note = f"DN-B186-TARGET-CLOSED-{uuid.uuid4().hex[:8]}"
    _import(
        client,
        auth_headers,
        closed_note,
        [_row(closed_note, pallet="P-CLOSED", qty="1", ship="H-B186-RS")],
    )
    closed_session = _open_ok(client, auth_headers, closed_note)["session"]["session_id"]
    _register_ok(
        client,
        auth_headers,
        closed_session,
        _pallet("P-CLOSED", "1", ship="H-B186-RS"),
    )
    assert _close(client, auth_headers, closed_session).status_code == 200
    closed_attempt = _resolve(
        client,
        auth_headers,
        short["exception_id"],
        {
            "client_request_id": _new_key("closed-target"),
            "action": "RESHIP",
            "target_delivery_note_no": closed_note,
        },
    )
    _conflict(closed_attempt, "TARGET_DELIVERY_NOTE_CLOSED")
    unchanged = _detail_ok(client, auth_headers, short["exception_id"])
    assert unchanged["status"] == "OPEN" and unchanged["transfer"] is None
    assert _count("shipyard_prewarehouse_inbound_expected_transfers") == 0

    target = f"DN-B186-TARGET-NEW-{uuid.uuid4().hex[:8]}"
    key = _new_key("short-reship")
    payload = {
        "client_request_id": key,
        "action": "RESHIP",
        "target_delivery_note_no": f"  {target}  ",
        "note": "  少收两件补发下批  ",
    }
    resolved = _resolve_ok(client, auth_headers, short["exception_id"], payload)
    assert resolved["status"] == "PROCESSED"
    assert resolved["resolution"] == "RESHIP"
    assert resolved["resolved_by"] == "admin"
    assert resolved["resolved_at"]
    assert resolved["note"] == "少收两件补发下批"
    assert resolved["source_delivery_note_no"] == note
    assert resolved["target_delivery_note_no"] == target
    assert resolved["expected_quantity"] == "5.0000"
    assert resolved["actual_quantity"] == "3.0000"
    transfer = resolved["transfer"]
    assert transfer["kind"] == "RESHIP"
    assert transfer["from_delivery_note_no"] == note
    assert transfer["to_delivery_note_no"] == target
    assert transfer["quantity"] == "2.0000"
    assert transfer["pallet_no"] == "P-RS"
    assert transfer["created_by"] == "admin"
    assert resolved["return"] is None

    replay = _resolve_ok(client, auth_headers, short["exception_id"], payload)
    assert replay == resolved
    _conflict(
        _resolve(
            client,
            auth_headers,
            short["exception_id"],
            {**payload, "note": "改了备注"},
        ),
        "IDEMPOTENCY_KEY_REUSED",
    )
    _conflict(
        _resolve(
            client,
            auth_headers,
            short["exception_id"],
            {"client_request_id": _new_key("second-resolve"), "action": "CANCEL"},
        ),
        "EXCEPTION_ALREADY_PROCESSED",
    )
    assert _count("shipyard_prewarehouse_inbound_expected_transfers") == 1
    assert _audit_count(ACTION_SHIPYARD_PREWAREHOUSE_INBOUND_EXCEPTION_RESOLVED) == 1

    # A note with no original import appears in delivery-notes and can be opened.
    listed_target = _note_by_name(client, auth_headers, target)
    assert listed_target is not None
    assert listed_target["bucket_total"] == 1
    assert listed_target["bucket_registered"] == 0
    target_opened = _open_ok(client, auth_headers, target)
    target_session = target_opened["session"]["session_id"]
    p_rs_target = next(
        t
        for t in target_opened["targets"]
        if t["target_kind"] == "PALLET" and t["pallet_no"] == "P-RS"
    )
    assert p_rs_target["buckets"][0]["listed_quantity"] == "2.0000"
    _register_ok(
        client,
        auth_headers,
        target_session,
        _pallet("P-RS", "2", ship="H-B186-RS"),
    )
    target_closed = _close(client, auth_headers, target_session)
    assert target_closed.status_code == 200
    assert _list_ok(client, auth_headers, delivery_note_no=target)["total"] == 0
    assert _list_ok(client, auth_headers, delivery_note_no=note)["total"] == 1
    assert _count("shipyard_prewarehouse_inbound_expected_transfers") == 1
    # Closing the target again never generates the same expectation twice.
    assert _close(client, auth_headers, target_session).status_code == 200
    assert _list_ok(client, auth_headers, delivery_note_no=target)["total"] == 0


def test_reship_adds_to_existing_open_target_without_double_credit(
    client, auth_headers
):
    source = f"DN-B186-RS-SRC-{uuid.uuid4().hex[:8]}"
    target = f"DN-B186-RS-DST-{uuid.uuid4().hex[:8]}"
    ship = "H-B186-RS-OPEN"
    _import(
        client,
        auth_headers,
        "B186-reship-multi",
        [
            _row(source, pallet="P-RS2", qty="5", ship=ship),
            _row(target, pallet="P-RS2", qty="1", ship=ship),
        ],
    )
    src_session = _open_ok(client, auth_headers, source)["session"]["session_id"]
    _register_ok(client, auth_headers, src_session, _pallet("P-RS2", "3", ship=ship))
    assert _close(client, auth_headers, src_session).status_code == 200
    short = _list_ok(client, auth_headers, delivery_note_no=source)["items"][0]
    assert short["type"] == "SHORT"
    dst_opened = _open_ok(client, auth_headers, target)
    dst_session = dst_opened["session"]["session_id"]
    assert dst_opened["targets"][0]["buckets"][0]["listed_quantity"] == "1.0000"
    resolved = _resolve_ok(
        client,
        auth_headers,
        short["exception_id"],
        {
            "client_request_id": _new_key("reship-open"),
            "action": "RESHIP",
            "target_delivery_note_no": target,
        },
    )
    assert resolved["transfer"]["quantity"] == "2.0000"
    after_target = _session_detail(client, auth_headers, dst_session)
    assert after_target["targets"][0]["buckets"][0]["listed_quantity"] == "3.0000"
    _register_ok(
        client, auth_headers, dst_session, _pallet("P-RS2", "3", ship=ship)
    )
    assert _close(client, auth_headers, dst_session).status_code == 200
    assert _list_ok(client, auth_headers, delivery_note_no=target)["total"] == 0


def test_resolve_action_validation_cancel_accept_and_idempotency(
    client, auth_headers
):
    note = f"DN-B186-VALID-{uuid.uuid4().hex[:8]}"
    ship = "H-B186-VALID"
    _import(
        client,
        auth_headers,
        note,
        [
            _row(note, pallet="P-NA", qty="4", ship=ship),
            _row(note, pallet="P-SHORT", qty="5", ship=ship),
            _row(note, pallet="P-OVER", qty="2", ship=ship),
        ],
    )
    sid = _open_ok(client, auth_headers, note)["session"]["session_id"]
    _register_ok(client, auth_headers, sid, _pallet("P-SHORT", "3", ship=ship))
    _register_ok(client, auth_headers, sid, _pallet("P-OVER", "5", ship=ship))
    assert _close(client, auth_headers, sid).status_code == 200
    items = _list_ok(client, auth_headers, delivery_note_no=note, limit=200)["items"]
    by_type = {item["type"]: item for item in items}
    assert set(by_type) == {"NOT_ARRIVED", "SHORT", "OVER"}
    short = by_type["SHORT"]
    over = by_type["OVER"]
    na = by_type["NOT_ARRIVED"]

    invalid_payloads = [
        (None, "body"),
        ({}, "client_request_id"),
        ({"client_request_id": " ", "action": "CANCEL"}, "client_request_id"),
        ({"client_request_id": _new_key("bad-action"), "action": "BOGUS"}, "action"),
        ({"client_request_id": _new_key("bad-field"), "action": "CANCEL", "x": 1}, "x"),
        ({"client_request_id": _new_key("bad-note"), "action": "CANCEL", "note": "x" * 501}, "note"),
        (
            {"client_request_id": _new_key("bad-target"), "action": "CANCEL", "target_delivery_note_no": "T"},
            "target_delivery_note_no",
        ),
        (
            {"client_request_id": _new_key("bad-source"), "action": "RESHIP", "target_delivery_note_no": "T", "source_delivery_note_no": "S"},
            "source_delivery_note_no",
        ),
        (
            {"client_request_id": _new_key("missing-target"), "action": "RESHIP"},
            "target_delivery_note_no",
        ),
        (
            {"client_request_id": _new_key("same-target"), "action": "RESHIP", "target_delivery_note_no": note},
            "target_delivery_note_no",
        ),
    ]
    for payload, field in invalid_payloads:
        _invalid(_resolve(client, auth_headers, short["exception_id"], payload), field)
    assert _detail_ok(client, auth_headers, short["exception_id"])["status"] == "OPEN"
    assert _count("shipyard_prewarehouse_inbound_expected_transfers") == 0
    assert _audit_count(ACTION_SHIPYARD_PREWAREHOUSE_INBOUND_EXCEPTION_RESOLVED) == 0

    _conflict(
        _resolve(
            client,
            auth_headers,
            short["exception_id"],
            {"client_request_id": _new_key("not-allowed"), "action": "RETURN"},
        ),
        "ACTION_NOT_ALLOWED",
    )
    _conflict(
        _resolve(
            client,
            auth_headers,
            over["exception_id"],
            {"client_request_id": _new_key("not-allowed"), "action": "ADD_EXPECTED"},
        ),
        "ACTION_NOT_ALLOWED",
    )
    _conflict(
        _resolve(
            client,
            auth_headers,
            short["exception_id"],
            {"client_request_id": _new_key("bad-reassign"), "action": "REASSIGN", "source_delivery_note_no": note},
        ),
        "ACTION_NOT_ALLOWED",
    )
    _conflict(
        _resolve(
            client,
            auth_headers,
            na["exception_id"],
            {"client_request_id": _new_key("bad-return"), "action": "RETURN"},
        ),
        "ACTION_NOT_ALLOWED",
    )

    key = _new_key("accept-short")
    short_body = _resolve_ok(
        client,
        auth_headers,
        short["exception_id"],
        {"client_request_id": key, "action": "ACCEPT_SHORT", "note": " 按实收确认 "},
    )
    assert short_body["status"] == "PROCESSED"
    assert short_body["resolution"] == "ACCEPT_SHORT"
    assert short_body["note"] == "按实收确认"
    assert short_body["source_delivery_note_no"] is None
    assert short_body["target_delivery_note_no"] is None
    assert short_body["transfer"] is None and short_body["return"] is None
    assert _resolve_ok(
        client,
        auth_headers,
        short["exception_id"],
        {"client_request_id": key, "action": "ACCEPT_SHORT", "note": "按实收确认"},
    ) == short_body
    # Same key on another exception is a conflict, not a cross-exception replay.
    _conflict(
        _resolve(
            client,
            auth_headers,
            over["exception_id"],
            {"client_request_id": key, "action": "ACCEPT_STOCK"},
        ),
        "IDEMPOTENCY_KEY_REUSED",
    )
    over_body = _resolve_ok(
        client,
        auth_headers,
        over["exception_id"],
        {"client_request_id": _new_key("accept-stock"), "action": "ACCEPT_STOCK"},
    )
    assert over_body["resolution"] == "ACCEPT_STOCK"
    cancel_body = _resolve_ok(
        client,
        auth_headers,
        na["exception_id"],
        {"client_request_id": _new_key("cancel"), "action": "CANCEL"},
    )
    assert cancel_body["resolution"] == "CANCEL"
    assert cancel_body["transfer"] is None and cancel_body["return"] is None
    assert _count("shipyard_prewarehouse_inbound_returns") == 0
    assert _count("shipyard_prewarehouse_inbound_manual_expectations") == 0
    assert _count("shipyard_prewarehouse_inbound_expected_transfers") == 0
    assert _audit_count(ACTION_SHIPYARD_PREWAREHOUSE_INBOUND_EXCEPTION_RESOLVED) == 3


def test_reassign_open_source_moves_expectation_without_touching_stock(
    client, auth_headers
):
    source = f"DN-B186-RA-SRC-{uuid.uuid4().hex[:8]}"
    current = f"DN-B186-RA-DST-{uuid.uuid4().hex[:8]}"
    ship = "H-B186-RA"
    _import(
        client,
        auth_headers,
        "B186-reassign-multi",
        [
            _row(source, pallet="P-RA", qty="6", ship=ship),
            _row(current, pallet="P-RA-CUR", qty="1", ship=ship),
        ],
    )
    source_session = _open_ok(client, auth_headers, source)["session"]["session_id"]
    _register_ok(client, auth_headers, source_session, _pallet("P-RA", "2", ship=ship))
    current_opened = _open_ok(client, auth_headers, current)
    current_session = current_opened["session"]["session_id"]
    _register_ok(
        client,
        auth_headers,
        current_session,
        _pallet("P-RA-CUR", "1", ship=ship),
    )
    unexpected = _post_unexpected(
        client,
        auth_headers,
        current_session,
        _unexpected(
            target_kind="PALLET",
            ship_no=ship,
            pallet_no="P-RA",
            item_name=None,
            material_spec="规格甲",
            actual_quantity="4",
            location="LOC-RA-U",
        ),
    )
    assert unexpected.status_code == 201, unexpected.get_json()
    assert _close(client, auth_headers, current_session).status_code == 200
    items = _list_ok(client, auth_headers, delivery_note_no=current)["items"]
    assert len(items) == 1
    exception = items[0]
    assert exception["type"] == "UNEXPECTED"
    assert exception["expected_quantity"] == "0.0000"
    assert exception["actual_quantity"] == "4.0000"
    detail = _detail_ok(client, auth_headers, exception["exception_id"])
    assert detail["reassign_candidates"] == [
        {"delivery_note_no": source, "available_quantity": "4.0000"}
    ]
    before_stock = _objects(client, auth_headers)
    before_object = next(
        obj
        for obj in before_stock["objects"]
        if obj["object_type"] == "PALLET" and obj["pallet_no"] == "P-RA"
    )
    assert _spec(before_object, "规格甲")["remaining_quantity"] == "6.0000"
    source_before = _session_detail(client, auth_headers, source_session)
    p_ra_before = next(t for t in source_before["targets"] if t["pallet_no"] == "P-RA")
    assert p_ra_before["buckets"][0]["listed_quantity"] == "6.0000"

    _conflict(
        _resolve(
            client,
            auth_headers,
            exception["exception_id"],
            {"client_request_id": _new_key("self-source"), "action": "REASSIGN", "source_delivery_note_no": current},
        ),
        "SOURCE_EXPECTED_INSUFFICIENT",
    )
    key = _new_key("reassign")
    payload = {
        "client_request_id": key,
        "action": "REASSIGN",
        "source_delivery_note_no": source,
        "note": "  同桶未收预期转入  ",
    }
    resolved = _resolve_ok(client, auth_headers, exception["exception_id"], payload)
    assert resolved["status"] == "PROCESSED"
    assert resolved["resolution"] == "REASSIGN"
    assert resolved["source_delivery_note_no"] == source
    assert resolved["target_delivery_note_no"] == current
    assert resolved["note"] == "同桶未收预期转入"
    # The frozen snapshot stays UNEXPECTED: 0 expected, 4 actual, +4 difference.
    assert (
        resolved["expected_quantity"],
        resolved["actual_quantity"],
        resolved["difference_quantity"],
    ) == ("0.0000", "4.0000", "4.0000")
    assert resolved["transfer"]["kind"] == "REASSIGN"
    assert resolved["transfer"]["from_delivery_note_no"] == source
    assert resolved["transfer"]["to_delivery_note_no"] == current
    assert resolved["transfer"]["quantity"] == "4.0000"
    assert resolved["return"] is None
    assert _resolve_ok(client, auth_headers, exception["exception_id"], payload) == resolved
    assert _count("shipyard_prewarehouse_inbound_expected_transfers") == 1
    assert _count("shipyard_prewarehouse_inbound_returns") == 0
    _db_rejects(
        "UPDATE shipyard_prewarehouse_inbound_expected_transfers SET quantity = 0 WHERE transfer_id = %s",
        (resolved["transfer"]["transfer_id"],),
    )
    _db_rejects(
        "UPDATE shipyard_prewarehouse_inbound_expected_transfers SET kind = 'OTHER' WHERE transfer_id = %s",
        (resolved["transfer"]["transfer_id"],),
    )

    source_after = _session_detail(client, auth_headers, source_session)
    p_ra_after = next(t for t in source_after["targets"] if t["pallet_no"] == "P-RA")
    # Six expected minus four reassigned = two still expected, and two received.
    assert p_ra_after["buckets"][0]["listed_quantity"] == "2.0000"
    assert p_ra_after["buckets"][0]["registered_quantity"] == "2.0000"
    after_stock = _objects(client, auth_headers)
    after_object = next(
        obj
        for obj in after_stock["objects"]
        if obj["object_type"] == "PALLET" and obj["pallet_no"] == "P-RA"
    )
    assert _spec(after_object, "规格甲")["actual_quantity"] == "6.0000"
    assert _spec(after_object, "规格甲")["remaining_quantity"] == "6.0000"
    # The source's remaining two expectations now exactly match its two receipts.
    # Closing therefore generates no second exception and cannot subtract again.
    assert _close(client, auth_headers, source_session).status_code == 200
    assert _list_ok(client, auth_headers, delivery_note_no=source)["total"] == 0
    assert _list_ok(client, auth_headers, delivery_note_no=current)["total"] == 1
    assert _count("shipyard_prewarehouse_inbound_expected_transfers") == 1


def test_reassign_rejects_insufficient_and_closed_sources_without_writes(
    client, auth_headers
):
    source = f"DN-B186-RAI-SRC-{uuid.uuid4().hex[:8]}"
    closed_source = f"DN-B186-RAI-CLOSED-{uuid.uuid4().hex[:8]}"
    current = f"DN-B186-RAI-DST-{uuid.uuid4().hex[:8]}"
    ship = "H-B186-RAI"
    _import(
        client,
        auth_headers,
        "B186-reassign-invalid",
        [
            _row(source, pallet="P-RAI", qty="5", ship=ship),
            _row(closed_source, pallet="P-RAI", qty="5", ship=ship),
            _row(current, pallet="P-RAI-C", qty="1", ship=ship),
        ],
    )
    source_session = _open_ok(client, auth_headers, source)["session"]["session_id"]
    _register_ok(client, auth_headers, source_session, _pallet("P-RAI", "2", ship=ship))
    closed_session = _open_ok(client, auth_headers, closed_source)["session"]["session_id"]
    _register_ok(
        client, auth_headers, closed_session, _pallet("P-RAI", "2", ship=ship)
    )
    assert _close(client, auth_headers, closed_session).status_code == 200
    current_session = _open_ok(client, auth_headers, current)["session"]["session_id"]
    _register_ok(
        client, auth_headers, current_session, _pallet("P-RAI-C", "1", ship=ship)
    )
    assert _post_unexpected(
        client,
        auth_headers,
        current_session,
        _unexpected(
            target_kind="PALLET",
            ship_no=ship,
            pallet_no="P-RAI",
            item_name=None,
            material_spec="规格甲",
            actual_quantity="4",
            location="LOC-RAI-U",
        ),
    ).status_code == 201
    assert _close(client, auth_headers, current_session).status_code == 200
    unexpected_item = _list_ok(client, auth_headers, delivery_note_no=current)["items"][0]
    detail = _detail_ok(client, auth_headers, unexpected_item["exception_id"])
    # Closed source is not offered; the open source shows only three available.
    assert detail["reassign_candidates"] == [
        {"delivery_note_no": source, "available_quantity": "3.0000"}
    ]
    before_stock = _objects(client, auth_headers)
    bodies = []
    for source_note, reason in ((source, "SOURCE_EXPECTED_INSUFFICIENT"), (closed_source, "SOURCE_EXPECTED_INSUFFICIENT")):
        response = _resolve(
            client,
            auth_headers,
            unexpected_item["exception_id"],
            {
                "client_request_id": _new_key("bad-source"),
                "action": "REASSIGN",
                "source_delivery_note_no": source_note,
            },
        )
        bodies.append(_conflict(response, reason))
    assert bodies[0]["available_quantity"] == "3.0000"
    after = _detail_ok(client, auth_headers, unexpected_item["exception_id"])
    assert after["status"] == "OPEN"
    assert after["transfer"] is None
    assert after["resolved_by"] is None and after["resolved_at"] is None
    assert _count("shipyard_prewarehouse_inbound_expected_transfers") == 0
    assert _audit_count(ACTION_SHIPYARD_PREWAREHOUSE_INBOUND_EXCEPTION_RESOLVED) == 0
    assert _objects(client, auth_headers) == before_stock
    source_detail = _session_detail(client, auth_headers, source_session)
    p_rai = next(t for t in source_detail["targets"] if t["pallet_no"] == "P-RAI")
    assert p_rai["buckets"][0]["listed_quantity"] == "5.0000"
    assert _list_ok(client, auth_headers, delivery_note_no=closed_source)["total"] == 1


def test_add_expected_appends_manual_expectation_and_preserves_receipts_stock(
    client, auth_headers
):
    note = f"DN-B186-ADD-{uuid.uuid4().hex[:8]}"
    ship = "H-B186-ADD"
    _import(client, auth_headers, note, [_row(note, pallet="P-ADD-OK", qty="1", ship=ship)])
    session_id = _open_ok(client, auth_headers, note)["session"]["session_id"]
    _register_ok(
        client, auth_headers, session_id, _pallet("P-ADD-OK", "1", ship=ship)
    )
    assert _post_unexpected(
        client,
        auth_headers,
        session_id,
        _unexpected(
            target_kind="PALLET",
            pallet_no="P-ADD-X",
            item_name=None,
            material_spec="规格甲",
            actual_quantity="3.5000",
            location="LOC-ADD-U",
        ),
    ).status_code == 201
    assert _close(client, auth_headers, session_id).status_code == 200
    item = _list_ok(client, auth_headers, delivery_note_no=note)["items"][0]
    assert item["type"] == "UNEXPECTED" and item["actual_quantity"] == "3.5000"
    note_before = _note_by_name(client, auth_headers, note)
    assert (note_before["bucket_total"], note_before["bucket_registered"]) == (1, 1)
    receipt_before = _sql_all(
        """
        SELECT receipt_id, event_id, actual_quantity, actual_storage_location
          FROM shipyard_prewarehouse_drawing_count_receipts
         WHERE session_id = %s ORDER BY receipt_id
        """,
        (session_id,),
    )
    stock_before = _objects(client, auth_headers)
    receipts_sum_before = _sql_one(
        "SELECT COALESCE(SUM(actual_quantity), 0) FROM shipyard_prewarehouse_drawing_count_receipts"
    )[0]

    payload = {
        "client_request_id": _new_key("add-expected"),
        "action": "ADD_EXPECTED",
        "note": " 完全无清单，补录本单预期 ",
    }
    resolved = _resolve_ok(client, auth_headers, item["exception_id"], payload)
    assert resolved["status"] == "PROCESSED"
    assert resolved["resolution"] == "ADD_EXPECTED"
    assert resolved["source_delivery_note_no"] is None
    assert resolved["target_delivery_note_no"] == note
    assert resolved["note"] == "完全无清单，补录本单预期"
    assert resolved["transfer"] is None and resolved["return"] is None
    assert (
        resolved["expected_quantity"],
        resolved["actual_quantity"],
        resolved["difference_quantity"],
    ) == ("0.0000", "3.5000", "3.5000")
    assert _resolve_ok(client, auth_headers, item["exception_id"], payload) == resolved
    assert _count("shipyard_prewarehouse_inbound_manual_expectations") == 1
    manual = _sql_one(
        """
        SELECT manual_expectation_id, warehouse_id, source_exception_id,
               delivery_note_no, target_kind, ship_no, pallet_no, material_spec,
               quantity, created_by, created_at, note
          FROM shipyard_prewarehouse_inbound_manual_expectations
        """
    )
    assert str(manual[2]) == item["exception_id"]
    assert manual[3] == note and manual[6] == "P-ADD-X"
    assert str(manual[8]) == "3.5000" and manual[9] == "admin"
    assert manual[10] is not None
    assert manual[11] == "完全无清单，补录本单预期"
    _db_rejects(
        "UPDATE shipyard_prewarehouse_inbound_manual_expectations SET quantity = 0 WHERE manual_expectation_id = %s",
        (str(manual[0]),),
    )
    _db_rejects(
        "UPDATE shipyard_prewarehouse_inbound_manual_expectations SET material_spec = ' 规格甲 ' WHERE manual_expectation_id = %s",
        (str(manual[0]),),
    )
    _db_rejects(
        "UPDATE shipyard_prewarehouse_inbound_manual_expectations SET note = '  有空格备注  ' WHERE manual_expectation_id = %s",
        (str(manual[0]),),
    )

    # The closed session remains closed, but its live expected ledger now shows
    # the manual line as well as its original registered receipt.
    after_session = _session_detail(client, auth_headers, session_id)
    assert after_session["session"]["status"] == "CLOSED"
    assert after_session["session"]["bucket_total"] == 2
    assert after_session["session"]["bucket_registered"] == 2
    added_target = next(
        t for t in after_session["targets"] if t["pallet_no"] == "P-ADD-X"
    )
    assert added_target["buckets"][0]["listed_quantity"] == "3.5000"
    assert added_target["buckets"][0]["registered"] is True
    note_after = _note_by_name(client, auth_headers, note)
    assert (note_after["bucket_total"], note_after["bucket_registered"]) == (2, 2)
    assert _objects(client, auth_headers) == stock_before
    assert _sql_all(
        """
        SELECT receipt_id, event_id, actual_quantity, actual_storage_location
          FROM shipyard_prewarehouse_drawing_count_receipts
         WHERE session_id = %s ORDER BY receipt_id
        """,
        (session_id,),
    ) == receipt_before
    assert _sql_one(
        "SELECT COALESCE(SUM(actual_quantity), 0) FROM shipyard_prewarehouse_drawing_count_receipts"
    )[0] == receipts_sum_before
    assert _count("shipyard_prewarehouse_inbound_returns") == 0
    _conflict(
        _resolve(
            client,
            auth_headers,
            item["exception_id"],
            {"client_request_id": _new_key("after-add"), "action": "RETURN"},
        ),
        "EXCEPTION_ALREADY_PROCESSED",
    )


def test_over_return_reduces_every_stock_read_and_blocks_outbound_overdraw(
    client, auth_headers
):
    ship = "H-B186-RET"
    note = f"DN-B186-RET-{uuid.uuid4().hex[:8]}"
    _import(
        client,
        auth_headers,
        note,
        [_row(note, pallet="P-RET", qty="2", ship=ship)],
    )
    session_id = _open_ok(client, auth_headers, note)["session"]["session_id"]
    _register_ok(
        client, auth_headers, session_id, _pallet("P-RET", "5", ship=ship)
    )
    assert _close(client, auth_headers, session_id).status_code == 200
    item = _list_ok(client, auth_headers, delivery_note_no=note)["items"][0]
    assert item["type"] == "OVER"
    before_obj = _object_by_pallet(client, auth_headers, ship=ship, pallet="P-RET")
    object_id = before_obj["object_id"]
    assert _spec(before_obj, "规格甲")["remaining_quantity"] == "5.0000"
    before_locations = _locations(client, auth_headers)
    before_receipts = _sql_all(
        """
        SELECT receipt_id, actual_quantity, actual_storage_location
          FROM shipyard_prewarehouse_drawing_count_receipts
         WHERE session_id = %s
        """,
        (session_id,),
    )

    payload = {
        "client_request_id": _new_key("return-over"),
        "action": "RETURN",
        "note": " 超收三件退回 ",
    }
    resolved = _resolve_ok(client, auth_headers, item["exception_id"], payload)
    assert resolved["status"] == "PROCESSED"
    assert resolved["resolution"] == "RETURN"
    assert resolved["source_delivery_note_no"] is None
    assert resolved["target_delivery_note_no"] is None
    assert resolved["note"] == "超收三件退回"
    returned = resolved["return"]
    assert returned["quantity"] == "3.0000"
    assert returned["target_kind"] == "PALLET"
    assert returned["ship_no"] == ship and returned["pallet_no"] == "P-RET"
    assert returned["material_spec"] == "规格甲"
    assert returned["returned_by"] == "admin" and returned["returned_at"]
    assert returned["note"] == "超收三件退回"
    assert resolved["transfer"] is None
    assert _resolve_ok(client, auth_headers, item["exception_id"], payload) == resolved
    assert _count("shipyard_prewarehouse_inbound_returns") == 1
    _db_rejects(
        "UPDATE shipyard_prewarehouse_inbound_returns SET quantity = 0 WHERE return_id = %s",
        (resolved["return"]["return_id"],),
    )
    _db_rejects(
        "UPDATE shipyard_prewarehouse_inbound_returns SET target_kind = 'DRAWING', drawing_no = 'D-X' WHERE return_id = %s",
        (resolved["return"]["return_id"],),
    )
    assert _sql_all(
        """
        SELECT receipt_id, actual_quantity, actual_storage_location
          FROM shipyard_prewarehouse_drawing_count_receipts
         WHERE session_id = %s
        """,
        (session_id,),
    ) == before_receipts
    assert _count("shipyard_prewarehouse_outbound_allocations") == 0

    after_obj = _get_object(client, auth_headers, object_id)["object"]
    assert after_obj["actual_quantity_total"] == "5.0000"
    assert after_obj["remaining_quantity_total"] == "2.0000"
    assert after_obj["outbound_quantity_total"] == "0"
    assert _spec(after_obj, "规格甲")["remaining_quantity"] == "2.0000"
    assert _spec(after_obj, "规格甲")["actual_quantity"] == "5.0000"
    listed = _objects(client, auth_headers)
    listed_obj = next(item for item in listed["objects"] if item["object_id"] == object_id)
    assert listed_obj["remaining_quantity_total"] == "2.0000"
    assert next(item for item in listed["objects"] if item["object_id"] == object_id) == after_obj
    after_locations = _locations(client, auth_headers)
    before_loc = next(
        entry
        for entry in before_locations["locations"]
        if entry["actual_storage_location"] == "LOC-B186"
    )
    after_loc = next(
        entry
        for entry in after_locations["locations"]
        if entry["actual_storage_location"] == "LOC-B186"
    )
    assert before_loc["actual_quantity_total"] == "5.0000"
    assert after_loc["actual_quantity_total"] == "2.0000"

    order = outbound._create_ok(
        client,
        auth_headers,
        lines=[
            {
                "ship_no": ship,
                "pallet_no": None,
                "material_spec": "规格甲",
                "requested_quantity": "5",
            }
        ],
    )
    order_id, line_id = order["order_id"], order["lines"][0]["line_id"]
    candidates = outbound._candidates_ok(client, auth_headers, order_id, line_id)
    candidate = next(c for c in candidates["candidates"] if c["object_id"] == object_id)
    assert candidate["remaining_quantity"] == "2.0000"
    photo = outbound._upload_ok(client, auth_headers, order_id, name="B186-return.png")
    overdraw = outbound._confirm(
        client,
        auth_headers,
        order_id,
        line_id,
        photos=[photo["photo_id"]],
        mode="SPEC",
        allocations=[
            {"object_id": object_id, "material_spec": "规格甲", "quantity": "3"}
        ],
    )
    assert overdraw.status_code == 409, overdraw.get_json()
    assert overdraw.get_json()["reason"] == "INSUFFICIENT_STOCK"
    assert _count("shipyard_prewarehouse_outbound_allocations") == 0
    success = outbound._confirm_ok(
        client,
        auth_headers,
        order_id,
        line_id,
        photos=[photo["photo_id"]],
        mode="SPEC",
        allocations=[
            {"object_id": object_id, "material_spec": "规格甲", "quantity": "2"}
        ],
    )
    assert success["fulfilled_quantity_total"] == "2.0000"
    final_obj = _get_object(client, auth_headers, object_id)["object"]
    assert final_obj["actual_quantity_total"] == "5.0000"
    assert final_obj["outbound_quantity_total"] == "2.0000"
    assert final_obj["remaining_quantity_total"] == "0.0000"
    assert final_obj["stock_status"] == "OUTBOUND"


def test_return_unexpected_full_for_drawing_scoped_object(
    client, auth_headers
):
    note = f"DN-B186-RET-DRAW-{uuid.uuid4().hex[:8]}"
    ship = "H-B186-RET-DRAW"
    _import(
        client,
        auth_headers,
        note,
        [_row(note, pallet="P-EQ", qty="1", ship=ship, drawing_no="D-EQ")],
    )
    session_id = _open_ok(client, auth_headers, note)["session"]["session_id"]
    _register_ok(client, auth_headers, session_id, _pallet("P-EQ", "1", ship=ship))
    assert _post_unexpected(
        client,
        auth_headers,
        session_id,
        _unexpected(
            target_kind="DRAWING",
            ship_no=ship,
            drawing_no="D-UNEXP-RET",
            item_name=None,
            material_spec=None,
            actual_quantity="3",
            location="LOC-DRAW-U",
        ),
    ).status_code == 201
    assert _close(client, auth_headers, session_id).status_code == 200
    item = _list_ok(client, auth_headers, delivery_note_no=note)["items"][0]
    assert item["type"] == "UNEXPECTED"
    obj = next(
        obj
        for obj in _objects(client, auth_headers)["objects"]
        if obj["object_type"] == "DRAWING" and obj["drawing_no"] == "D-UNEXP-RET"
    )
    object_id = obj["object_id"]
    assert _spec(obj, None)["remaining_quantity"] == "3.0000"
    resolved = _resolve_ok(
        client,
        auth_headers,
        item["exception_id"],
        {"client_request_id": _new_key("return-unexpected"), "action": "RETURN"},
    )
    assert resolved["return"]["quantity"] == "3.0000"
    assert resolved["return"]["target_kind"] == "DRAWING"
    assert resolved["return"]["drawing_no"] == "D-UNEXP-RET"
    final_obj = _get_object(client, auth_headers, object_id)["object"]
    assert final_obj["actual_quantity_total"] == "3.0000"
    assert final_obj["remaining_quantity_total"] == "0.0000"
    assert final_obj["specifications"][0]["material_spec"] is None
    assert final_obj["specifications"][0]["remaining_quantity"] == "0.0000"


def test_return_rejected_when_stock_already_consumed_and_exception_stays_open(
    client, auth_headers
):
    note, _session_id, over = _one_pallet_exception(
        client,
        auth_headers,
        prefix="RETBOUT",
        expected="2",
        actual="5",
        pallet="P-RB",
        ship="H-B186-RB",
    )
    assert over["type"] == "OVER"
    obj = _object_by_pallet(client, auth_headers, ship="H-B186-RB", pallet="P-RB")
    object_id = obj["object_id"]
    order = outbound._create_ok(
        client,
        auth_headers,
        lines=[
            {
                "ship_no": "H-B186-RB",
                "pallet_no": None,
                "material_spec": "规格甲",
                "requested_quantity": "5",
            }
        ],
    )
    order_id, line_id = order["order_id"], order["lines"][0]["line_id"]
    photo = outbound._upload_ok(client, auth_headers, order_id, name="B186-return-reject.png")
    occupied = outbound._confirm_ok(
        client,
        auth_headers,
        order_id,
        line_id,
        photos=[photo["photo_id"]],
        mode="SPEC",
        allocations=[
            {"object_id": object_id, "material_spec": "规格甲", "quantity": "4"}
        ],
    )
    assert occupied["fulfilled_quantity_total"] == "4.0000"
    before_stock = _objects(client, auth_headers)
    before_detail = _detail_ok(client, auth_headers, over["exception_id"])
    response = _resolve(
        client,
        auth_headers,
        over["exception_id"],
        {"client_request_id": _new_key("return-too-much"), "action": "RETURN"},
    )
    conflict = _conflict(response, "RETURN_EXCEEDS_AVAILABLE")
    assert conflict["available_quantity"] == "1.0000"
    assert conflict["required_quantity"] == "3.0000"
    assert _detail_ok(client, auth_headers, over["exception_id"]) == before_detail
    assert _count("shipyard_prewarehouse_inbound_returns") == 0
    assert _count("shipyard_prewarehouse_outbound_allocations") == 1
    assert _audit_count(ACTION_SHIPYARD_PREWAREHOUSE_INBOUND_EXCEPTION_RESOLVED) == 0
    after_stock = _objects(client, auth_headers)
    detail_obj = next(item for item in after_stock["objects"] if item["object_id"] == object_id)
    assert detail_obj["actual_quantity_total"] == "5.0000"
    assert detail_obj["outbound_quantity_total"] == "4.0000"
    assert detail_obj["remaining_quantity_total"] == "1.0000"
    # The exception is still OPEN and can be handled without touching stock.
    accepted = _resolve_ok(
        client,
        auth_headers,
        over["exception_id"],
        {"client_request_id": _new_key("accept-after-reject"), "action": "ACCEPT_STOCK"},
    )
    assert accepted["status"] == "PROCESSED"
    assert _objects(client, auth_headers) == after_stock


def test_close_audit_failure_rolls_back_closed_status_and_snapshot(
    client, auth_headers, monkeypatch
):
    note = f"DN-B186-CLOSEFAIL-{uuid.uuid4().hex[:8]}"
    _import(client, auth_headers, note)
    session_id = _open_ok(client, auth_headers, note)["session"]["session_id"]
    _register_ok(client, auth_headers, session_id, _pallet("P-1", "3"))

    def fail_audit(*args, **kwargs):
        raise RuntimeError("B186 synthetic close audit failure")

    monkeypatch.setattr(service, "write_audit_log", fail_audit)
    with pytest.raises(RuntimeError, match="B186 synthetic close audit failure"):
        _close(client, auth_headers, session_id)
    failed = _session_detail(client, auth_headers, session_id)
    assert failed["session"]["status"] == "OPEN"
    assert failed["session"]["closed_by"] is None
    assert failed["session"]["closed_at"] is None
    assert _count("shipyard_prewarehouse_inbound_exception_cases") == 0
    assert _count("shipyard_prewarehouse_inbound_exceptions") == 0
    assert _audit_count(ACTION_SHIPYARD_PREWAREHOUSE_INBOUND_EXCEPTION_GENERATED) == 0
    monkeypatch.undo()
    closed = _close(client, auth_headers, session_id)
    assert closed.status_code == 200, closed.get_json()
    assert closed.get_json()["session"]["status"] == "CLOSED"
    items = _list_ok(client, auth_headers, delivery_note_no=note)["items"]
    assert len(items) == 1 and items[0]["type"] == "SHORT"


def test_resolution_audit_failure_rolls_back_transfer_return_stock_and_audits(
    client, auth_headers, monkeypatch
):
    note, _session_id = _seed_mixed_exception_note(client, auth_headers)
    items = _list_ok(client, auth_headers, delivery_note_no=note)["items"]
    by_type = {item["type"]: item for item in items}
    stock_before = _objects(client, auth_headers)
    receipts_before = _sql_all(
        "SELECT receipt_id, actual_quantity, actual_storage_location FROM shipyard_prewarehouse_drawing_count_receipts ORDER BY receipt_id"
    )

    def fail_audit(*args, **kwargs):
        raise RuntimeError("B186 synthetic resolution audit failure")

    target = f"DN-B186-AUDIT-TARGET-{uuid.uuid4().hex[:8]}"
    with monkeypatch.context() as patch:
        patch.setattr(service, "write_audit_log", fail_audit)
        with pytest.raises(RuntimeError, match="B186 synthetic resolution audit failure"):
            _resolve(
                client,
                auth_headers,
                by_type["SHORT"]["exception_id"],
                {
                    "client_request_id": _new_key("audit-reship"),
                    "action": "RESHIP",
                    "target_delivery_note_no": target,
                },
            )
    assert _detail_ok(client, auth_headers, by_type["SHORT"]["exception_id"])["status"] == "OPEN"
    assert _count("shipyard_prewarehouse_inbound_expected_transfers") == 0
    assert _list_ok(client, auth_headers, delivery_note_no=target)["total"] == 0
    assert _audit_count(ACTION_SHIPYARD_PREWAREHOUSE_INBOUND_EXCEPTION_RESOLVED) == 0
    assert _objects(client, auth_headers) == stock_before

    with monkeypatch.context() as patch:
        patch.setattr(service, "write_audit_log", fail_audit)
        with pytest.raises(RuntimeError, match="B186 synthetic resolution audit failure"):
            _resolve(
                client,
                auth_headers,
                by_type["OVER"]["exception_id"],
                {"client_request_id": _new_key("audit-return"), "action": "RETURN"},
            )
    over = _detail_ok(client, auth_headers, by_type["OVER"]["exception_id"])
    assert over["status"] == "OPEN" and over["return"] is None
    assert over["resolved_by"] is None and over["resolved_at"] is None
    assert _count("shipyard_prewarehouse_inbound_returns") == 0
    assert _audit_count(ACTION_SHIPYARD_PREWAREHOUSE_INBOUND_EXCEPTION_RESOLVED) == 0
    assert _objects(client, auth_headers) == stock_before
    assert _sql_all(
        "SELECT receipt_id, actual_quantity, actual_storage_location FROM shipyard_prewarehouse_drawing_count_receipts ORDER BY receipt_id"
    ) == receipts_before
    # No idempotency reservation survives either failure.
    assert _count(
        "shipyard_prewarehouse_inbound_exceptions",
        "WHERE client_request_id IS NOT NULL",
    ) == 0


def test_exception_list_filters_pagination_and_stable_order(client, auth_headers):
    note, _session_id = _seed_mixed_exception_note(client, auth_headers)
    all_items = _list_ok(client, auth_headers, delivery_note_no=note, limit=200)["items"]
    assert len(all_items) == 4
    first = _list_ok(client, auth_headers, delivery_note_no=note, limit=2, offset=0)
    second = _list_ok(client, auth_headers, delivery_note_no=note, limit=2, offset=2)
    assert first["total"] == second["total"] == 4
    assert len(first["items"]) == len(second["items"]) == 2
    assert first["items"] + second["items"] == all_items
    assert _list_ok(client, auth_headers, delivery_note_no=note, offset=10)["items"] == []
    for kind in ("SHORT", "NOT_ARRIVED", "OVER", "UNEXPECTED"):
        filtered = _list_ok(client, auth_headers, delivery_note_no=note, type=kind)
        assert filtered["total"] == 1
        assert filtered["items"][0]["type"] == kind
    assert _list_ok(client, auth_headers, delivery_note_no=note, status="OPEN")["total"] == 4
    assert _list_ok(client, auth_headers, delivery_note_no=note, status="PROCESSED")["total"] == 0
    assert _list_ok(client, auth_headers, delivery_note_no="NO-SUCH-NOTE")["total"] == 0

    base = {"warehouse_id": "1"}
    invalid_queries = [
        {},
        {"warehouse_id": "x"},
        {"warehouse_id": "0"},
        {**base, "status": "BAD"},
        {**base, "type": "BAD"},
        {**base, "delivery_note_no": "   "},
        {**base, "limit": "0"},
        {**base, "limit": "201"},
        {**base, "limit": "x"},
        {**base, "offset": "-1"},
    ]
    for query in invalid_queries:
        response = client.get(EXCEPTIONS_URL, query_string=query, headers=auth_headers)
        assert response.status_code == 400, (query, response.get_json())
        assert response.get_json()["error"] == "prewarehouse_inbound_exception_request_invalid"

    missing = client.get(
        f"{EXCEPTIONS_URL}/{uuid.uuid4()}", headers=auth_headers
    )
    assert missing.status_code == 404
    assert missing.get_json()["error"] == "prewarehouse_inbound_exception_not_found"
    _resolve_ok(
        client,
        auth_headers,
        next(item for item in all_items if item["type"] == "NOT_ARRIVED")["exception_id"],
        {"client_request_id": _new_key("filter-cancel"), "action": "CANCEL"},
    )
    processed = _list_ok(client, auth_headers, delivery_note_no=note, status="PROCESSED")
    assert processed["total"] == 1
    assert processed["items"][0]["type"] == "NOT_ARRIVED"
    still_open = _list_ok(
        client, auth_headers, delivery_note_no=note, status="OPEN", type="SHORT"
    )
    assert still_open["total"] == 1


def test_read_write_permissions_scope_and_cross_warehouse_404(
    client, auth_headers
):
    note, _session_id = _seed_mixed_exception_note(client, auth_headers)
    items = _list_ok(client, auth_headers, delivery_note_no=note)["items"]
    na = next(item for item in items if item["type"] == "NOT_ARRIVED")
    exception_id = na["exception_id"]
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
    no_page = drawing._create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=[],
        warehouse_ids=[1],
    )
    other_warehouse = drawing._create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=["inbound"],
        warehouse_ids=[2],
    )

    receiver_list = _list(client, receiver)
    assert receiver_list.status_code == 200
    assert exception_id in [
        item["exception_id"] for item in receiver_list.get_json()["items"]
    ]
    assert receiver_list.get_json()["total"] == 4
    assert _detail_ok(client, receiver, exception_id)["status"] == "OPEN"
    assert _detail(client, viewer, exception_id).status_code == 200
    assert _resolve(
        client,
        viewer,
        exception_id,
        {"client_request_id": _new_key("viewer-cancel"), "action": "CANCEL"},
    ).status_code == 403
    assert _list(client, no_page).status_code == 403
    assert _detail(client, no_page, exception_id).status_code == 403
    assert _resolve(
        client,
        no_page,
        exception_id,
        {"client_request_id": _new_key("no-page-cancel"), "action": "CANCEL"},
    ).status_code == 403
    unauthorized_list = _list(client, other_warehouse)
    # The shared auth middleware rejects an explicit out-of-scope warehouse_id
    # in the query before a route runs; detail/resolve have no warehouse_id and
    # therefore return the same 404 as an unknown exception id.
    assert unauthorized_list.status_code == 403
    assert _detail(client, other_warehouse, exception_id).status_code == 404
    assert _resolve(
        client,
        other_warehouse,
        exception_id,
        {"client_request_id": _new_key("cross-wh-cancel"), "action": "CANCEL"},
    ).status_code == 404
    assert _detail_ok(client, auth_headers, exception_id)["status"] == "OPEN"
    assert _audit_count(ACTION_SHIPYARD_PREWAREHOUSE_INBOUND_EXCEPTION_RESOLVED) == 0
    anonymous = client.get(EXCEPTIONS_URL, query_string={"warehouse_id": 1})
    assert anonymous.status_code in (401, 403)

    changed = _resolve_ok(
        client,
        receiver,
        exception_id,
        {"client_request_id": _new_key("receiver-cancel"), "action": "CANCEL"},
    )
    assert changed["status"] == "PROCESSED"
    assert changed["resolution"] == "CANCEL"
    assert changed["resolved_by"] not in (None, "admin")


def test_same_idempotency_key_is_scoped_per_warehouse(client, auth_headers):
    note1 = f"DN-B186-WH1-{uuid.uuid4().hex[:8]}"
    note2 = f"DN-B186-WH2-{uuid.uuid4().hex[:8]}"
    _import(client, auth_headers, note1)
    _open1 = _open_ok(client, auth_headers, note1)["session"]["session_id"]
    _register_ok(client, auth_headers, _open1, _pallet("P-1", "3"))
    assert _close(client, auth_headers, _open1).status_code == 200
    exc1 = _list_ok(client, auth_headers, delivery_note_no=note1)["items"][0]

    _import(
        client,
        auth_headers,
        note2,
        [_row(note2, pallet="P-W2", qty="5", ship="H-B186-W2")],
        warehouse_id=2,
    )
    _open2 = _open_ok(client, auth_headers, note2, warehouse_id=2)["session"]["session_id"]
    _register_ok(
        client,
        auth_headers,
        _open2,
        _pallet("P-W2", "4", ship="H-B186-W2"),
    )
    assert _close(client, auth_headers, _open2).status_code == 200
    exc2 = _list_ok(
        client, auth_headers, warehouse_id=2, delivery_note_no=note2
    )["items"][0]
    assert exc2["type"] == "SHORT"
    key = _new_key("same-key-per-warehouse")
    payload = {"client_request_id": key, "action": "ACCEPT_SHORT"}
    first = _resolve_ok(client, auth_headers, exc1["exception_id"], payload)
    second = _resolve_ok(client, auth_headers, exc2["exception_id"], payload)
    assert first["status"] == second["status"] == "PROCESSED"
    assert first["exception_id"] != second["exception_id"]
    assert _count(
        "shipyard_prewarehouse_inbound_exceptions",
        f"WHERE client_request_id = '{key}'",
    ) == 2
    assert _audit_count(ACTION_SHIPYARD_PREWAREHOUSE_INBOUND_EXCEPTION_RESOLVED) == 2


def test_multiple_imports_same_note_are_summed_before_close(client, auth_headers):
    note = f"DN-B186-SUM-{uuid.uuid4().hex[:8]}"
    ship = "H-B186-SUM"
    row_one = _row(
        note, pallet="/", qty="2.5000", ship=ship, drawing_no="D-SUM", item="图物"
    )
    row_two = _row(
        note, pallet="/", qty="3.0000", ship=ship, drawing_no="D-SUM", item="图物二"
    )
    _import(client, auth_headers, note, [row_one])
    _import(client, auth_headers, note, [row_two])
    notes_before = _note_by_name(client, auth_headers, note)
    assert notes_before["bucket_total"] == 1
    assert notes_before["line_total"] == 2
    opened = _open_ok(client, auth_headers, note)
    target = next(
        t
        for t in opened["targets"]
        if t["target_kind"] == "DRAWING" and t["drawing_no"] == "D-SUM"
    )
    assert target["buckets"][0]["listed_quantity"] == "5.5000"
    assert target["buckets"][0]["item_names"] == ["图物", "图物二"]
    session_id = opened["session"]["session_id"]
    _register_ok(
        client,
        auth_headers,
        session_id,
        _drawing_register("D-SUM", "2.2500", ship=ship, spec="规格甲"),
    )
    assert _close(client, auth_headers, session_id).status_code == 200
    item = _list_ok(client, auth_headers, delivery_note_no=note)["items"][0]
    assert (
        item["type"],
        item["expected_quantity"],
        item["actual_quantity"],
        item["difference_quantity"],
    ) == ("SHORT", "5.5000", "2.2500", "-3.2500")
    detail = _detail_ok(client, auth_headers, item["exception_id"])
    refs = detail["source_refs"]
    assert len(refs) == 2
    assert {ref["listed_quantity"] for ref in refs} == {"2.5000", "3.0000"}
    assert len({ref["import_id"] for ref in refs}) == 2
    assert all(ref["source_kind"] == "IMPORT_LINE" for ref in refs)
    assert len(detail["receipt_refs"]) == 1
    # Both immutable import lines are still present and untouched.
    raw_lines = _count(
        "shipyard_prewarehouse_items",
        "WHERE delivery_note_no = '" + note + "'",
    ) + _count(
        "shipyard_prewarehouse_pool_lines",
        "WHERE delivery_note_no = '" + note + "'",
    )
    assert raw_lines == 2


def test_reship_second_short_can_continue_to_a_third_target(client, auth_headers):
    source, _session_id, first = _one_pallet_exception(
        client,
        auth_headers,
        prefix="SHORTCHAIN",
        expected="5",
        actual="3",
        pallet="P-CHAIN",
        ship="H-B186-CHAIN",
    )
    assert first["difference_quantity"] == "-2.0000"
    target1 = f"DN-B186-CHAIN-T1-{uuid.uuid4().hex[:8]}"
    _resolve_ok(
        client,
        auth_headers,
        first["exception_id"],
        {
            "client_request_id": _new_key("chain-one"),
            "action": "RESHIP",
            "target_delivery_note_no": target1,
        },
    )
    t1_session = _open_ok(client, auth_headers, target1)["session"]["session_id"]
    _register_ok(
        client,
        auth_headers,
        t1_session,
        _pallet("P-CHAIN", "1", ship="H-B186-CHAIN"),
    )
    assert _close(client, auth_headers, t1_session).status_code == 200
    second = _list_ok(client, auth_headers, delivery_note_no=target1)["items"][0]
    assert second["type"] == "SHORT"
    assert (
        second["expected_quantity"],
        second["actual_quantity"],
        second["difference_quantity"],
    ) == ("2.0000", "1.0000", "-1.0000")
    assert second["exception_id"] != first["exception_id"]
    target2 = f"DN-B186-CHAIN-T2-{uuid.uuid4().hex[:8]}"
    second_resolved = _resolve_ok(
        client,
        auth_headers,
        second["exception_id"],
        {
            "client_request_id": _new_key("chain-two"),
            "action": "RESHIP",
            "target_delivery_note_no": target2,
            "note": "再次少收，续补一件",
        },
    )
    assert second_resolved["status"] == "PROCESSED"
    assert second_resolved["transfer"]["quantity"] == "1.0000"
    assert second_resolved["source_delivery_note_no"] == target1
    assert second_resolved["target_delivery_note_no"] == target2
    t2_opened = _open_ok(client, auth_headers, target2)
    t2_target = next(
        t for t in t2_opened["targets"] if t["pallet_no"] == "P-CHAIN"
    )
    assert t2_target["buckets"][0]["listed_quantity"] == "1.0000"
    t2_session = t2_opened["session"]["session_id"]
    _register_ok(
        client,
        auth_headers,
        t2_session,
        _pallet("P-CHAIN", "1", ship="H-B186-CHAIN"),
    )
    assert _close(client, auth_headers, t2_session).status_code == 200
    assert _list_ok(client, auth_headers, delivery_note_no=target2)["total"] == 0
    # The original frozen exception is unchanged when the next batch is short.
    original = _detail_ok(client, auth_headers, first["exception_id"])
    assert original["status"] == "PROCESSED"
    assert original["expected_quantity"] == "5.0000"
    assert original["actual_quantity"] == "3.0000"
    assert original["difference_quantity"] == "-2.0000"
    assert _count("shipyard_prewarehouse_inbound_expected_transfers") == 2
    assert _count("shipyard_prewarehouse_inbound_exceptions") == 2


def test_cross_warehouse_same_bucket_is_not_a_reassign_candidate_or_raw_import(
    client, auth_headers
):
    note = f"DN-B186-CW1-{uuid.uuid4().hex[:8]}"
    other_note = f"DN-B186-CW2-{uuid.uuid4().hex[:8]}"
    ship = "H-B186-CW"
    _import(
        client,
        auth_headers,
        note,
        [_row(note, pallet="P-CW-BASE", qty="1", ship=ship)],
    )
    # Use a separate warehouse with the same ship/pallet/spec bucket. Its raw
    # expected quantity must never enter warehouse 1's candidates or ledger.
    _import(
        client,
        auth_headers,
        other_note,
        [_row(other_note, pallet="P-CW-SHARED", qty="10", ship=ship)],
        warehouse_id=2,
    )
    other_session = _open_ok(client, auth_headers, other_note, warehouse_id=2)[
        "session"
    ]["session_id"]
    session_id = _open_ok(client, auth_headers, note)["session"]["session_id"]
    _register_ok(
        client,
        auth_headers,
        session_id,
        _pallet("P-CW-BASE", "1", ship=ship),
    )
    assert _post_unexpected(
        client,
        auth_headers,
        session_id,
        _unexpected(
            target_kind="PALLET",
            ship_no=ship,
            pallet_no="P-CW-SHARED",
            item_name=None,
            material_spec="规格甲",
            actual_quantity="2",
            location="LOC-CW",
        ),
    ).status_code == 201
    assert _close(client, auth_headers, session_id).status_code == 200
    unexpected_item = _list_ok(client, auth_headers, delivery_note_no=note)["items"][0]
    assert unexpected_item["type"] == "UNEXPECTED"
    assert unexpected_item["expected_quantity"] == "0.0000"
    assert unexpected_item["actual_quantity"] == "2.0000"
    detail = _detail_ok(client, auth_headers, unexpected_item["exception_id"])
    assert detail["reassign_candidates"] == []
    _conflict(
        _resolve(
            client,
            auth_headers,
            unexpected_item["exception_id"],
            {
                "client_request_id": _new_key("cross-warehouse-source"),
                "action": "REASSIGN",
                "source_delivery_note_no": other_note,
            },
        ),
        "SOURCE_EXPECTED_INSUFFICIENT",
    )
    assert _detail_ok(client, auth_headers, unexpected_item["exception_id"])["status"] == "OPEN"
    other_detail = _session_detail(client, auth_headers, other_session)
    assert other_detail["session"]["status"] == "OPEN"
    other_target = next(
        t for t in other_detail["targets"] if t["pallet_no"] == "P-CW-SHARED"
    )
    assert other_target["buckets"][0]["listed_quantity"] == "10.0000"
    assert _count("shipyard_prewarehouse_inbound_expected_transfers") == 0


def test_reassign_can_select_imported_source_without_a_count_session(
    client, auth_headers
):
    source = f"DN-B186-NS-SRC-{uuid.uuid4().hex[:8]}"
    current = f"DN-B186-NS-DST-{uuid.uuid4().hex[:8]}"
    ship = "H-B186-NS"
    _import(
        client,
        auth_headers,
        "B186-no-session-reassign",
        [
            _row(source, pallet="P-NS", qty="5", ship=ship),
            _row(current, pallet="P-NS-C", qty="1", ship=ship),
        ],
    )
    # Deliberately do not open a session for source: imported and not CLOSED
    # means it is an available unclosed source for reassignment.
    current_session = _open_ok(client, auth_headers, current)["session"]["session_id"]
    _register_ok(
        client, auth_headers, current_session, _pallet("P-NS-C", "1", ship=ship)
    )
    assert _post_unexpected(
        client,
        auth_headers,
        current_session,
        _unexpected(
            target_kind="PALLET",
            ship_no=ship,
            pallet_no="P-NS",
            item_name=None,
            material_spec="规格甲",
            actual_quantity="4",
            location="LOC-NS-U",
        ),
    ).status_code == 201
    assert _close(client, auth_headers, current_session).status_code == 200
    item = _list_ok(client, auth_headers, delivery_note_no=current)["items"][0]
    assert item["type"] == "UNEXPECTED"
    detail = _detail_ok(client, auth_headers, item["exception_id"])
    assert detail["reassign_candidates"] == [
        {"delivery_note_no": source, "available_quantity": "5.0000"}
    ]
    resolved = _resolve_ok(
        client,
        auth_headers,
        item["exception_id"],
        {
            "client_request_id": _new_key("no-session-reassign"),
            "action": "REASSIGN",
            "source_delivery_note_no": source,
        },
    )
    assert resolved["status"] == "PROCESSED"
    assert resolved["transfer"]["source_exception_id"] == item["exception_id"]
    assert resolved["transfer"]["from_delivery_note_no"] == source
    assert resolved["transfer"]["quantity"] == "4.0000"
    # One expected unit remains, so the previously session-less note can now
    # be opened and shows the decremented expectation.
    source_opened = _open_ok(client, auth_headers, source)
    p_ns = next(t for t in source_opened["targets"] if t["pallet_no"] == "P-NS")
    assert p_ns["buckets"][0]["listed_quantity"] == "1.0000"

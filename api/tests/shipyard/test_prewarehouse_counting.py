"""B148: delivery-note counting sessions, registrations and checklist readiness."""

from __future__ import annotations

import hashlib
import os
import threading
import uuid
from datetime import date
from decimal import Decimal
from io import BytesIO
from pathlib import Path

import psycopg2
import pytest
from openpyxl import Workbook
from sqlalchemy.orm import sessionmaker

import models.database as database
from db_test_context import get_raw_connection
from services.shipyard.errors import PreWarehouseCountAlreadyRegisteredError
from services.shipyard.prewarehouse_count_service import (
    open_prewarehouse_count_session,
    record_prewarehouse_count_registration,
)


IMPORT_URL = "/api/shipyard/prewarehouse/imports"
NOTES_URL = "/api/shipyard/prewarehouse/counting/delivery-notes"
SESSIONS_URL = "/api/shipyard/prewarehouse/counting/sessions"
CHECKLISTS_URL = "/api/shipyard/prewarehouse/counting/checklists"
ROOT = Path(__file__).resolve().parents[3]
MIGRATION_PATHS = [
    ROOT / "db" / "migrations" / "114_shipyard_prewarehouse_core.sql",
    ROOT / "db" / "migrations" / "115_shipyard_prewarehouse_receipts.sql",
    ROOT / "db" / "migrations" / "116_shipyard_prewarehouse_actual_location.sql",
    ROOT / "db" / "migrations" / "117_shipyard_prewarehouse_exceptions.sql",
    ROOT / "db" / "migrations" / "118_shipyard_prewarehouse_pools.sql",
    ROOT / "db" / "migrations" / "119_shipyard_prewarehouse_count.sql",
    ROOT / "db" / "migrations" / "122_shipyard_prewarehouse_item_description.sql",
]
MIGRATION_119 = ROOT / "db" / "migrations" / "119_shipyard_prewarehouse_count.sql"
HEADERS = [
    "工程号（船号）",
    "托盘号",
    "托盘描述",
    "图号",
    "物资名称",
    "单位",
    "重量(kg)",
    "到货数量",
    "送货单号",
    "PO号",
    "PO行号",
    "改单号",
    "供应商",
    "收货日期",
    "存放位置",
    "备注",
]


def _ensure_prewarehouse_schema():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    try:
        cursor = connection.cursor()
        for migration_path in MIGRATION_PATHS:
            cursor.execute(migration_path.read_text(encoding="utf-8"))
        cursor.close()
    finally:
        connection.close()


_ensure_prewarehouse_schema()


def _row(**overrides):
    row = {
        "工程号（船号）": "H-B148",
        "托盘号": "P-B148",
        "托盘描述": "规格-B148",
        "图号": "D-B148",
        "物资名称": "物资-B148",
        "单位": "件",
        "重量(kg)": 1.25,
        "到货数量": 5,
        "送货单号": "DN-B148",
        "PO号": "PO-B148",
        "PO行号": "10",
        "改单号": "CO-B148",
        "供应商": "供应商-B148",
        "收货日期": date(2026, 12, 25),
        "存放位置": "来源位-B148",
        "备注": "备注-B148",
    }
    row.update(overrides)
    return row


def _xlsx(rows):
    workbook = Workbook()
    worksheet = workbook.active
    worksheet.title = "交货明细"
    worksheet.append(HEADERS)
    for row in rows:
        worksheet.append([row.get(label) for label in HEADERS])
    stream = BytesIO()
    workbook.save(stream)
    workbook.close()
    return stream.getvalue()


def _import_rows(
    client,
    headers,
    rows,
    *,
    filename="B148-counting.xlsx",
    warehouse_id=1,
):
    response = client.post(
        IMPORT_URL,
        data={
            "warehouse_id": str(warehouse_id),
            "file": (BytesIO(_xlsx(rows)), filename),
        },
        headers=headers,
        content_type="multipart/form-data",
    )
    assert response.status_code == 201, response.get_json()
    return response.get_json()


def _sql_all(sql, params=None):
    connection = get_raw_connection()
    cursor = connection.cursor()
    cursor.execute(sql, params)
    rows = cursor.fetchall()
    cursor.close()
    return rows


def _sql_one(sql, params=None):
    rows = _sql_all(sql, params)
    return rows[0] if rows else None


def _sql_exec(sql, params=None):
    connection = get_raw_connection()
    cursor = connection.cursor()
    cursor.execute(sql, params)
    cursor.close()


def _count(table, where=""):
    return _sql_one(f"SELECT COUNT(*) FROM {table} {where}")[0]  # noqa: S608


def _login(client, username, password):
    response = client.post(
        "/api/auth/login",
        json={"username": username, "password": password},
    )
    assert response.status_code == 200, response.get_json()
    return {"Authorization": f"Bearer {response.get_json()['token']}"}


def _create_role_user(
    client,
    admin_headers,
    *,
    role,
    page_keys,
    warehouse_ids,
):
    token = uuid.uuid4().hex[:8]
    username = f"prewarehouse-b148-{token}"
    password = f"B148-{token}-Zz1!"
    created = client.post(
        "/api/admin/users",
        json={
            "username": username,
            "password": password,
            "full_name": f"B148 {role} counting user",
            "role": role,
            "warehouse_ids": warehouse_ids,
        },
        headers=admin_headers,
    )
    assert created.status_code == 201, created.get_json()
    user_id = created.get_json()["user_id"]
    permissions = client.put(
        f"/api/admin/users/{user_id}/permissions",
        json={"page_keys": page_keys},
        headers=admin_headers,
    )
    assert permissions.status_code == 200, permissions.get_json()
    return _login(client, username, password)


def _notes(client, headers, *, warehouse_id=1):
    response = client.get(
        NOTES_URL,
        query_string={"warehouse_id": warehouse_id},
        headers=headers,
    )
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _open_session(client, headers, note="DN-B148", *, warehouse_id=1):
    response = client.post(
        SESSIONS_URL,
        json={"warehouse_id": warehouse_id, "delivery_note_no": note},
        headers=headers,
    )
    return response


def _open_ok(client, headers, note="DN-B148", *, warehouse_id=1):
    response = _open_session(client, headers, note, warehouse_id=warehouse_id)
    assert response.status_code == 201, response.get_json()
    return response.get_json()


def _session(client, headers, session_id):
    response = client.get(f"{SESSIONS_URL}/{session_id}", headers=headers)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _register(client, headers, session_id, payload):
    return client.post(
        f"{SESSIONS_URL}/{session_id}/registrations",
        json=payload,
        headers=headers,
    )


def _close(client, headers, session_id):
    return client.post(
        f"{SESSIONS_URL}/{session_id}/close",
        headers=headers,
    )


def _object(payload, object_type, object_id=None):
    matches = [
        item
        for item in payload["objects"]
        if item["object_type"] == object_type
        and (object_id is None or item["object_id"] == object_id)
    ]
    assert len(matches) == 1, payload["objects"]
    return matches[0]


def _payload_from_object(obj, actual_quantities, *, location="B148-实收位"):
    return {
        "object_type": obj["object_type"],
        "object_id": obj["object_id"],
        "actual_storage_location": location,
        "lines": [
            {
                "line_id": line["line_id"],
                "actual_quantity": actual_quantities[index],
            }
            for index, line in enumerate(obj["lines"])
        ],
    }


def _codes(response):
    return {diag["code"] for diag in response.get_json()["diagnostics"]}


def _checklist(client, headers, import_id):
    response = client.get(f"{CHECKLISTS_URL}/{import_id}", headers=headers)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _checklists(client, headers, *, warehouse_id=1, **query):
    query["warehouse_id"] = warehouse_id
    response = client.get(CHECKLISTS_URL, query_string=query, headers=headers)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _multi_note_rows():
    return [
        _row(托盘号="P-148-A", 物资名称="托盘A物资", 到货数量=5, 送货单号="DN-A"),
        _row(托盘号="P-148-A", 物资名称="托盘B物资", 到货数量=7, 送货单号="DN-B"),
        _row(
            托盘号="/",
            托盘描述="池规格-148",
            物资名称="池物资-148",
            图号="D-池-148",
            到货数量=3,
            送货单号="DN-A",
        ),
        _row(
            托盘号="/",
            托盘描述="池规格-148",
            物资名称="池物资-148",
            图号="D-池-148",
            到货数量=4,
            送货单号="DN-B",
        ),
        _row(
            托盘号="/",
            托盘描述="池规格-空单",
            物资名称="空单物资-148",
            图号="D-空单-148",
            到货数量=9,
            送货单号=None,
        ),
    ]


def _registration_rows():
    return [
        _row(
            托盘号="P-REG-148",
            物资名称="托盘物资1",
            图号="D-REG-1",
            到货数量=5,
            送货单号="DN-REG",
        ),
        _row(
            托盘号="P-REG-148",
            物资名称="托盘物资2",
            图号="D-REG-2",
            到货数量=2.5,
            送货单号="DN-REG",
        ),
        _row(
            托盘号="/",
            托盘描述="池规格-REG",
            物资名称="池物资-REG",
            图号="D-POOL-1",
            到货数量=3,
            送货单号="DN-REG",
        ),
        _row(
            托盘号="/",
            托盘描述="池规格-REG",
            物资名称="池物资-REG",
            图号="D-POOL-2",
            到货数量=1,
            送货单号="DN-REG",
        ),
    ]


def test_migration_119_is_repeatable_and_has_expected_schema():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    sql = MIGRATION_119.read_text(encoding="utf-8")
    try:
        cursor = connection.cursor()
        cursor.execute(sql)
        cursor.execute(sql)

        expected_columns = {
            "shipyard_prewarehouse_count_sessions": {
                "session_id",
                "warehouse_id",
                "delivery_note_no",
                "status",
                "opened_by",
                "opened_at",
                "closed_by",
                "closed_at",
            },
            "shipyard_prewarehouse_count_records": {
                "record_id",
                "session_id",
                "object_type",
                "pallet_group_id",
                "pool_id",
                "actual_storage_location",
                "recorded_by",
                "recorded_at",
            },
            "shipyard_prewarehouse_count_lines": {
                "line_id",
                "record_id",
                "line_kind",
                "pallet_item_id",
                "pool_line_id",
                "actual_quantity",
            },
        }
        for table, expected in expected_columns.items():
            cursor.execute(
                """
                SELECT column_name, data_type, numeric_precision, numeric_scale
                  FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = %s
                """,
                (table,),
            )
            columns = {row[0]: row for row in cursor.fetchall()}
            assert set(columns) == expected
            if table == "shipyard_prewarehouse_count_records":
                assert columns["record_id"][1] == "uuid"
        cursor.execute(
            """
            SELECT data_type, numeric_precision, numeric_scale
              FROM information_schema.columns
             WHERE table_name = 'shipyard_prewarehouse_count_lines'
               AND column_name = 'actual_quantity'
            """
        )
        assert cursor.fetchone() == ("numeric", 18, 4)

        cursor.execute(
            """
            SELECT conname
              FROM pg_constraint
             WHERE conrelid IN (
                   'shipyard_prewarehouse_count_sessions'::regclass,
                   'shipyard_prewarehouse_count_records'::regclass,
                   'shipyard_prewarehouse_count_lines'::regclass
             )
            """
        )
        constraints = {row[0] for row in cursor.fetchall()}
        assert "uq_shipyard_prewarehouse_count_session_note" in constraints
        assert "ck_shipyard_prewarehouse_count_session_closed" in constraints
        assert "ck_shipyard_prewarehouse_count_record_object" in constraints
        assert "ck_shipyard_prewarehouse_count_line_kind" in constraints
        assert "ck_shipyard_prewarehouse_count_line_quantity" in constraints

        cursor.execute(
            """
            SELECT indexname
              FROM pg_indexes
             WHERE schemaname = 'public'
               AND tablename IN (
                   'shipyard_prewarehouse_count_sessions',
                   'shipyard_prewarehouse_count_records',
                   'shipyard_prewarehouse_count_lines'
               )
            """
        )
        indexes = {row[0] for row in cursor.fetchall()}
        assert "uq_shipyard_prewarehouse_count_record_pallet" in indexes
        assert "uq_shipyard_prewarehouse_count_record_pool" in indexes
        assert "uq_shipyard_prewarehouse_count_line_item" in indexes
        assert "uq_shipyard_prewarehouse_count_line_pool" in indexes
        cursor.close()
    finally:
        connection.close()


def test_delivery_notes_union_expected_rows_by_note_and_ignore_blank_notes(
    client, auth_headers
):
    imported = _import_rows(
        client,
        auth_headers,
        _multi_note_rows(),
        filename="B148-multi-note.xlsx",
    )
    assert imported["pallet_group_count"] == 1
    assert imported["pool_count"] == 2

    payload = _notes(client, auth_headers)
    assert payload["warehouse_id"] == 1
    assert payload["total"] == 2
    assert [item["delivery_note_no"] for item in payload["delivery_notes"]] == [
        "DN-A",
        "DN-B",
    ]
    by_note = {item["delivery_note_no"]: item for item in payload["delivery_notes"]}
    for note in ("DN-A", "DN-B"):
        item = by_note[note]
        assert item["session_id"] is None
        assert item["status"] == "NOT_STARTED"
        assert item["ship_nos"] == ["H-B148"]
        assert item["pallet_total"] == 1
        assert item["pallet_registered"] == 0
        assert item["pallet_unregistered"] == 1
        assert item["pool_total"] == 1
        assert item["pool_registered"] == 0
        assert item["pool_unregistered"] == 1
        assert item["line_total"] == 2
        assert item["line_registered"] == 0
        assert item["line_unregistered"] == 2
        assert item["opened_by"] is None
        assert item["opened_at"] is None
        assert item["closed_by"] is None
        assert item["closed_at"] is None

    empty = _notes(client, auth_headers, warehouse_id=2)
    assert empty == {"warehouse_id": 2, "delivery_notes": [], "total": 0}


def test_open_session_contains_only_current_note_rows_and_reuses_open_session(
    client, auth_headers
):
    imported = _import_rows(
        client,
        auth_headers,
        _multi_note_rows(),
        filename="B148-open-note.xlsx",
    )
    opened = _open_ok(client, auth_headers, "  DN-A  ")
    assert opened["reason"] == "created"
    summary = opened["session"]
    assert summary["status"] == "OPEN"
    assert summary["delivery_note_no"] == "DN-A"
    assert summary["opened_by"] == "admin"
    assert summary["opened_at"] is not None
    assert summary["closed_by"] is None
    assert summary["closed_at"] is None
    assert summary["pallet_total"] == 1
    assert summary["pool_total"] == 1
    assert summary["line_total"] == 2
    assert summary["line_registered"] == 0
    assert summary["line_unregistered"] == 2

    pallet = _object(opened, "PALLET_GROUP")
    pool = _object(opened, "POOL")
    assert pallet["pallet_no"] == "P-148-A"
    assert pallet["pallet_description"] == "规格-B148"
    assert pallet["item_name"] is None
    assert pallet["specification"] is None
    assert pallet["lines"] == [
        {
            "line_kind": "PALLET_ITEM",
            "line_id": pallet["lines"][0]["line_id"],
            "drawing_no": "D-B148",
            "item_name": "托盘A物资",
            "unit": "件",
            "listed_quantity": "5.0000",
        }
    ]
    assert pool["ship_no"] == "H-B148"
    assert pool["pallet_no"] is None
    assert pool["pallet_description"] is None
    assert pool["item_name"] == "池物资-148"
    assert pool["specification"] == "池规格-148"
    assert [line["item_name"] for line in pool["lines"]] == ["池物资-148"]
    assert [Decimal(line["listed_quantity"]) for line in pool["lines"]] == [
        Decimal("3")
    ]
    assert "registration" not in pallet
    assert "registration" not in pool

    receiver = _create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    repeated = _open_session(client, receiver, "DN-A")
    assert repeated.status_code == 200, repeated.get_json()
    repeated_payload = repeated.get_json()
    assert repeated_payload["reason"] == "already_open"
    assert repeated_payload["session"]["session_id"] == summary["session_id"]
    assert repeated_payload["session"]["opened_by"] == "admin"
    assert repeated_payload["session"]["opened_at"] == summary["opened_at"]
    assert _count("shipyard_prewarehouse_count_sessions") == 1
    assert (
        _count(
            "audit_log",
            "WHERE action_type = 'SHIPYARD_PREWAREHOUSE_COUNT_SESSION_OPENED'",
        )
        == 1
    )

    listed = _notes(client, auth_headers)
    listed_a = {
        item["delivery_note_no"]: item for item in listed["delivery_notes"]
    }["DN-A"]
    assert listed_a["session_id"] == summary["session_id"]
    assert listed_a["status"] == "OPEN"
    assert listed_a["line_registered"] == 0
    assert listed_a["line_unregistered"] == 2
    assert imported["import_id"]


def test_pallet_and_pool_registration_zero_is_allowed_close_is_idempotent_and_old_tables_untouched(
    client, auth_headers
):
    _import_rows(
        client,
        auth_headers,
        _registration_rows(),
        filename="B148-registration.xlsx",
    )
    opened = _open_ok(client, auth_headers, "DN-REG")
    session_id = opened["session"]["session_id"]
    pallet = _object(opened, "PALLET_GROUP")
    pool = _object(opened, "POOL")
    assert pallet["item_count"] == 2
    assert pool["item_count"] == 2

    first = _register(
        client,
        auth_headers,
        session_id,
        _payload_from_object(
            pallet,
            ["5", "2.5000"],
            location="  B148-A-01  ",
        ),
    )
    assert first.status_code == 201, first.get_json()
    first_payload = first.get_json()
    assert first_payload["reason"] == "registered"
    assert first_payload["session"]["pallet_registered"] == 1
    assert first_payload["session"]["pallet_unregistered"] == 0
    assert first_payload["session"]["pool_registered"] == 0
    assert first_payload["session"]["line_registered"] == 2
    assert first_payload["session"]["line_unregistered"] == 2
    registered_pallet = _object(first_payload, "PALLET_GROUP", pallet["object_id"])
    assert registered_pallet["registered"] is True
    assert registered_pallet["registration"]["actual_storage_location"] == "B148-A-01"
    assert registered_pallet["registration"]["recorded_by"] == "admin"
    assert registered_pallet["registration"]["recorded_at"] is not None
    assert {
        line["line_id"]: Decimal(line["actual_quantity"])
        for line in registered_pallet["registration"]["lines"]
    } == {
        pallet["lines"][0]["line_id"]: Decimal("5"),
        pallet["lines"][1]["line_id"]: Decimal("2.5"),
    }

    second = _register(
        client,
        auth_headers,
        session_id,
        _payload_from_object(pool, ["0", "3"]),
    )
    assert second.status_code == 201, second.get_json()
    second_payload = second.get_json()
    assert second_payload["session"]["pool_registered"] == 1
    assert second_payload["session"]["pool_unregistered"] == 0
    assert second_payload["session"]["line_registered"] == 4
    assert second_payload["session"]["line_unregistered"] == 0
    registered_pool = _object(second_payload, "POOL", pool["object_id"])
    assert [Decimal(line["actual_quantity"]) for line in registered_pool["registration"]["lines"]] == [
        Decimal("0"),
        Decimal("3"),
    ]
    assert _count("shipyard_prewarehouse_count_records") == 2
    assert _count("shipyard_prewarehouse_count_lines") == 4
    assert _count("audit_log", "WHERE action_type = 'SHIPYARD_PREWAREHOUSE_COUNT_REGISTERED'") == 2

    duplicate = _register(
        client,
        auth_headers,
        session_id,
        _payload_from_object(pallet, ["5", "2.5"]),
    )
    assert duplicate.status_code == 409, duplicate.get_json()
    assert duplicate.get_json()["error"] == "prewarehouse_count_already_registered"
    assert duplicate.get_json()["record_id"] == registered_pallet["registration"]["record_id"]
    assert _count("shipyard_prewarehouse_count_records") == 2
    assert _count("shipyard_prewarehouse_count_lines") == 4

    closed = _close(client, auth_headers, session_id)
    assert closed.status_code == 200, closed.get_json()
    closed_payload = closed.get_json()
    assert closed_payload["reason"] == "closed"
    closed_session = closed_payload["session"]
    assert closed_session["status"] == "CLOSED"
    assert closed_session["closed_by"] == "admin"
    assert closed_session["closed_at"] is not None
    closed_at = closed_session["closed_at"]
    again = _close(client, auth_headers, session_id)
    assert again.status_code == 200, again.get_json()
    assert again.get_json()["reason"] == "already_closed"
    assert again.get_json()["session"]["closed_at"] == closed_at
    assert again.get_json()["session"]["closed_by"] == "admin"
    assert _count("audit_log", "WHERE action_type = 'SHIPYARD_PREWAREHOUSE_COUNT_SESSION_CLOSED'") == 1

    after_close = _register(
        client,
        auth_headers,
        session_id,
        _payload_from_object(pool, ["0", "3"]),
    )
    assert after_close.status_code == 409, after_close.get_json()
    assert after_close.get_json()["error"] == "prewarehouse_count_session_closed"
    assert _count("shipyard_prewarehouse_count_records") == 2
    assert _count("shipyard_prewarehouse_count_lines") == 4

    reopen = _open_session(client, auth_headers, "DN-REG")
    assert reopen.status_code == 409, reopen.get_json()
    assert reopen.get_json()["error"] == "prewarehouse_count_session_closed"
    assert _count("shipyard_prewarehouse_count_sessions") == 1
    assert _session(client, auth_headers, session_id)["session"]["status"] == "CLOSED"

    old_items = _sql_all(
        "SELECT actual_quantity, outbound_quantity, inventory_quantity FROM shipyard_prewarehouse_items"
    )
    assert all(row[0] is None and row[1] == 0 and row[2] is None for row in old_items)
    assert _count("shipyard_prewarehouse_receipts") == 0
    assert _count("shipyard_prewarehouse_exceptions") == 0


def test_registration_validates_full_line_coverage_location_quantity_and_object(
    client, auth_headers
):
    _import_rows(
        client,
        auth_headers,
        [
            _row(
                托盘号="P-VALID-148",
                物资名称="验证托盘1",
                图号="D-VALID-1",
                到货数量=5,
                送货单号="DN-VALID",
            ),
            _row(
                托盘号="P-VALID-148",
                物资名称="验证托盘2",
                图号="D-VALID-2",
                到货数量=2,
                送货单号="DN-VALID",
            ),
            _row(
                托盘号="P-VALID-148",
                物资名称="别单托盘物资",
                图号="D-VALID-OTHER",
                到货数量=3,
                送货单号="DN-OTHER",
            ),
        ],
        filename="B148-validation.xlsx",
    )
    opened = _open_ok(client, auth_headers, "DN-VALID")
    session_id = opened["session"]["session_id"]
    pallet = _object(opened, "PALLET_GROUP")
    assert pallet["item_count"] == 2
    other_item_id = str(
        _sql_one(
            "SELECT item_id FROM shipyard_prewarehouse_items WHERE item_name = '别单托盘物资'"
        )[0]
    )
    base_lines = [
        {
            "line_id": line["line_id"],
            "actual_quantity": "2",
        }
        for line in pallet["lines"]
    ]
    base = {
        "object_type": "PALLET_GROUP",
        "object_id": pallet["object_id"],
        "actual_storage_location": "验证架-1",
        "lines": base_lines,
    }

    cases = [
        ("missing", {**base, "lines": base_lines[:1]}, {"MISSING_LINE"}),
        (
            "duplicate",
            {**base, "lines": [base_lines[0], base_lines[0]]},
            {"DUPLICATE_LINE_ID"},
        ),
        (
            "unexpected",
            {
                **base,
                "lines": base_lines
                + [{"line_id": str(uuid.uuid4()), "actual_quantity": "1"}],
            },
            {"UNEXPECTED_LINE"},
        ),
        (
            "other-note",
            {
                **base,
                "lines": [
                    base_lines[0],
                    {"line_id": other_item_id, "actual_quantity": "1"},
                ],
            },
            {"MISSING_LINE", "UNEXPECTED_LINE"},
        ),
        (
            "object-unknown",
            {**base, "object_id": str(uuid.uuid4())},
            {"OBJECT_NOT_IN_SESSION"},
        ),
        (
            "object-id-invalid",
            {**base, "object_id": "not-a-uuid"},
            {"INVALID_OBJECT_ID"},
        ),
        (
            "object-type",
            {**base, "object_type": "SOMETHING"},
            {"INVALID_OBJECT_TYPE"},
        ),
        (
            "line-id-invalid",
            {
                **base,
                "lines": [{"line_id": "not-a-uuid", "actual_quantity": "1"}],
            },
            {"INVALID_LINE_ID"},
        ),
        ("lines-shape", {**base, "lines": "bad"}, {"INVALID_LINES"}),
    ]
    for quantity in (
        "-0.1",
        "1.23456",
        "NaN",
        "Infinity",
        "1e20",
        "abc",
        True,
        None,
    ):
        cases.append(
            (
                f"quantity-{quantity!r}",
                {
                    **base,
                    "lines": [
                        {**base_lines[0], "actual_quantity": quantity},
                        base_lines[1],
                    ],
                },
                {"INVALID_ACTUAL_QUANTITY"},
            )
        )
    for location in ("", "   ", "A" * 256, "A\x00B"):
        cases.append(
            (
                f"location-{location[:3]!r}",
                {**base, "actual_storage_location": location},
                {"INVALID_ACTUAL_STORAGE_LOCATION"},
            )
        )

    for name, payload, expected_codes in cases:
        response = _register(client, auth_headers, session_id, payload)
        assert response.status_code == 422, (name, response.get_json())
        assert expected_codes.issubset(_codes(response)), (name, response.get_json())
        assert _count("shipyard_prewarehouse_count_records") == 0, name
        assert _count("shipyard_prewarehouse_count_lines") == 0, name

    for payload in (None, [], "bad"):
        response = client.post(
            f"{SESSIONS_URL}/{session_id}/registrations",
            json=payload,
            headers=auth_headers,
        )
        assert response.status_code == 422, response.get_json()
        assert "INVALID_REGISTRATION_BODY" in _codes(response)
    assert _count("audit_log", "WHERE action_type = 'SHIPYARD_PREWAREHOUSE_COUNT_REGISTERED'") == 0


def test_checklist_stays_pending_until_close_then_compares_each_line_independently(
    client, auth_headers
):
    imported = _import_rows(
        client,
        auth_headers,
        [
            _row(
                托盘号="P-READY-A",
                物资名称="A托物",
                图号="D-RA",
                到货数量=5,
                送货单号="DN-READY-A",
            ),
            _row(
                托盘号="/",
                托盘描述="READY-A池",
                物资名称="A池物",
                图号="D-PA",
                到货数量=3,
                送货单号="DN-READY-A",
            ),
            _row(
                托盘号="P-READY-B",
                物资名称="B托物",
                图号="D-RB",
                到货数量=4,
                送货单号="DN-READY-B",
            ),
            _row(
                托盘号="/",
                托盘描述="READY-B池",
                物资名称="B池物",
                图号="D-PB1",
                到货数量=2,
                送货单号="DN-READY-B",
            ),
            _row(
                托盘号="/",
                托盘描述="READY-B池",
                物资名称="B池物",
                图号="D-PB2",
                到货数量=2,
                送货单号="DN-READY-B",
            ),
        ],
        filename="B148-readiness.xlsx",
    )
    import_id = imported["import_id"]

    initial = _checklist(client, auth_headers, import_id)
    assert initial["checklist"]["line_total"] == 5
    assert initial["checklist"]["pending_line_count"] == 5
    assert initial["checklist"]["normal_line_count"] == 0
    assert initial["checklist"]["shortage_line_count"] == 0
    assert initial["checklist"]["over_line_count"] == 0
    assert Decimal(initial["checklist"]["listed_quantity_total"]) == Decimal("16")
    assert Decimal(initial["checklist"]["actual_quantity_total"]) == Decimal("0")
    assert all(
        line["session_status"] == "NOT_STARTED"
        and line["outcome"] == "PENDING"
        and line["registered"] is False
        and line["actual_quantity"] is None
        for line in initial["lines"]
    )

    opened_a = _open_ok(client, auth_headers, "DN-READY-A")
    pallet_a = _object(opened_a, "PALLET_GROUP")
    pool_a = _object(opened_a, "POOL")
    assert pallet_a["item_count"] == 1
    assert pool_a["item_count"] == 1
    registered_a = _register(
        client,
        auth_headers,
        opened_a["session"]["session_id"],
        _payload_from_object(pallet_a, ["5"]),
    )
    assert registered_a.status_code == 201, registered_a.get_json()
    assert registered_a.get_json()["session"]["line_registered"] == 1
    assert registered_a.get_json()["session"]["line_unregistered"] == 1

    open_a = _checklist(client, auth_headers, import_id)
    open_a_lines = {line["item_name"]: line for line in open_a["lines"]}
    assert open_a_lines["A托物"]["session_status"] == "OPEN"
    assert open_a_lines["A托物"]["registered"] is True
    assert open_a_lines["A托物"]["actual_quantity"] is None
    assert open_a_lines["A托物"]["outcome"] == "PENDING"
    assert open_a_lines["A池物"]["registered"] is False
    assert open_a_lines["A池物"]["actual_quantity"] is None
    assert open_a_lines["A池物"]["outcome"] == "PENDING"
    assert open_a["checklist"]["pending_line_count"] == 5
    assert Decimal(open_a["checklist"]["actual_quantity_total"]) == Decimal("0")

    closed_a = _close(
        client, auth_headers, opened_a["session"]["session_id"]
    )
    assert closed_a.status_code == 200, closed_a.get_json()
    after_a = _checklist(client, auth_headers, import_id)
    after_a_lines = {line["item_name"]: line for line in after_a["lines"]}
    assert after_a_lines["A托物"]["outcome"] == "NORMAL"
    assert Decimal(after_a_lines["A托物"]["actual_quantity"]) == Decimal("5")
    assert after_a_lines["A托物"]["session_status"] == "CLOSED"
    assert after_a_lines["A托物"]["registered"] is True
    assert after_a_lines["A池物"]["outcome"] == "SHORTAGE"
    assert Decimal(after_a_lines["A池物"]["actual_quantity"]) == Decimal("0")
    assert after_a_lines["A池物"]["registered"] is False
    assert after_a_lines["A池物"]["session_status"] == "CLOSED"
    assert after_a_lines["B托物"]["session_status"] == "NOT_STARTED"
    assert after_a_lines["B托物"]["outcome"] == "PENDING"
    assert after_a_lines["B托物"]["actual_quantity"] is None
    assert after_a["checklist"]["pending_line_count"] == 3
    assert after_a["checklist"]["normal_line_count"] == 1
    assert after_a["checklist"]["shortage_line_count"] == 1
    assert after_a["checklist"]["over_line_count"] == 0
    assert Decimal(after_a["checklist"]["actual_quantity_total"]) == Decimal("5")

    opened_b = _open_ok(client, auth_headers, "DN-READY-B")
    pool_b = _object(opened_b, "POOL")
    pallet_b = _object(opened_b, "PALLET_GROUP")
    actual_by_drawing = {"D-PB1": "1", "D-PB2": "3"}
    payload_b = {
        "object_type": "POOL",
        "object_id": pool_b["object_id"],
        "actual_storage_location": "B148-B-01",
        "lines": [
            {
                "line_id": line["line_id"],
                "actual_quantity": actual_by_drawing[line["drawing_no"]],
            }
            for line in pool_b["lines"]
        ],
    }
    registered_b = _register(
        client,
        auth_headers,
        opened_b["session"]["session_id"],
        payload_b,
    )
    assert registered_b.status_code == 201, registered_b.get_json()
    assert registered_b.get_json()["session"]["line_registered"] == 2
    assert registered_b.get_json()["session"]["line_unregistered"] == 1

    open_b = _checklist(client, auth_headers, import_id)
    open_b_lines = [
        line
        for line in open_b["lines"]
        if line["delivery_note_no"] == "DN-READY-B"
    ]
    assert {line["item_name"] for line in open_b_lines} == {"B池物", "B托物"}
    assert all(line["outcome"] == "PENDING" for line in open_b_lines)
    assert all(line["session_status"] == "OPEN" for line in open_b_lines)
    assert all(line["actual_quantity"] is None for line in open_b_lines)
    assert [
        line["registered"] for line in open_b_lines if line["item_name"] == "B池物"
    ] == [True, True]
    assert [
        line["registered"] for line in open_b_lines if line["item_name"] == "B托物"
    ] == [False]
    assert open_b["checklist"]["pending_line_count"] == 3
    assert open_b["checklist"]["normal_line_count"] == 1
    assert open_b["checklist"]["shortage_line_count"] == 1
    assert open_b["checklist"]["over_line_count"] == 0
    assert Decimal(open_b["checklist"]["actual_quantity_total"]) == Decimal("5")

    closed_b = _close(
        client, auth_headers, opened_b["session"]["session_id"]
    )
    assert closed_b.status_code == 200, closed_b.get_json()
    final = _checklist(client, auth_headers, import_id)
    by_key = {
        (line["item_name"], line["drawing_no"]): line for line in final["lines"]
    }
    assert by_key[("B托物", "D-RB")]["outcome"] == "SHORTAGE"
    assert by_key[("B托物", "D-RB")]["registered"] is False
    assert Decimal(by_key[("B托物", "D-RB")]["actual_quantity"]) == Decimal("0")
    assert by_key[("B池物", "D-PB1")]["outcome"] == "SHORTAGE"
    assert Decimal(by_key[("B池物", "D-PB1")]["actual_quantity"]) == Decimal("1")
    assert by_key[("B池物", "D-PB2")]["outcome"] == "OVER"
    assert Decimal(by_key[("B池物", "D-PB2")]["actual_quantity"]) == Decimal("3")
    assert all(line["session_status"] == "CLOSED" for line in final["lines"])
    assert final["checklist"]["line_total"] == 5
    assert final["checklist"]["pending_line_count"] == 0
    assert final["checklist"]["normal_line_count"] == 1
    assert final["checklist"]["shortage_line_count"] == 3
    assert final["checklist"]["over_line_count"] == 1
    assert Decimal(final["checklist"]["listed_quantity_total"]) == Decimal("16")
    assert Decimal(final["checklist"]["actual_quantity_total"]) == Decimal("9")

    listed = _checklists(client, auth_headers)
    assert listed["total"] == 1
    assert listed["checklists"][0] == final["checklist"]
    assert _count("shipyard_prewarehouse_receipts") == 0
    assert _count("shipyard_prewarehouse_exceptions") == 0


def test_checklist_list_is_warehouse_scoped_ordered_and_paginated_with_total(
    client, auth_headers
):
    import_ids = []
    for index in range(1, 4):
        imported = _import_rows(
            client,
            auth_headers,
            [
                _row(
                    托盘号=f"P-PAGE-{index}",
                    物资名称=f"分页物资{index}",
                    图号=f"D-PAGE-{index}",
                    到货数量=index,
                    送货单号=f"DN-PAGE-{index}",
                )
            ],
            filename=f"B148-pagination-{index}.xlsx",
        )
        import_ids.append(imported["import_id"])
        _sql_exec(
            f"""
            UPDATE shipyard_prewarehouse_imports
               SET imported_at = TIMESTAMPTZ '2026-12-25 08:00:0{index}+00'
             WHERE import_id = %s
            """,
            (imported["import_id"],),
        )

    first_page = _checklists(client, auth_headers, limit=2, offset=0)
    second_page = _checklists(client, auth_headers, limit=2, offset=2)
    assert first_page["total"] == second_page["total"] == 3
    assert first_page["limit"] == 2 and first_page["offset"] == 0
    assert second_page["limit"] == 2 and second_page["offset"] == 2
    assert first_page["checklists"][0]["import_id"] == import_ids[2]
    assert first_page["checklists"][1]["import_id"] == import_ids[1]
    assert [item["import_id"] for item in second_page["checklists"]] == [
        import_ids[0]
    ]
    all_seen = [
        item["import_id"]
        for item in first_page["checklists"] + second_page["checklists"]
    ]
    assert sorted(all_seen) == sorted(import_ids)
    assert len(set(all_seen)) == 3
    assert all(
        item["line_total"] == 1
        and item["pending_line_count"] == 1
        and item["actual_quantity_total"] == "0"
        for item in first_page["checklists"] + second_page["checklists"]
    )

    empty_page = _checklists(client, auth_headers, limit=1, offset=99)
    assert empty_page["checklists"] == []
    assert empty_page["total"] == 3
    assert _checklists(client, auth_headers, warehouse_id=2)["total"] == 0

    for query in (
        {},
        {"warehouse_id": 1, "limit": "0"},
        {"warehouse_id": 1, "limit": "201"},
        {"warehouse_id": 1, "offset": "-1"},
        {"warehouse_id": "abc"},
        {"warehouse_id": 1, "limit": "abc"},
    ):
        response = client.get(CHECKLISTS_URL, query_string=query, headers=auth_headers)
        assert response.status_code == 400, (query, response.get_json())


def test_counting_permissions_warehouse_scope_and_typed_not_found(
    client, auth_headers, app
):
    imported = _import_rows(
        client,
        auth_headers,
        [_row(托盘号="P-PERM", 物资名称="权限物资", 图号="D-PERM", 送货单号="DN-PERM")],
        filename="B148-permissions.xlsx",
    )
    import_id = imported["import_id"]

    manager = _create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    receiver = _create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    opened = _open_ok(client, manager, "DN-PERM")
    session_id = opened["session"]["session_id"]
    assert opened["session"]["opened_by"] != "admin"
    closed = _close(client, receiver, session_id)
    assert closed.status_code == 200, closed.get_json()
    assert closed.get_json()["session"]["closed_by"] != "admin"

    viewer = _create_role_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    assert _notes(client, viewer)["total"] == 1
    assert _session(client, viewer, session_id)["session"]["status"] == "CLOSED"
    assert _checklist(client, viewer, import_id)["checklist"]["import_id"] == import_id
    viewer_write = _open_session(client, viewer, "DN-PERM")
    assert viewer_write.status_code == 403
    assert viewer_write.get_json()["error"] == "role_forbidden"

    wrong_role = _create_role_user(
        client,
        auth_headers,
        role="USER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    wrong_role_write = _open_session(client, wrong_role, "DN-PERM")
    assert wrong_role_write.status_code == 403
    assert wrong_role_write.get_json()["error"] == "role_forbidden"
    no_page = _create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=[],
        warehouse_ids=[1],
    )
    no_page_read = client.get(
        NOTES_URL, query_string={"warehouse_id": 1}, headers=no_page
    )
    assert no_page_read.status_code == 403
    assert no_page_read.get_json()["error"] == "Permission denied"

    scoped_other = _create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=["inbound"],
        warehouse_ids=[2],
    )
    denied_body = {"error": "Access denied for this warehouse"}
    list_denied = client.get(
        NOTES_URL, query_string={"warehouse_id": 1}, headers=scoped_other
    )
    assert list_denied.status_code == 403
    assert list_denied.get_json() == denied_body
    assert _notes(client, scoped_other, warehouse_id=2)["total"] == 0
    foreign_session = client.get(
        f"{SESSIONS_URL}/{session_id}", headers=scoped_other
    )
    unknown_session = client.get(
        f"{SESSIONS_URL}/{uuid.uuid4()}", headers=scoped_other
    )
    assert foreign_session.status_code == unknown_session.status_code == 403
    assert foreign_session.get_json() == unknown_session.get_json() == denied_body
    foreign_register = _register(
        client,
        scoped_other,
        session_id,
        {"object_type": "PALLET_GROUP", "object_id": str(uuid.uuid4())},
    )
    unknown_register = _register(
        client,
        scoped_other,
        str(uuid.uuid4()),
        {"object_type": "PALLET_GROUP", "object_id": str(uuid.uuid4())},
    )
    assert foreign_register.status_code == unknown_register.status_code == 403
    assert foreign_register.get_json() == unknown_register.get_json() == denied_body
    foreign_close = _close(client, scoped_other, session_id)
    unknown_close = _close(client, scoped_other, str(uuid.uuid4()))
    assert foreign_close.status_code == unknown_close.status_code == 403
    assert foreign_close.get_json() == unknown_close.get_json() == denied_body
    foreign_checklist = client.get(
        f"{CHECKLISTS_URL}/{import_id}", headers=scoped_other
    )
    unknown_checklist = client.get(
        f"{CHECKLISTS_URL}/{uuid.uuid4()}", headers=scoped_other
    )
    assert foreign_checklist.status_code == unknown_checklist.status_code == 403
    assert foreign_checklist.get_json() == unknown_checklist.get_json() == denied_body
    foreign_open = _open_session(client, scoped_other, "DN-PERM")
    assert foreign_open.status_code == 403
    assert foreign_open.get_json() == denied_body

    admin_unknown_session = client.get(
        f"{SESSIONS_URL}/{uuid.uuid4()}", headers=auth_headers
    )
    assert admin_unknown_session.status_code == 404
    assert admin_unknown_session.get_json()["error"] == "prewarehouse_count_session_not_found"
    for response in (
        _register(
            client,
            auth_headers,
            str(uuid.uuid4()),
            {"object_type": "PALLET_GROUP", "object_id": str(uuid.uuid4())},
        ),
        _close(client, auth_headers, str(uuid.uuid4())),
    ):
        assert response.status_code == 404, response.get_json()
        assert response.get_json()["error"] == "prewarehouse_count_session_not_found"
    admin_unknown_checklist = client.get(
        f"{CHECKLISTS_URL}/{uuid.uuid4()}", headers=auth_headers
    )
    assert admin_unknown_checklist.status_code == 404
    assert admin_unknown_checklist.get_json()["error"] == "prewarehouse_checklist_not_found"

    anonymous = app.test_client().get(
        NOTES_URL, query_string={"warehouse_id": 1}
    )
    assert anonymous.status_code == 401
    invalid_notes = client.get(NOTES_URL, headers=auth_headers)
    assert invalid_notes.status_code == 400


def test_registration_audit_failure_rolls_back_record_and_lines(
    client, auth_headers, monkeypatch
):
    _import_rows(
        client,
        auth_headers,
        [
            _row(
                托盘号="P-AUDIT",
                物资名称="审计回滚物资",
                图号="D-AUDIT",
                送货单号="DN-AUDIT",
            )
        ],
        filename="B148-audit-rollback.xlsx",
    )
    opened = _open_ok(client, auth_headers, "DN-AUDIT")
    session_id = opened["session"]["session_id"]
    pallet = _object(opened, "PALLET_GROUP")

    import services.shipyard.prewarehouse_count_service as count_service

    def fail_audit(*args, **kwargs):
        raise RuntimeError("B148 synthetic audit failure")

    monkeypatch.setattr(count_service, "write_audit_log", fail_audit)
    with pytest.raises(RuntimeError, match="B148 synthetic audit failure"):
        _register(
            client,
            auth_headers,
            session_id,
            _payload_from_object(pallet, ["5"]),
        )
    assert _count("shipyard_prewarehouse_count_records") == 0
    assert _count("shipyard_prewarehouse_count_lines") == 0
    assert _count("audit_log", "WHERE action_type = 'SHIPYARD_PREWAREHOUSE_COUNT_REGISTERED'") == 0
    still_open = _session(client, auth_headers, session_id)["session"]
    assert still_open["status"] == "OPEN"
    assert still_open["line_registered"] == 0
    assert still_open["line_unregistered"] == 1


def test_concurrent_open_and_duplicate_registration_allow_only_one_result():
    """Use committed temporary rows so two real service transactions can race."""

    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    cursor = connection.cursor()
    token = uuid.uuid4().hex
    note = f"DN-CONC-{token[:12]}"
    import_id = None
    group_id = None
    item_id = None
    session_id = None
    try:
        source = b"B148-concurrency-placeholder"
        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_imports
                (warehouse_id, source_file_name, source_file_sha256,
                 source_file_size, source_file_bytes, source_sheet_name,
                 header_row_no, accepted_row_count, pallet_group_count,
                 item_count, imported_by)
            VALUES
                (1, %s, %s, %s, %s, '交货明细', 1, 1, 1, 1, 'admin')
            RETURNING import_id
            """,
            (
                f"B148-concurrent-{token[:8]}.xlsx",
                hashlib.sha256(token.encode("utf-8")).hexdigest(),
                len(source),
                psycopg2.Binary(source),
            ),
        )
        import_id = cursor.fetchone()[0]
        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_pallet_groups
                (import_id, warehouse_id, ship_no, pallet_no)
            VALUES (%s, 1, %s, %s)
            RETURNING group_id
            """,
            (import_id, f"H-CONC-{token[:8]}", f"P-CONC-{token[:8]}"),
        )
        group_id = cursor.fetchone()[0]
        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_items
                (group_id, import_id, source_row_no, item_name,
                 listed_quantity, delivery_note_no, raw_data)
            VALUES (%s, %s, 2, '并发清点物资', 10, %s, '{}'::jsonb)
            RETURNING item_id
            """,
            (group_id, import_id, note),
        )
        item_id = str(cursor.fetchone()[0])
    finally:
        cursor.close()
        connection.close()

    open_barrier = threading.Barrier(2)
    open_results = []
    open_errors = []

    def open_worker():
        session = sessionmaker(bind=database.engine, expire_on_commit=False)()
        try:
            open_barrier.wait(timeout=10)
            try:
                open_results.append(
                    open_prewarehouse_count_session(
                        session,
                        warehouse_id=1,
                        delivery_note_no=note,
                        opened_by="admin",
                    )
                )
            except Exception as exc:  # pragma: no cover - assertion reports details
                open_errors.append(exc)
        finally:
            session.close()

    threads = [threading.Thread(target=open_worker) for _ in range(2)]
    try:
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=20)
        assert all(not thread.is_alive() for thread in threads)
        assert open_errors == []
        assert len(open_results) == 2
        assert sorted(result[1] for result in open_results) == [False, True]
        assert {result[2] for result in open_results} == {"created", "already_open"}
        assert {
            result[0]["session"]["session_id"] for result in open_results
        } == {open_results[0][0]["session"]["session_id"]}
        session_id = open_results[0][0]["session"]["session_id"]
        assert _count("shipyard_prewarehouse_count_sessions") == 1

        payload = {
            "object_type": "PALLET_GROUP",
            "object_id": str(group_id),
            "actual_storage_location": "B148-并发-01",
            "lines": [{"line_id": item_id, "actual_quantity": "7.5"}],
        }
        registration_barrier = threading.Barrier(2)
        registration_results = []
        already_errors = []
        registration_errors = []

        def registration_worker():
            session = sessionmaker(bind=database.engine, expire_on_commit=False)()
            try:
                registration_barrier.wait(timeout=10)
                try:
                    registration_results.append(
                        record_prewarehouse_count_registration(
                            session,
                            session_id=session_id,
                            payload=payload,
                            recorded_by="admin",
                        )
                    )
                except PreWarehouseCountAlreadyRegisteredError as exc:
                    already_errors.append(exc)
                except Exception as exc:  # pragma: no cover - assertion reports
                    registration_errors.append(exc)
            finally:
                session.close()

        registration_threads = [
            threading.Thread(target=registration_worker) for _ in range(2)
        ]
        for thread in registration_threads:
            thread.start()
        for thread in registration_threads:
            thread.join(timeout=20)
        assert all(not thread.is_alive() for thread in registration_threads)
        assert registration_errors == []
        assert len(registration_results) == 1
        assert len(already_errors) == 1
        record_id = _object(
            registration_results[0], "PALLET_GROUP", str(group_id)
        )["registration"]["record_id"]
        assert already_errors[0].details["record_id"] == record_id
        assert _count("shipyard_prewarehouse_count_records") == 1
        assert _count("shipyard_prewarehouse_count_lines") == 1
    finally:
        cleanup = psycopg2.connect(os.environ["DATABASE_URL"])
        cleanup.autocommit = True
        cleanup_cursor = cleanup.cursor()
        try:
            if session_id is not None:
                cleanup_cursor.execute(
                    """
                    DELETE FROM shipyard_prewarehouse_count_lines
                     WHERE record_id IN (
                           SELECT record_id
                             FROM shipyard_prewarehouse_count_records
                            WHERE session_id = %s
                     )
                    """,
                    (session_id,),
                )
                cleanup_cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_count_records WHERE session_id = %s",
                    (session_id,),
                )
                cleanup_cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_count_sessions WHERE session_id = %s",
                    (session_id,),
                )
            if group_id is not None:
                cleanup_cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_items WHERE group_id = %s",
                    (group_id,),
                )
                cleanup_cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_pallet_groups WHERE group_id = %s",
                    (group_id,),
                )
            if import_id is not None:
                cleanup_cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_imports WHERE import_id = %s",
                    (import_id,),
                )
        finally:
            cleanup_cursor.close()
            cleanup.close()

"""B152: drawing-group prewarehouse counting, snapshots and permissions."""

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


BASE_URL = "/api/shipyard/prewarehouse/drawing-counting"
NOTES_URL = f"{BASE_URL}/delivery-notes"
SESSIONS_URL = f"{BASE_URL}/sessions"
IMPORT_URL = "/api/shipyard/prewarehouse/imports"
ROOT = Path(__file__).resolve().parents[3]
MIGRATION_PATHS = [
    ROOT / "db" / "migrations" / "114_shipyard_prewarehouse_core.sql",
    ROOT / "db" / "migrations" / "115_shipyard_prewarehouse_receipts.sql",
    ROOT / "db" / "migrations" / "116_shipyard_prewarehouse_actual_location.sql",
    ROOT / "db" / "migrations" / "117_shipyard_prewarehouse_exceptions.sql",
    ROOT / "db" / "migrations" / "118_shipyard_prewarehouse_pools.sql",
    ROOT / "db" / "migrations" / "119_shipyard_prewarehouse_count.sql",
    ROOT / "db" / "migrations" / "120_shipyard_prewarehouse_drawing_count.sql",
    ROOT / "db" / "migrations" / "121_shipyard_prewarehouse_drawing_label_photos.sql",
    ROOT / "db" / "migrations" / "122_shipyard_prewarehouse_item_description.sql",
]
MIGRATION_120 = ROOT / "db" / "migrations" / "120_shipyard_prewarehouse_drawing_count.sql"
MIGRATION_121 = ROOT / "db" / "migrations" / "121_shipyard_prewarehouse_drawing_label_photos.sql"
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
        "工程号（船号）": "H-B152",
        "托盘号": "P-B152",
        "托盘描述": "描述-B152",
        "图号": "DR-B152",
        "物资名称": "物资-B152",
        "单位": "件",
        "重量(kg)": 1.25,
        "到货数量": 5,
        "送货单号": "DN-B152",
        "PO号": "PO-B152",
        "PO行号": "10",
        "改单号": "CO-B152",
        "供应商": "供应商-B152",
        "收货日期": date(2026, 12, 25),
        "存放位置": "来源位-B152",
        "备注": "备注-B152",
    }
    ship_no = overrides.pop("ship_no", None)
    if ship_no is not None:
        row["工程号（船号）"] = ship_no
    row.update(overrides)
    return row


def _group_rows(note="DN-DRAW"):
    """The D-11 group spans two pallets, a pool and several names/descriptions."""

    return [
        _row(送货单号=note, ship_no="H-A", 托盘号="P-A1", 托盘描述="D1", 图号=" D-11 ", 物资名称="物资甲", 到货数量=5),
        _row(送货单号=note, ship_no="H-A", 托盘号="P-A1", 托盘描述="D1", 图号="D-11", 物资名称="物资乙", 到货数量="2.5"),
        _row(送货单号=note, ship_no="H-A", 托盘号="P-A2", 托盘描述="D2", 图号="D-11", 物资名称="物资甲", 到货数量="1.25"),
        _row(送货单号=note, ship_no="H-A", 托盘号="/", 托盘描述="D3", 图号="D-11", 物资名称="物资丙", 到货数量=3),
        _row(送货单号=note, ship_no="H-B", 托盘号="P-B1", 托盘描述="D4", 图号="D-11", 物资名称="跨船物资", 到货数量=4),
        _row(送货单号=note, ship_no="H-A", 托盘号="/", 托盘描述="D5", 图号=None, 物资名称="人工物", 到货数量=6),
        _row(送货单号=note, ship_no="H-A", 托盘号="P-M1", 托盘描述="D6", 图号=None, 物资名称="人工物", 到货数量=4),
        _row(送货单号=note, ship_no="H-A", 托盘号="/", 托盘描述="D7", 图号="/", 物资名称="人工斜杠", 到货数量=1),
        _row(送货单号=note, ship_no="H-A", 托盘号="P-M2", 托盘描述="D8", 图号="／", 物资名称="人工全角斜杠", 到货数量=1),
    ]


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


def _import_rows(client, headers, rows, *, filename="B152-drawing-counting.xlsx", warehouse_id=1):
    response = client.post(
        IMPORT_URL,
        data={"warehouse_id": str(warehouse_id), "file": (BytesIO(_xlsx(rows)), filename)},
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
    response = client.post("/api/auth/login", json={"username": username, "password": password})
    assert response.status_code == 200, response.get_json()
    return {"Authorization": f"Bearer {response.get_json()['token']}"}


def _create_role_user(client, admin_headers, *, role, page_keys, warehouse_ids):
    token = uuid.uuid4().hex[:8]
    username = f"prewarehouse-b152-{token}"
    password = f"B152-{token}-Zz1!"
    created = client.post(
        "/api/admin/users",
        json={
            "username": username,
            "password": password,
            "full_name": f"B152 {role} drawing counting user",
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


def _notes_response(client, headers, *, warehouse_id=1, **query):
    query["warehouse_id"] = warehouse_id
    return client.get(NOTES_URL, query_string=query, headers=headers)


def _notes(client, headers, *, warehouse_id=1, **query):
    response = _notes_response(client, headers, warehouse_id=warehouse_id, **query)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _open(client, headers, note="DN-DRAW", *, warehouse_id=1):
    return client.post(
        SESSIONS_URL,
        json={"warehouse_id": warehouse_id, "delivery_note_no": note},
        headers=headers,
    )


def _open_ok(client, headers, note="DN-DRAW"):
    response = _open(client, headers, note)
    assert response.status_code == 201, response.get_json()
    return response.get_json()


def _detail(client, headers, session_id):
    response = client.get(f"{SESSIONS_URL}/{session_id}", headers=headers)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _register(client, headers, session_id, payload):
    return client.post(
        f"{SESSIONS_URL}/{session_id}/registrations", json=payload, headers=headers
    )


def _close(client, headers, session_id):
    return client.post(f"{SESSIONS_URL}/{session_id}/close", headers=headers)


def _group(payload, kind, ship_no, *, drawing_no=None, item_name=None):
    matches = [
        group
        for group in payload["groups"]
        if group["group_kind"] == kind
        and group["ship_no"] == ship_no
        and group["drawing_no"] == drawing_no
        and group["item_name"] == item_name
    ]
    assert len(matches) == 1, payload["groups"]
    return matches[0]


def _drawing_payload(ship="H-A", drawing="D-11", quantity="12.5", location="B152-A-01"):
    return {
        "group_kind": "DRAWING",
        "ship_no": ship,
        "drawing_no": drawing,
        "actual_quantity": quantity,
        "actual_storage_location": location,
    }


def _manual_payload(ship="H-A", item="人工物", quantity="10", location="B152-M-01"):
    return {
        "group_kind": "MANUAL",
        "ship_no": ship,
        "item_name": item,
        "actual_quantity": quantity,
        "actual_storage_location": location,
    }


def _legacy_snapshot():
    tables = (
        "shipyard_prewarehouse_count_sessions",
        "shipyard_prewarehouse_count_records",
        "shipyard_prewarehouse_count_lines",
        "shipyard_prewarehouse_items",
        "shipyard_prewarehouse_receipts",
        "shipyard_prewarehouse_exceptions",
        "shipyard_prewarehouse_pallet_groups",
        "inventory",
    )
    return {
        table: _sql_one(
            f"SELECT COUNT(*), md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) "  # noqa: S608
            f"FROM {table} t"
        )
        for table in tables
    }


def test_migration_120_is_repeatable_and_has_expected_schema():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    sql = MIGRATION_120.read_text(encoding="utf-8")
    try:
        cursor = connection.cursor()
        cursor.execute(sql)
        cursor.execute(sql)
        cursor.execute(
            """
            SELECT table_name, column_name, data_type, numeric_precision, numeric_scale
              FROM information_schema.columns
             WHERE table_schema = 'public'
               AND table_name LIKE 'shipyard_prewarehouse_drawing_count_%'
            """
        )
        by_table = {}
        for table, column, dtype, precision, scale in cursor.fetchall():
            by_table.setdefault(table, {})[column] = (dtype, precision, scale)
        assert set(by_table) == {
            "shipyard_prewarehouse_drawing_count_sessions",
            "shipyard_prewarehouse_drawing_count_records",
            "shipyard_prewarehouse_drawing_count_lines",
        }
        assert by_table["shipyard_prewarehouse_drawing_count_records"]["actual_quantity"] == (
            "numeric",
            18,
            4,
        )
        assert "actual_quantity" not in by_table["shipyard_prewarehouse_drawing_count_lines"]
        assert {"group_kind", "ship_no", "drawing_key", "recorded_by", "recorded_at"} <= set(
            by_table["shipyard_prewarehouse_drawing_count_records"]
        )
        assert {
            "line_kind",
            "pallet_item_id",
            "pool_line_id",
            "pallet_group_id",
            "pool_id",
            "import_id",
            "source_row_no",
            "listed_quantity",
        } <= set(by_table["shipyard_prewarehouse_drawing_count_lines"])

        cursor.execute(
            """
            SELECT conname
              FROM pg_constraint
             WHERE conrelid IN (
                   'shipyard_prewarehouse_drawing_count_sessions'::regclass,
                   'shipyard_prewarehouse_drawing_count_records'::regclass,
                   'shipyard_prewarehouse_drawing_count_lines'::regclass
             )
            """
        )
        constraints = {row[0] for row in cursor.fetchall()}
        assert {
            "uq_shipyard_prewarehouse_drawing_count_session_note",
            "ck_shipyard_prewarehouse_drawing_count_session_closed",
            "uq_shipyard_prewarehouse_drawing_count_record_group",
            "ck_shipyard_prewarehouse_drawing_count_record_kind",
            "ck_shipyard_prewarehouse_drawing_count_record_key",
            "ck_shipyard_prewarehouse_drawing_count_record_quantity",
            "ck_shipyard_prewarehouse_drawing_count_line_kind",
            "ck_shipyard_prewarehouse_drawing_count_line_listed",
        } <= constraints
        cursor.execute(
            """
            SELECT indexname
              FROM pg_indexes
             WHERE schemaname = 'public'
               AND tablename IN (
                   'shipyard_prewarehouse_drawing_count_sessions',
                   'shipyard_prewarehouse_drawing_count_records',
                   'shipyard_prewarehouse_drawing_count_lines'
               )
            """
        )
        indexes = {row[0] for row in cursor.fetchall()}
        assert {
            "uq_shipyard_prewarehouse_drawing_count_line_item",
            "uq_shipyard_prewarehouse_drawing_count_line_pool",
            "ix_shipyard_prewarehouse_drawing_count_record_session",
            "ix_shipyard_prewarehouse_drawing_count_line_record",
        } <= indexes
        cursor.close()
    finally:
        connection.close()


def test_notes_and_open_group_all_rows_by_drawing_or_manual_key(client, auth_headers):
    imported = _import_rows(
        client,
        auth_headers,
        _group_rows()
        + [
            _row(送货单号="DN-OTHER", ship_no="H-A", 托盘号="P-OTHER", 图号="D-11", 物资名称="别单"),
            _row(送货单号="DN-DRAW", ship_no="H-A", 托盘号="P-OTHER", 图号="D-11", 物资名称="同单别托", 到货数量=2),
        ],
        filename="B152-groups.xlsx",
    )
    import_id = imported["import_id"]
    before = _notes(client, auth_headers)
    assert before["warehouse_id"] == 1
    assert before["total"] == 2
    assert [item["delivery_note_no"] for item in before["delivery_notes"]] == ["DN-DRAW", "DN-OTHER"]
    notes_by_no = {item["delivery_note_no"]: item for item in before["delivery_notes"]}
    note = notes_by_no["DN-DRAW"]
    assert note["session_id"] is None
    assert note["status"] == "NOT_STARTED"
    assert note["ship_nos"] == ["H-A", "H-B"]
    assert note["drawing_total"] == 2
    assert note["drawing_registered"] == 0
    assert note["drawing_unregistered"] == 2
    assert note["manual_total"] == 3
    assert note["manual_registered"] == 0
    assert note["manual_unregistered"] == 3
    assert note["line_total"] == 10
    assert note["opened_at"] is None and note["opened_by"] is None
    assert note["closed_at"] is None and note["closed_by"] is None
    assert before["limit"] == 200 and before["offset"] == 0
    other = notes_by_no["DN-OTHER"]
    assert other["drawing_total"] == 1 and other["line_total"] == 1

    opened = _open_ok(client, auth_headers)
    payload = _detail(client, auth_headers, opened["session"]["session_id"])
    assert payload == {key: value for key, value in opened.items() if key != "reason"}
    session = payload["session"]
    assert session["session_id"] == opened["session"]["session_id"]
    assert session["status"] == "OPEN"
    assert session["warehouse_id"] == 1
    assert session["delivery_note_no"] == "DN-DRAW"
    assert session["opened_by"] == "admin" and session["opened_at"] is not None
    assert session["closed_by"] is None and session["closed_at"] is None
    assert session["drawing_total"] == 2 and session["manual_total"] == 3
    assert session["drawing_unregistered"] == 2 and session["manual_unregistered"] == 3
    assert session["line_total"] == 10

    drawing = _group(payload, "DRAWING", "H-A", drawing_no="D-11")
    assert drawing["item_name"] is None
    assert drawing["pallet_nos"] == ["P-A1", "P-A2", "P-OTHER"]
    assert drawing["pallet_descriptions"] == ["D1", "D2", "D3", "描述-B152"]
    assert drawing["item_names"] == sorted(["物资甲", "物资乙", "物资丙", "同单别托"])
    assert drawing["line_count"] == 5
    assert Decimal(drawing["listed_quantity_total"]) == Decimal("13.75")
    assert drawing["registered"] is False and "registration" not in drawing
    assert all("actual_quantity" not in line for line in drawing["lines"])
    assert {line["line_kind"] for line in drawing["lines"]} == {"PALLET_ITEM", "POOL_LINE"}
    assert all(line["import_id"] == import_id for line in drawing["lines"])
    assert all(line["delivery_note_no"] == "DN-DRAW" for line in drawing["lines"])
    assert {line["source_row_no"] for line in drawing["lines"]}
    pool_line = next(line for line in drawing["lines"] if line["line_kind"] == "POOL_LINE")
    assert pool_line["pallet_no"] is None
    assert pool_line["item_name"] == "物资丙" and pool_line["unit"] == "件"
    assert Decimal(pool_line["listed_quantity"]) == Decimal("3.0000")
    assert pool_line["drawing_no"] == "D-11"

    cross_ship = _group(payload, "DRAWING", "H-B", drawing_no="D-11")
    assert cross_ship["line_count"] == 1 and cross_ship["pallet_nos"] == ["P-B1"]
    manual = _group(payload, "MANUAL", "H-A", item_name="人工物")
    assert manual["drawing_no"] is None
    assert manual["pallet_nos"] == ["P-M1"]
    assert manual["pallet_descriptions"] == ["D5", "D6"]
    assert manual["item_names"] == ["人工物"]
    assert manual["line_count"] == 2
    assert Decimal(manual["listed_quantity_total"]) == Decimal("10.0000")
    assert {line["line_kind"] for line in manual["lines"]} == {"PALLET_ITEM", "POOL_LINE"}
    slash = _group(payload, "MANUAL", "H-A", item_name="人工斜杠")
    assert slash["lines"][0]["drawing_no"] == "/"
    full_slash = _group(payload, "MANUAL", "H-A", item_name="人工全角斜杠")
    assert full_slash["lines"][0]["drawing_no"] == "／"
    assert all(group["ship_no"] in {"H-A", "H-B"} for group in payload["groups"])
    assert len(payload["groups"]) == 5
    assert sum(group["line_count"] for group in payload["groups"]) == 10

    assert _detail(client, auth_headers, session["session_id"]) == payload
    again = _open(client, auth_headers)
    assert again.status_code == 200, again.get_json()
    repeated = again.get_json()
    assert repeated["reason"] == "already_open"
    assert repeated["session"]["session_id"] == session["session_id"]
    assert repeated["session"]["opened_at"] == session["opened_at"]
    assert _count("shipyard_prewarehouse_drawing_count_sessions") == 1
    assert _count(
        "audit_log",
        "WHERE action_type = 'SHIPYARD_PREWAREHOUSE_DRAWING_COUNT_SESSION_OPENED'",
    ) == 1

    missing = _open(client, auth_headers, "DN-NOT-THERE")
    assert missing.status_code == 404
    assert missing.get_json()["error"] == "prewarehouse_delivery_note_not_found"
    empty = _notes(client, auth_headers, warehouse_id=2)
    assert empty["delivery_notes"] == [] and empty["total"] == 0
    assert empty["limit"] == 200 and empty["offset"] == 0


def test_drawing_registration_one_total_full_snapshot_zero_close_and_idempotence(
    client, auth_headers
):
    _import_rows(client, auth_headers, _group_rows(), filename="B152-register.xlsx")
    legacy_before = _legacy_snapshot()
    opened = _open_ok(client, auth_headers)
    session_id = opened["session"]["session_id"]
    drawing = _group(opened, "DRAWING", "H-A", drawing_no="D-11")
    assert drawing["line_count"] == 4

    valid_payload = _drawing_payload(drawing="  D-11  ", quantity="12.5", location="  B152-A-01  ")
    response = _register(client, auth_headers, session_id, valid_payload)
    assert response.status_code == 201, response.get_json()
    registered = response.get_json()
    assert registered["reason"] == "registered"
    registration = registered["registration"]
    assert set(registration) == {
        "record_id",
        "actual_quantity",
        "actual_storage_location",
        "recorded_by",
        "recorded_at",
        "label_photos",
    }
    assert Decimal(registration["actual_quantity"]) == Decimal("12.5")
    assert registration["actual_storage_location"] == "B152-A-01"
    assert registration["recorded_by"] == "admin"
    assert registration["recorded_at"] is not None
    updated_drawing = _group(registered, "DRAWING", "H-A", drawing_no="D-11")
    assert updated_drawing["registered"] is True
    assert updated_drawing["registration"] == registration
    assert updated_drawing["lines"] == drawing["lines"]
    assert updated_drawing["line_count"] == 4
    assert registered["session"]["drawing_registered"] == 1
    assert registered["session"]["drawing_unregistered"] == 1
    assert registered["session"]["manual_registered"] == 0
    assert _count("shipyard_prewarehouse_drawing_count_records") == 1
    assert _count("shipyard_prewarehouse_drawing_count_lines") == 4
    snapshot_rows = _sql_all(
        """
        SELECT line_kind, pallet_item_id::text, pool_line_id::text,
               pallet_group_id::text, pool_id::text, import_id::text,
               source_row_no, pallet_no, pallet_description, drawing_no,
               item_name, unit, listed_quantity, delivery_note_no
          FROM shipyard_prewarehouse_drawing_count_lines
         WHERE record_id = %s
         ORDER BY line_kind, source_row_no, snapshot_id
        """,
        (registration["record_id"],),
    )
    assert {row[0] for row in snapshot_rows} == {"PALLET_ITEM", "POOL_LINE"}
    assert len(snapshot_rows) == len({(row[0], row[2] or row[1]) for row in snapshot_rows})
    assert {row[11] for row in snapshot_rows} <= {"件", None}
    assert {row[13] for row in snapshot_rows} == {"DN-DRAW"}
    assert all(row[12] is not None and Decimal(str(row[12])) > 0 for row in snapshot_rows)

    duplicate = _register(client, auth_headers, session_id, _drawing_payload())
    assert duplicate.status_code == 409, duplicate.get_json()
    assert duplicate.get_json()["error"] == "prewarehouse_drawing_count_already_registered"
    assert duplicate.get_json()["record_id"] == registration["record_id"]
    assert _count("shipyard_prewarehouse_drawing_count_records") == 1
    assert _count("shipyard_prewarehouse_drawing_count_lines") == 4

    manual = _manual_payload(quantity="0", location="B152-M-01")
    zero_response = _register(client, auth_headers, session_id, manual)
    assert zero_response.status_code == 201, zero_response.get_json()
    zero = zero_response.get_json()
    assert Decimal(zero["registration"]["actual_quantity"]) == Decimal("0")
    zero_group = _group(zero, "MANUAL", "H-A", item_name="人工物")
    assert zero_group["drawing_no"] is None and zero_group["item_name"] == "人工物"
    assert zero_group["registration"] == zero["registration"]
    assert zero_group["line_count"] == 2 and len(zero_group["lines"]) == 2
    assert _count("shipyard_prewarehouse_drawing_count_records") == 2
    assert _count("shipyard_prewarehouse_drawing_count_lines") == 6

    closed = _close(client, auth_headers, session_id)
    assert closed.status_code == 200, closed.get_json()
    closed_body = closed.get_json()
    assert closed_body["reason"] == "closed"
    assert closed_body["session"]["status"] == "CLOSED"
    assert closed_body["session"]["closed_by"] == "admin"
    assert closed_body["session"]["closed_at"] is not None
    closed_at = closed_body["session"]["closed_at"]
    assert _group(
        closed_body, "DRAWING", "H-A", drawing_no="D-11"
    )["registration"] == registration
    repeated_close = _close(client, auth_headers, session_id)
    assert repeated_close.status_code == 200, repeated_close.get_json()
    assert repeated_close.get_json()["reason"] == "already_closed"
    assert repeated_close.get_json()["session"]["closed_at"] == closed_at
    assert _count(
        "audit_log",
        "WHERE action_type = 'SHIPYARD_PREWAREHOUSE_DRAWING_COUNT_SESSION_CLOSED'",
    ) == 1

    after_close = _register(client, auth_headers, session_id, _drawing_payload("H-B", quantity="1"))
    assert after_close.status_code == 409, after_close.get_json()
    assert after_close.get_json()["error"] == "prewarehouse_drawing_count_session_closed"
    reopen = _open(client, auth_headers)
    assert reopen.status_code == 409, reopen.get_json()
    assert reopen.get_json()["error"] == "prewarehouse_drawing_count_session_closed"
    assert _count("shipyard_prewarehouse_drawing_count_sessions") == 1
    assert _count("shipyard_prewarehouse_drawing_count_records") == 2
    assert _count("shipyard_prewarehouse_drawing_count_lines") == 6
    assert _legacy_snapshot() == legacy_before
    assert _count("shipyard_prewarehouse_receipts") == 0
    assert _count("shipyard_prewarehouse_exceptions") == 0


@pytest.mark.parametrize(
    ("mutate", "diagnostic"),
    [
        (lambda p: p.pop("group_kind"), "INVALID_GROUP_KIND"),
        (lambda p: p.update(group_kind="PALLET"), "INVALID_GROUP_KIND"),
        (lambda p: p.pop("ship_no"), "INVALID_SHIP_NO"),
        (lambda p: p.update(ship_no="   "), "INVALID_SHIP_NO"),
        (lambda p: p.pop("drawing_no"), "INVALID_DRAWING_NO"),
        (lambda p: p.update(drawing_no="/"), "INVALID_DRAWING_NO"),
        (lambda p: p.update(drawing_no="／"), "INVALID_DRAWING_NO"),
        (lambda p: p.update(item_name="物资甲"), "WRONG_KIND_FIELD"),
        (lambda p: p.update(lines=[]), "UNKNOWN_FIELD"),
        (lambda p: p.update(line_id=str(uuid.uuid4())), "UNKNOWN_FIELD"),
        (lambda p: p.update(actual_quantities={"x": 1}), "UNKNOWN_FIELD"),
        (lambda p: p.update(actual_quantity="-1"), "INVALID_ACTUAL_QUANTITY"),
        (lambda p: p.update(actual_quantity="1.00001"), "INVALID_ACTUAL_QUANTITY"),
        (lambda p: p.update(actual_quantity="NaN"), "INVALID_ACTUAL_QUANTITY"),
        (lambda p: p.update(actual_quantity="Infinity"), "INVALID_ACTUAL_QUANTITY"),
        (lambda p: p.update(actual_quantity=True), "INVALID_ACTUAL_QUANTITY"),
        (lambda p: p.update(actual_quantity=None), "INVALID_ACTUAL_QUANTITY"),
        (lambda p: p.update(actual_quantity="100000000000000"), "INVALID_ACTUAL_QUANTITY"),
        (lambda p: p.pop("actual_quantity"), "INVALID_ACTUAL_QUANTITY"),
        (lambda p: p.update(actual_storage_location="  "), "INVALID_ACTUAL_STORAGE_LOCATION"),
        (lambda p: p.update(actual_storage_location="x" * 256), "INVALID_ACTUAL_STORAGE_LOCATION"),
        (lambda p: p.update(actual_storage_location="A\x00B"), "INVALID_ACTUAL_STORAGE_LOCATION"),
        (lambda p: p.pop("actual_storage_location"), "INVALID_ACTUAL_STORAGE_LOCATION"),
    ],
)
def test_registration_validation_is_422_and_writes_nothing(
    client, auth_headers, mutate, diagnostic
):
    _import_rows(client, auth_headers, _group_rows(), filename="B152-validation.xlsx")
    opened = _open_ok(client, auth_headers)
    session_id = opened["session"]["session_id"]
    payload = _drawing_payload()
    mutate(payload)
    response = _register(client, auth_headers, session_id, payload)
    assert response.status_code == 422, response.get_json()
    body = response.get_json()
    assert body["error"] == "prewarehouse_drawing_count_registration_invalid"
    assert diagnostic in {item["code"] for item in body["diagnostics"]}
    assert _count("shipyard_prewarehouse_drawing_count_records") == 0
    assert _count("shipyard_prewarehouse_drawing_count_lines") == 0
    assert _count(
        "audit_log",
        "WHERE action_type = 'SHIPYARD_PREWAREHOUSE_DRAWING_COUNT_REGISTERED'",
    ) == 0


def test_manual_fields_kind_exclusivity_unknown_group_and_bad_body_are_rejected(
    client, auth_headers
):
    _import_rows(client, auth_headers, _group_rows(), filename="B152-manual-errors.xlsx")
    opened = _open_ok(client, auth_headers)
    session_id = opened["session"]["session_id"]

    not_object = _register(client, auth_headers, session_id, [])
    assert not_object.status_code == 422, not_object.get_json()
    assert not_object.get_json()["error"] == "prewarehouse_drawing_count_registration_invalid"

    for payload, code in [
        ({"group_kind": "MANUAL", "ship_no": "H-A", "actual_quantity": "1", "actual_storage_location": "M"}, "INVALID_ITEM_NAME"),
        (dict(_manual_payload(), item_name="  "), "INVALID_ITEM_NAME"),
        (dict(_manual_payload(), drawing_no="D-11"), "WRONG_KIND_FIELD"),
        (dict(_manual_payload(), drawing_no=""), "WRONG_KIND_FIELD"),
        (dict(_manual_payload(), group_kind="DRAWING", drawing_no="D-11"), "WRONG_KIND_FIELD"),
    ]:
        response = _register(client, auth_headers, session_id, payload)
        assert response.status_code == 422, (payload, response.get_json())
        assert response.get_json()["error"] == "prewarehouse_drawing_count_registration_invalid"
        assert code in {item["code"] for item in response.get_json()["diagnostics"]}

    unknown_ship = _register(client, auth_headers, session_id, _drawing_payload(ship="H-NONE"))
    unknown_drawing = _register(
        client, auth_headers, session_id, _drawing_payload(drawing="NOT-THIS")
    )
    unknown_manual = _register(
        client, auth_headers, session_id, _manual_payload(item="不存在人工物资")
    )
    for response in (unknown_ship, unknown_drawing, unknown_manual):
        assert response.status_code == 404, response.get_json()
        assert response.get_json()["error"] == "prewarehouse_drawing_group_not_found"
    assert _count("shipyard_prewarehouse_drawing_count_records") == 0
    assert _count("shipyard_prewarehouse_drawing_count_lines") == 0

    manual = _register(
        client,
        auth_headers,
        session_id,
        {"group_kind": "MANUAL", "ship_no": " H-A ", "item_name": " 人工物 ",
         "actual_quantity": "7.25", "actual_storage_location": "M-01"},
    )
    assert manual.status_code == 201, manual.get_json()
    body = manual.get_json()
    assert body["registration"]["actual_quantity"] == "7.2500"
    assert body["groups"] and _group(body, "MANUAL", "H-A", item_name="人工物")["line_count"] == 2


def test_snapshot_does_not_expand_when_same_group_gets_a_later_import(client, auth_headers):
    _import_rows(client, auth_headers, _group_rows(), filename="B152-snapshot-first.xlsx")
    opened = _open_ok(client, auth_headers)
    session_id = opened["session"]["session_id"]
    response = _register(client, auth_headers, session_id, _drawing_payload())
    assert response.status_code == 201, response.get_json()
    registration = response.get_json()["registration"]
    original = _sql_all(
        "SELECT snapshot_id, pallet_item_id::text, pool_line_id::text FROM "
        "shipyard_prewarehouse_drawing_count_lines WHERE record_id = %s ORDER BY snapshot_id",
        (registration["record_id"],),
    )
    assert len(original) == 4

    _import_rows(
        client,
        auth_headers,
        [_row(送货单号="DN-DRAW", ship_no="H-A", 托盘号="P-LATE", 托盘描述="D9", 图号="D-11", 物资名称="后到物资", 到货数量=9)],
        filename="B152-snapshot-later.xlsx",
    )
    after = _sql_all(
        "SELECT snapshot_id, pallet_item_id::text, pool_line_id::text FROM "
        "shipyard_prewarehouse_drawing_count_lines WHERE record_id = %s ORDER BY snapshot_id",
        (registration["record_id"],),
    )
    assert after == original
    assert _count("shipyard_prewarehouse_drawing_count_records") == 1
    assert _count("shipyard_prewarehouse_drawing_count_lines") == 4
    assert _sql_one(
        "SELECT COUNT(*) FROM shipyard_prewarehouse_items i JOIN shipyard_prewarehouse_pallet_groups g "
        "ON g.group_id=i.group_id WHERE g.warehouse_id=1 AND i.delivery_note_no='DN-DRAW' "
        "AND btrim(i.drawing_no)='D-11' AND g.ship_no='H-A'"
    )[0] == 4


def test_notes_status_counts_order_and_pagination(client, auth_headers):
    rows = _group_rows() + [
        _row(送货单号="DN-ZERO", ship_no="H-Z", 托盘号="P-Z", 图号="D-Z", 物资名称="单行")
    ]
    _import_rows(client, auth_headers, rows, filename="B152-pagination.xlsx")
    first_page = _notes(client, auth_headers, limit=1, offset=0)
    second_page = _notes(client, auth_headers, limit=1, offset=1)
    assert first_page["total"] == second_page["total"] == 2
    assert first_page["limit"] == second_page["limit"] == 1
    assert first_page["offset"] == 0 and second_page["offset"] == 1
    assert [x["delivery_note_no"] for x in first_page["delivery_notes"]] == ["DN-DRAW"]
    assert [x["delivery_note_no"] for x in second_page["delivery_notes"]] == ["DN-ZERO"]
    assert _notes(client, auth_headers, limit=10, offset=2)["delivery_notes"] == []

    opened = _open_ok(client, auth_headers)
    session_id = opened["session"]["session_id"]
    listed_open = next(
        x for x in _notes(client, auth_headers)["delivery_notes"] if x["delivery_note_no"] == "DN-DRAW"
    )
    assert listed_open["status"] == "OPEN"
    assert listed_open["session_id"] == session_id
    assert listed_open["drawing_registered"] == 0
    assert listed_open["drawing_unregistered"] == 2
    assert listed_open["manual_registered"] == 0
    assert listed_open["manual_unregistered"] == 3
    assert listed_open["line_total"] == 9
    assert listed_open["opened_at"] == opened["session"]["opened_at"]
    assert listed_open["opened_by"] == "admin"
    assert listed_open["closed_at"] is None and listed_open["closed_by"] is None

    registered = _register(client, auth_headers, session_id, _drawing_payload())
    assert registered.status_code == 201, registered.get_json()
    listed_partial = next(
        x for x in _notes(client, auth_headers)["delivery_notes"] if x["delivery_note_no"] == "DN-DRAW"
    )
    assert listed_partial["drawing_registered"] == 1
    assert listed_partial["drawing_unregistered"] == 1
    assert listed_partial["manual_registered"] == 0
    closed = _close(client, auth_headers, session_id)
    assert closed.status_code == 200, closed.get_json()
    listed_closed = next(
        x for x in _notes(client, auth_headers)["delivery_notes"] if x["delivery_note_no"] == "DN-DRAW"
    )
    assert listed_closed["status"] == "CLOSED"
    assert listed_closed["drawing_registered"] == 1
    assert listed_closed["manual_registered"] == 0
    assert listed_closed["closed_at"] == closed.get_json()["session"]["closed_at"]
    assert listed_closed["closed_by"] == "admin"
    other = next(
        x for x in _notes(client, auth_headers)["delivery_notes"] if x["delivery_note_no"] == "DN-ZERO"
    )
    assert other["status"] == "NOT_STARTED" and other["session_id"] is None


def test_permissions_warehouse_scope_typed_not_found_and_query_validation(
    client, auth_headers, app
):
    _import_rows(client, auth_headers, _group_rows(), filename="B152-permissions.xlsx")
    manager = _create_role_user(
        client, auth_headers, role="SHIPYARD_MANAGER", page_keys=["inbound"], warehouse_ids=[1]
    )
    receiver = _create_role_user(
        client, auth_headers, role="RECEIVER", page_keys=["inbound"], warehouse_ids=[1]
    )
    viewer = _create_role_user(
        client, auth_headers, role="VIEWER", page_keys=["inbound"], warehouse_ids=[1]
    )
    opened = _open_ok(client, manager)
    session_id = opened["session"]["session_id"]
    assert opened["session"]["opened_by"] != "admin"
    registered = _register(client, receiver, session_id, _drawing_payload())
    assert registered.status_code == 201, registered.get_json()
    closed = _close(client, manager, session_id)
    assert closed.status_code == 200, closed.get_json()
    assert closed.get_json()["session"]["closed_by"] != "admin"

    assert _notes(client, viewer)["total"] == 1
    assert _detail(client, viewer, session_id)["session"]["status"] == "CLOSED"
    viewer_write = _open(client, viewer)
    assert viewer_write.status_code == 403
    assert viewer_write.get_json()["error"] == "role_forbidden"
    wrong_role = _create_role_user(
        client, auth_headers, role="USER", page_keys=["inbound"], warehouse_ids=[1]
    )
    for response in (
        _open(client, wrong_role),
        _register(client, wrong_role, session_id, _drawing_payload()),
        _close(client, wrong_role, session_id),
    ):
        assert response.status_code == 403, response.get_json()
        assert response.get_json()["error"] == "role_forbidden"
    no_page = _create_role_user(
        client, auth_headers, role="RECEIVER", page_keys=[], warehouse_ids=[1]
    )
    no_page_read = _notes_response(client, no_page)
    assert no_page_read.status_code == 403
    assert no_page_read.get_json()["error"] == "Permission denied"
    assert _open(client, no_page).status_code == 403

    scoped_other = _create_role_user(
        client, auth_headers, role="RECEIVER", page_keys=["inbound"], warehouse_ids=[2]
    )
    denied_body = {"error": "Access denied for this warehouse"}
    list_denied = _notes_response(client, scoped_other)
    assert list_denied.status_code == 403 and list_denied.get_json() == denied_body
    assert _notes(client, scoped_other, warehouse_id=2)["total"] == 0
    foreign = client.get(f"{SESSIONS_URL}/{session_id}", headers=scoped_other)
    unknown = client.get(f"{SESSIONS_URL}/{uuid.uuid4()}", headers=scoped_other)
    assert foreign.status_code == unknown.status_code == 403
    assert foreign.get_json() == unknown.get_json() == denied_body
    for response in (
        _register(client, scoped_other, session_id, _drawing_payload()),
        _register(client, scoped_other, str(uuid.uuid4()), _drawing_payload()),
        _close(client, scoped_other, session_id),
        _close(client, scoped_other, str(uuid.uuid4())),
    ):
        assert response.status_code == 403 and response.get_json() == denied_body
    foreign_open = _open(client, scoped_other)
    assert foreign_open.status_code == 403 and foreign_open.get_json() == denied_body

    admin_unknown = client.get(f"{SESSIONS_URL}/{uuid.uuid4()}", headers=auth_headers)
    assert admin_unknown.status_code == 404
    assert admin_unknown.get_json()["error"] == "prewarehouse_drawing_count_session_not_found"
    for response in (
        _register(client, auth_headers, str(uuid.uuid4()), _drawing_payload()),
        _close(client, auth_headers, str(uuid.uuid4())),
    ):
        assert response.status_code == 404, response.get_json()
        assert response.get_json()["error"] == "prewarehouse_drawing_count_session_not_found"

    anonymous = app.test_client().get(NOTES_URL, query_string={"warehouse_id": 1})
    assert anonymous.status_code == 401
    for query in (
        {},
        {"warehouse_id": "abc"},
        {"warehouse_id": 1, "limit": 0},
        {"warehouse_id": 1, "limit": 201},
        {"warehouse_id": 1, "limit": "abc"},
        {"warehouse_id": 1, "offset": -1},
        {"warehouse_id": 1, "offset": "abc"},
    ):
        response = client.get(NOTES_URL, query_string=query, headers=auth_headers)
        assert response.status_code == 400, (query, response.get_json())
        assert response.get_json()["error"] == "prewarehouse_drawing_count_request_invalid"
    bad_open = client.post(
        SESSIONS_URL,
        json={"warehouse_id": "1", "delivery_note_no": "DN-DRAW"},
        headers=auth_headers,
    )
    assert bad_open.status_code == 400
    assert bad_open.get_json()["error"] == "prewarehouse_drawing_count_request_invalid"


def test_registration_and_close_audit_failure_roll_back_everything(
    client, auth_headers, monkeypatch
):
    _import_rows(client, auth_headers, _group_rows(), filename="B152-audit-rollback.xlsx")
    opened = _open_ok(client, auth_headers)
    session_id = opened["session"]["session_id"]
    import services.shipyard.prewarehouse_drawing_count_service as service

    def fail_audit(*args, **kwargs):
        raise RuntimeError("B152 synthetic audit failure")

    monkeypatch.setattr(service, "write_audit_log", fail_audit)
    with pytest.raises(RuntimeError, match="B152 synthetic audit failure"):
        _register(client, auth_headers, session_id, _drawing_payload())
    assert _count("shipyard_prewarehouse_drawing_count_records") == 0
    assert _count("shipyard_prewarehouse_drawing_count_lines") == 0
    state = _detail(client, auth_headers, session_id)["session"]
    assert state["status"] == "OPEN" and state["drawing_registered"] == 0
    with pytest.raises(RuntimeError, match="B152 synthetic audit failure"):
        _close(client, auth_headers, session_id)
    state = _detail(client, auth_headers, session_id)["session"]
    assert state["status"] == "OPEN" and state["closed_at"] is None
    assert _count("shipyard_prewarehouse_drawing_count_sessions") == 1


def test_concurrent_open_and_duplicate_registration_allow_only_one_result():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    cursor = connection.cursor()
    token = uuid.uuid4().hex
    note = f"DN-B152-CONC-{token[:12]}"
    import_id = None
    group_id = None
    session_id = None
    try:
        source = b"B152-concurrency-placeholder"
        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_imports
                (warehouse_id, source_file_name, source_file_sha256,
                 source_file_size, source_file_bytes, source_sheet_name,
                 header_row_no, accepted_row_count, pallet_group_count,
                 item_count, imported_by)
            VALUES
                (1, %s, %s, %s, %s, '交货明细', 1, 2, 1, 2, 'admin')
            RETURNING import_id
            """,
            (
                f"B152-concurrent-{token[:8]}.xlsx",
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
        for row_no, name, qty in ((2, "并发物资甲", 10), (3, "并发物资乙", 5)):
            cursor.execute(
                """
                INSERT INTO shipyard_prewarehouse_items
                    (group_id, import_id, source_row_no, drawing_no, item_name,
                     listed_quantity, delivery_note_no, raw_data)
                VALUES (%s, %s, %s, 'D-CONC', %s, %s, %s, '{}'::jsonb)
                """,
                (group_id, import_id, row_no, name, qty, note),
            )
    finally:
        cursor.close()
        connection.close()

    from services.shipyard.errors import PreWarehouseDrawingCountAlreadyRegisteredError
    from services.shipyard.prewarehouse_drawing_count_service import (
        open_prewarehouse_drawing_count_session,
        record_prewarehouse_drawing_count_registration,
    )

    open_barrier = threading.Barrier(2)
    open_results = []
    open_errors = []

    def open_worker():
        session = sessionmaker(bind=database.engine, expire_on_commit=False)()
        try:
            open_barrier.wait(timeout=10)
            try:
                open_results.append(
                    open_prewarehouse_drawing_count_session(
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
        assert {result[0]["session"]["session_id"] for result in open_results} == {
            open_results[0][0]["session"]["session_id"]
        }
        session_id = open_results[0][0]["session"]["session_id"]
        assert _count("shipyard_prewarehouse_drawing_count_sessions") == 1

        payload = {
            "group_kind": "DRAWING",
            "ship_no": f"H-CONC-{token[:8]}",
            "drawing_no": "D-CONC",
            "actual_quantity": "7.5",
            "actual_storage_location": "B152-并发-01",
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
                        record_prewarehouse_drawing_count_registration(
                            session,
                            session_id=session_id,
                            payload=payload,
                            recorded_by="admin",
                        )
                    )
                except PreWarehouseDrawingCountAlreadyRegisteredError as exc:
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
        record_id = registration_results[0]["registration"]["record_id"]
        assert already_errors[0].details["record_id"] == record_id
        assert _count("shipyard_prewarehouse_drawing_count_records") == 1
        assert _count("shipyard_prewarehouse_drawing_count_lines") == 2
    finally:
        cleanup = psycopg2.connect(os.environ["DATABASE_URL"])
        cleanup.autocommit = True
        cleanup_cursor = cleanup.cursor()
        try:
            if session_id is not None:
                cleanup_cursor.execute(
                    """
                    DELETE FROM shipyard_prewarehouse_drawing_count_lines
                     WHERE record_id IN (
                           SELECT record_id
                             FROM shipyard_prewarehouse_drawing_count_records
                            WHERE session_id = %s
                     )
                    """,
                    (session_id,),
                )
                cleanup_cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_drawing_count_records WHERE session_id = %s",
                    (session_id,),
                )
                cleanup_cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_drawing_count_sessions WHERE session_id = %s",
                    (session_id,),
                )
            if group_id is not None:
                cleanup_cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_items WHERE group_id = %s", (group_id,)
                )
                cleanup_cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_pallet_groups WHERE group_id = %s",
                    (group_id,),
                )
            if import_id is not None:
                cleanup_cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_imports WHERE import_id = %s", (import_id,)
                )
        finally:
            cleanup_cursor.close()
            cleanup.close()

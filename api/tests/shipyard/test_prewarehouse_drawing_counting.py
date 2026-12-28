"""B163: object × material-spec receiving, events and immutable snapshots."""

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
MIGRATION_123 = (
    ROOT
    / "db"
    / "migrations"
    / "123_shipyard_prewarehouse_object_spec_receipts.sql"
)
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
    MIGRATION_123,
]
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
        "工程号（船号）": "H-B163",
        "托盘号": "P-B163",
        "托盘描述": "规格-B163",
        "图号": "D-B163",
        "物资名称": "物资-B163",
        "单位": "件",
        "重量(kg)": 1.25,
        "到货数量": 5,
        "送货单号": "DN-B163",
        "PO号": "PO-B163",
        "PO行号": "10",
        "改单号": "CO-B163",
        "供应商": "供应商-B163",
        "收货日期": date(2026, 12, 25),
        "存放位置": "来源位-B163",
        "备注": "备注-B163",
    }
    ship_no = overrides.pop("ship_no", None)
    if ship_no is not None:
        row["工程号（船号）"] = ship_no
    row.update(overrides)
    return row


def _mixed_rows(note="DN-B163"):
    return [
        _row(
            送货单号=note,
            ship_no="H-A",
            托盘号="P-1",
            托盘描述="规格甲",
            图号="D-1",
            物资名称="物资甲",
            到货数量=5,
        ),
        _row(
            送货单号=note,
            ship_no="H-A",
            托盘号="P-1",
            托盘描述="规格乙",
            图号="D-2",
            物资名称="物资乙",
            到货数量="2.5",
        ),
        _row(
            送货单号=note,
            ship_no="H-A",
            托盘号="P-2",
            托盘描述="规格甲",
            图号="D-1",
            物资名称="物资甲二",
            到货数量=4,
        ),
        _row(
            送货单号=note,
            ship_no="H-A",
            托盘号="/",
            托盘描述="规格D",
            图号="D-3",
            物资名称="图物资",
            到货数量=3,
        ),
        _row(
            送货单号=note,
            ship_no="H-A",
            托盘号="/",
            托盘描述="人工规格",
            图号=None,
            物资名称="人工物",
            到货数量=6,
        ),
        _row(
            送货单号=note,
            ship_no="H-A",
            托盘号="/",
            托盘描述="",
            图号=None,
            物资名称="人工物",
            到货数量="1.5",
        ),
        _row(
            送货单号=note,
            ship_no="H-B",
            托盘号="/",
            托盘描述="规格D",
            图号="D-3",
            物资名称="跨船图物资",
            到货数量=2,
        ),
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


def _import_rows(
    client, headers, rows, *, filename="B163-receiving.xlsx", warehouse_id=1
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
        "/api/auth/login", json={"username": username, "password": password}
    )
    assert response.status_code == 200, response.get_json()
    return {"Authorization": f"Bearer {response.get_json()['token']}"}


def _create_role_user(
    client, admin_headers, *, role, page_keys, warehouse_ids
):
    token = uuid.uuid4().hex[:8]
    username = f"prewarehouse-b163-{token}"
    password = f"B163-{token}-Zz1!"
    created = client.post(
        "/api/admin/users",
        json={
            "username": username,
            "password": password,
            "full_name": f"B163 {role} receiving user",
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


def _open(client, headers, note="DN-B163", *, warehouse_id=1):
    return client.post(
        SESSIONS_URL,
        json={"warehouse_id": warehouse_id, "delivery_note_no": note},
        headers=headers,
    )


def _open_ok(client, headers, note="DN-B163"):
    response = _open(client, headers, note)
    assert response.status_code == 201, response.get_json()
    return response.get_json()


def _detail(client, headers, session_id):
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
    return client.post(f"{SESSIONS_URL}/{session_id}/close", headers=headers)


def _allocation(
    kind,
    qty,
    *,
    pallet_no=None,
    material_spec=None,
    location="LOC-B163-A",
):
    payload = {
        "target_kind": kind,
        "material_spec": material_spec,
        "actual_quantity": qty,
        "actual_storage_location": location,
    }
    if pallet_no is not None:
        payload["pallet_no"] = pallet_no
    return payload


def _pallet_payload(
    pallet_no="P-1",
    qty="1",
    *,
    ship="H-A",
    material_spec="规格甲",
    allocations=None,
    location="LOC-B163-P",
):
    return {
        "entry_mode": "PALLET",
        "ship_no": ship,
        "pallet_no": pallet_no,
        "reported_quantity": qty,
        "allocations": allocations
        or [
            _allocation(
                "PALLET",
                qty,
                pallet_no=pallet_no,
                material_spec=material_spec,
                location=location,
            )
        ],
    }


def _drawing_payload(
    drawing_no="D-3",
    qty="1",
    *,
    ship="H-A",
    material_spec="规格D",
    allocations=None,
    location="LOC-B163-D",
):
    return {
        "entry_mode": "DRAWING",
        "ship_no": ship,
        "drawing_no": drawing_no,
        "reported_quantity": qty,
        "allocations": allocations
        or [
            _allocation(
                "DRAWING",
                qty,
                material_spec=material_spec,
                location=location,
            )
        ],
    }


def _manual_payload(
    item_name="人工物",
    qty="1",
    *,
    ship="H-A",
    material_spec=None,
    allocations=None,
    location="LOC-B163-M",
):
    return {
        "entry_mode": "MANUAL",
        "ship_no": ship,
        "item_name": item_name,
        "reported_quantity": qty,
        "allocations": allocations
        or [
            _allocation(
                "MANUAL",
                qty,
                material_spec=material_spec,
                location=location,
            )
        ],
    }


def _target(payload, kind, ship_no, **field_values):
    matches = [
        target
        for target in payload["targets"]
        if target["target_kind"] == kind
        and target["ship_no"] == ship_no
        and all(target.get(key) == value for key, value in field_values.items())
    ]
    assert len(matches) == 1, payload["targets"]
    return matches[0]


def _bucket(target, material_spec):
    matches = [
        bucket
        for bucket in target["buckets"]
        if bucket["material_spec"] == material_spec
    ]
    assert len(matches) == 1, target["buckets"]
    return matches[0]


def _legacy_snapshot():
    tables = (
        "shipyard_prewarehouse_drawing_count_records",
        "shipyard_prewarehouse_drawing_count_lines",
        "shipyard_prewarehouse_drawing_label_photos",
        "shipyard_prewarehouse_count_sessions",
        "shipyard_prewarehouse_count_records",
        "shipyard_prewarehouse_count_lines",
        "shipyard_prewarehouse_items",
        "shipyard_prewarehouse_receipts",
        "shipyard_prewarehouse_exceptions",
        "shipyard_prewarehouse_pallet_groups",
        "shipyard_cargo_tickets",
        "shipyard_receipts",
        "shipyard_receipt_pallets",
        "shipyard_stock_ledger",
        "shipyard_inbound_lines",
        "shipyard_inbound_manifests",
        "shipyard_pallet_units",
        "shipyard_ticket_moves",
        "shipyard_photos",
        "inventory",
    )
    return {
        table: _sql_one(
            f"SELECT COUNT(*), md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) "  # noqa: S608
            f"FROM {table} t"
        )
        for table in tables
    }


def test_migration_123_is_repeatable_and_adds_object_spec_tables():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    try:
        cursor = connection.cursor()
        sql = MIGRATION_123.read_text(encoding="utf-8")
        cursor.execute(sql)
        cursor.execute(sql)
        cursor.execute(
            """
            SELECT table_name, column_name, data_type, numeric_precision, numeric_scale
              FROM information_schema.columns
             WHERE table_schema = 'public'
               AND table_name IN (
                   'shipyard_prewarehouse_drawing_count_events',
                   'shipyard_prewarehouse_drawing_count_receipts',
                   'shipyard_prewarehouse_drawing_count_receipt_sources',
                   'shipyard_prewarehouse_drawing_count_event_label_photos'
               )
            """
        )
        by_table = {}
        for table, column, dtype, precision, scale in cursor.fetchall():
            by_table.setdefault(table, {})[column] = (dtype, precision, scale)
        assert set(by_table) == {
            "shipyard_prewarehouse_drawing_count_events",
            "shipyard_prewarehouse_drawing_count_receipts",
            "shipyard_prewarehouse_drawing_count_receipt_sources",
            "shipyard_prewarehouse_drawing_count_event_label_photos",
        }
        assert {
            "entry_mode",
            "reported_quantity",
            "ship_no",
            "pallet_no",
            "drawing_no",
            "item_name",
            "recorded_by",
            "recorded_at",
        } <= set(by_table["shipyard_prewarehouse_drawing_count_events"])
        assert by_table["shipyard_prewarehouse_drawing_count_events"][
            "reported_quantity"
        ] == ("numeric", 18, 4)
        assert {
            "receipt_id",
            "event_id",
            "target_kind",
            "ship_no",
            "pallet_no",
            "drawing_no",
            "item_name",
            "material_spec",
            "actual_quantity",
            "actual_storage_location",
        } <= set(by_table["shipyard_prewarehouse_drawing_count_receipts"])
        assert by_table["shipyard_prewarehouse_drawing_count_receipts"][
            "actual_quantity"
        ] == ("numeric", 18, 4)
        assert {
            "line_kind",
            "line_id",
            "pallet_item_id",
            "pool_line_id",
            "pallet_group_id",
            "pool_id",
            "import_id",
            "source_row_no",
            "pallet_no",
            "drawing_no",
            "item_name",
            "listed_quantity",
            "delivery_note_no",
        } <= set(by_table["shipyard_prewarehouse_drawing_count_receipt_sources"])
        assert "actual_quantity" not in by_table[
            "shipyard_prewarehouse_drawing_count_receipt_sources"
        ]
        assert {"event_id", "file_bytes", "file_sha256"} <= set(
            by_table["shipyard_prewarehouse_drawing_count_event_label_photos"]
        )
        cursor.execute(
            """
            SELECT conname
              FROM pg_constraint
             WHERE conrelid IN (
                   'shipyard_prewarehouse_drawing_count_events'::regclass,
                   'shipyard_prewarehouse_drawing_count_receipts'::regclass,
                   'shipyard_prewarehouse_drawing_count_receipt_sources'::regclass,
                   'shipyard_prewarehouse_drawing_count_event_label_photos'::regclass
             )
            """
        )
        constraints = {row[0] for row in cursor.fetchall()}
        assert {
            "ck_spwdc_event_selection",
            "ck_spwdc_receipt_object",
            "ck_spwdc_receipt_spec",
            "ck_spwdc_receipt_quantity",
            "ck_spwdc_receipt_location",
            "ck_spwdc_source_shape",
            "fk_spwdc_receipt_event_session",
            "fk_spwdc_event_photo_event_session",
        } <= constraints
        cursor.execute(
            """
            SELECT indexname
              FROM pg_indexes
             WHERE schemaname = 'public'
               AND tablename = 'shipyard_prewarehouse_drawing_count_receipts'
            """
        )
        indexes = {row[0] for row in cursor.fetchall()}
        assert "uq_spwdc_receipt_session_bucket" in indexes

        # The retired 120/121 binding tables remain exactly as they were: their
        # old record_id binding is not extended with an event_id column.
        cursor.execute(
            """
            SELECT column_name
              FROM information_schema.columns
             WHERE table_schema = 'public'
               AND table_name = 'shipyard_prewarehouse_drawing_label_photos'
            """
        )
        old_photo_columns = {row[0] for row in cursor.fetchall()}
        assert "record_id" in old_photo_columns
        assert "event_id" not in old_photo_columns
        cursor.close()
    finally:
        connection.close()


def test_notes_open_targets_buckets_and_counts(client, auth_headers):
    _import_rows(client, auth_headers, _mixed_rows(), filename="B163-mixed.xlsx")
    before = _notes(client, auth_headers)
    assert before["warehouse_id"] == 1 and before["total"] == 1
    note = before["delivery_notes"][0]
    assert note["delivery_note_no"] == "DN-B163"
    assert note["session_id"] is None and note["status"] == "NOT_STARTED"
    assert note["ship_nos"] == ["H-A", "H-B"]
    assert note["bucket_total"] == 7
    assert note["bucket_registered"] == 0
    assert note["bucket_unregistered"] == 7
    assert note["line_total"] == 7
    assert "drawing_total" not in note and "manual_total" not in note

    opened_response = _open(client, auth_headers)
    assert opened_response.status_code == 201, opened_response.get_json()
    opened = opened_response.get_json()
    assert opened["reason"] == "created"
    session = opened["session"]
    session_id = session["session_id"]
    assert session["status"] == "OPEN" and session["opened_by"] == "admin"
    assert session["bucket_total"] == 7 and session["bucket_registered"] == 0
    payload = _detail(client, auth_headers, session_id)
    assert payload == {key: value for key, value in opened.items() if key != "reason"}
    assert set(payload) == {
        "session",
        "targets",
        "registrations",
        "unexpected_receipts",
    }
    assert payload["registrations"] == []
    assert len(payload["targets"]) == 5

    p1 = _target(payload, "PALLET", "H-A", pallet_no="P-1")
    assert p1["drawing_no"] is None and p1["item_name"] is None
    assert Decimal(p1["full_quantity"]) == Decimal("7.5")
    b1a = _bucket(p1, "规格甲")
    b1b = _bucket(p1, "规格乙")
    assert Decimal(b1a["listed_quantity"]) == Decimal("5")
    assert Decimal(b1b["listed_quantity"]) == Decimal("2.5")
    assert b1a["item_names"] == ["物资甲"]
    assert b1b["item_names"] == ["物资乙"]
    assert b1a["drawing_nos"] == ["D-1"]
    assert b1b["drawing_nos"] == ["D-2"]
    assert b1a["registered"] is False and "receipt_id" not in b1a

    p2 = _target(payload, "PALLET", "H-A", pallet_no="P-2")
    assert Decimal(p2["full_quantity"]) == Decimal("4")
    assert _bucket(p2, "规格甲")["drawing_nos"] == ["D-1"]

    drawing = _target(payload, "DRAWING", "H-A", drawing_no="D-3")
    assert drawing["pallet_no"] is None and drawing["item_name"] is None
    assert Decimal(drawing["full_quantity"]) == Decimal("3")
    dbucket = _bucket(drawing, "规格D")
    assert dbucket["item_names"] == ["图物资"]
    assert dbucket["drawing_nos"] == ["D-3"]
    assert _target(payload, "DRAWING", "H-B", drawing_no="D-3")[
        "buckets"
    ][0]["listed_quantity"] == "2.0000"

    manual = _target(payload, "MANUAL", "H-A", item_name="人工物")
    assert manual["pallet_no"] is None and manual["drawing_no"] is None
    assert Decimal(manual["full_quantity"]) == Decimal("7.5")
    manual_buckets = manual["buckets"]
    assert [bucket["material_spec"] for bucket in manual_buckets] == [
        None,
        "人工规格",
    ]
    assert Decimal(manual_buckets[0]["listed_quantity"]) == Decimal("1.5")
    assert Decimal(manual_buckets[1]["listed_quantity"]) == Decimal("6")
    assert manual_buckets[0]["drawing_nos"] == []

    again_response = _open(client, auth_headers)
    assert again_response.status_code == 200
    again = again_response.get_json()
    assert again["reason"] == "already_open"
    assert again["session"]["session_id"] == session_id
    assert again["session"]["opened_at"] == session["opened_at"]
    assert _count("shipyard_prewarehouse_drawing_count_sessions") == 1

    missing = _open(client, auth_headers, "DN-NOT-THERE")
    assert missing.status_code == 404
    assert missing.get_json()["error"] == "prewarehouse_delivery_note_not_found"
    empty = _notes(client, auth_headers, warehouse_id=2)
    assert empty["delivery_notes"] == [] and empty["total"] == 0


def test_pallet_partial_buckets_zero_duplicate_and_closed_session(
    client, auth_headers
):
    _import_rows(client, auth_headers, _mixed_rows(), filename="B163-pallet.xlsx")
    opened = _open_ok(client, auth_headers)
    session_id = opened["session"]["session_id"]
    legacy_before = _legacy_snapshot()

    first = _register(
        client,
        auth_headers,
        session_id,
        _pallet_payload(
            "P-1",
            "3",
            material_spec="规格甲",
            location="LOC-P1-A",
        ),
    )
    assert first.status_code == 201, first.get_json()
    body = first.get_json()
    assert body["reason"] == "registered"
    registration = body["registration"]
    assert registration["entry_mode"] == "PALLET"
    assert registration["ship_no"] == "H-A"
    assert registration["pallet_no"] == "P-1"
    assert registration["drawing_no"] is None and registration["item_name"] is None
    assert registration["reported_quantity"] == "3.0000"
    assert registration["recorded_by"] == "admin"
    assert registration["recorded_at"] is not None
    assert registration["label_photos"] == []
    assert len(registration["allocations"]) == 1
    allocation = registration["allocations"][0]
    assert set(allocation) == {
        "receipt_id",
        "target_kind",
        "pallet_no",
        "drawing_no",
        "item_name",
        "material_spec",
        "actual_quantity",
        "actual_storage_location",
    }
    assert allocation["target_kind"] == "PALLET"
    assert allocation["pallet_no"] == "P-1"
    assert allocation["material_spec"] == "规格甲"
    assert allocation["actual_quantity"] == "3.0000"
    assert allocation["actual_storage_location"] == "LOC-P1-A"

    updated = _detail(client, auth_headers, session_id)
    assert updated["session"]["bucket_total"] == 7
    assert updated["session"]["bucket_registered"] == 1
    assert updated["session"]["bucket_unregistered"] == 6
    p1 = _target(updated, "PALLET", "H-A", pallet_no="P-1")
    assert Decimal(p1["full_quantity"]) == Decimal("7.5")
    registered_bucket = _bucket(p1, "规格甲")
    assert registered_bucket["registered"] is True
    assert registered_bucket["receipt_id"] == allocation["receipt_id"]
    assert registered_bucket["registered_quantity"] == "3.0000"
    assert _bucket(p1, "规格乙")["registered"] is False
    assert _count("shipyard_prewarehouse_drawing_count_events") == 1
    assert _count("shipyard_prewarehouse_drawing_count_receipts") == 1
    assert _count("shipyard_prewarehouse_drawing_count_receipt_sources") == 1
    source = _sql_one(
        """
        SELECT line_kind, line_id::text, import_id::text, source_row_no,
               pallet_no, pallet_description, drawing_no, item_name, unit,
               listed_quantity::text, delivery_note_no
          FROM shipyard_prewarehouse_drawing_count_receipt_sources
         WHERE receipt_id = %s
        """,
        (allocation["receipt_id"],),
    )
    original = _sql_one(
        """
        SELECT i.item_id::text, i.import_id::text, i.source_row_no,
               g.pallet_no, i.pallet_description, i.drawing_no, i.item_name,
               i.unit, i.listed_quantity::text
          FROM shipyard_prewarehouse_items i
          JOIN shipyard_prewarehouse_pallet_groups g
            ON g.group_id = i.group_id
         WHERE i.item_name = '物资甲' AND g.pallet_no = 'P-1'
        """
    )
    assert source == (
        "PALLET_ITEM",
        original[0],
        original[1],
        original[2],
        original[3],
        original[4],
        original[5],
        original[6],
        original[7],
        original[8],
        "DN-B163",
    )

    remaining = _register(
        client,
        auth_headers,
        session_id,
        _pallet_payload(
            "P-1",
            "2.5",
            material_spec="规格乙",
            location="LOC-P1-B",
        ),
    )
    assert remaining.status_code == 201, remaining.get_json()
    duplicate = _register(
        client,
        auth_headers,
        session_id,
        _pallet_payload("P-1", "1", material_spec="规格乙"),
    )
    assert duplicate.status_code == 409
    assert duplicate.get_json()["error"] == (
        "prewarehouse_drawing_count_already_registered"
    )
    assert _count("shipyard_prewarehouse_drawing_count_events") == 2
    assert _count("shipyard_prewarehouse_drawing_count_receipts") == 2
    assert _count("shipyard_prewarehouse_drawing_count_receipt_sources") == 2

    zero = _register(
        client,
        auth_headers,
        session_id,
        _pallet_payload(
            "P-2",
            "0",
            material_spec="规格甲",
            location="LOC-P2-ZERO",
        ),
    )
    assert zero.status_code == 201, zero.get_json()
    zero_registration = zero.get_json()["registration"]
    assert zero_registration["reported_quantity"] == "0.0000"
    assert zero_registration["allocations"][0]["actual_quantity"] == "0.0000"
    p2 = _target(zero.get_json(), "PALLET", "H-A", pallet_no="P-2")
    assert _bucket(p2, "规格甲")["registered"] is True
    assert _bucket(p2, "规格甲")["registered_quantity"] == "0.0000"
    assert zero.get_json()["session"]["bucket_registered"] == 3

    closed = _close(client, auth_headers, session_id)
    assert closed.status_code == 200, closed.get_json()
    assert closed.get_json()["reason"] == "closed"
    assert closed.get_json()["session"]["status"] == "CLOSED"
    write_after_close = _register(
        client,
        auth_headers,
        session_id,
        _manual_payload("人工物", "1"),
    )
    assert write_after_close.status_code == 409
    assert write_after_close.get_json()["error"] == (
        "prewarehouse_drawing_count_session_closed"
    )
    reopen = _open(client, auth_headers)
    assert reopen.status_code == 409
    assert reopen.get_json()["error"] == (
        "prewarehouse_drawing_count_session_closed"
    )
    assert _count("shipyard_prewarehouse_drawing_count_events") == 3
    assert _count("shipyard_prewarehouse_drawing_count_receipts") == 3
    assert _count("shipyard_prewarehouse_drawing_count_receipt_sources") == 3
    audit = _sql_one(
        """
        SELECT COUNT(*)::int,
               MAX(CASE WHEN details ? 'event_id' THEN 1 ELSE 0 END)::int
          FROM audit_log
         WHERE action_type = 'SHIPYARD_PREWAREHOUSE_DRAWING_COUNT_REGISTERED'
        """
    )
    assert audit == (3, 1)
    assert _legacy_snapshot() == legacy_before


def test_snapshot_is_frozen_and_only_covers_registered_bucket(client, auth_headers):
    _import_rows(client, auth_headers, _mixed_rows(), filename="B163-snapshot.xlsx")
    opened = _open_ok(client, auth_headers)
    session_id = opened["session"]["session_id"]
    registered = _register(
        client,
        auth_headers,
        session_id,
        _pallet_payload(
            "P-1",
            "3",
            material_spec="规格甲",
            location="LOC-SNAP-A",
        ),
    )
    assert registered.status_code == 201, registered.get_json()
    receipt_id = registered.get_json()["registration"]["allocations"][0][
        "receipt_id"
    ]
    before_snapshot = _sql_all(
        """
        SELECT snapshot_id::text, line_kind, line_id::text, source_row_no,
               pallet_no, drawing_no, item_name, listed_quantity::text
          FROM shipyard_prewarehouse_drawing_count_receipt_sources
         WHERE receipt_id = %s
         ORDER BY source_row_no
        """,
        (receipt_id,),
    )
    assert len(before_snapshot) == 1
    assert before_snapshot[0][2] is not None
    assert _sql_one(
        """
        SELECT COUNT(*) FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'shipyard_prewarehouse_drawing_count_receipt_sources'
           AND column_name = 'actual_quantity'
        """
    )[0] == 0

    _sql_exec(
        """
        INSERT INTO shipyard_prewarehouse_items
            (group_id, import_id, source_row_no, drawing_no, item_name, unit,
             pallet_description, listed_quantity, delivery_note_no, raw_data)
        SELECT g.group_id, g.import_id, 99, 'D-LATE', '后到物资', '件',
               '规格甲', 8, 'DN-B163', '{}'::jsonb
          FROM shipyard_prewarehouse_pallet_groups g
         WHERE g.warehouse_id = 1 AND g.ship_no = 'H-A' AND g.pallet_no = 'P-1'
        """
    )
    after = _detail(client, auth_headers, session_id)
    p1 = _target(after, "PALLET", "H-A", pallet_no="P-1")
    bucket = _bucket(p1, "规格甲")
    assert Decimal(bucket["listed_quantity"]) == Decimal("13")
    assert bucket["registered"] is True
    assert bucket["receipt_id"] == receipt_id
    assert bucket["registered_quantity"] == "3.0000"
    assert _sql_all(
        """
        SELECT snapshot_id::text, line_kind, line_id::text, source_row_no,
               pallet_no, drawing_no, item_name, listed_quantity::text
          FROM shipyard_prewarehouse_drawing_count_receipt_sources
         WHERE receipt_id = %s
         ORDER BY source_row_no
        """,
        (receipt_id,),
    ) == before_snapshot
    # Unregistered buckets (and the later added row) are not copied into the
    # event's source snapshot.
    assert _count("shipyard_prewarehouse_drawing_count_receipt_sources") == 1


def test_drawing_candidates_pallet_buckets_cross_spec_and_no_pallet_drawing(
    client, auth_headers
):
    rows = [
        _row(
            送货单号="DN-DRAW-B163",
            ship_no="H-A",
            托盘号="P-A1",
            托盘描述="S1",
            图号="D-11",
            物资名称="物资甲",
            到货数量=2,
        ),
        _row(
            送货单号="DN-DRAW-B163",
            ship_no="H-A",
            托盘号="P-A1",
            托盘描述="S2",
            图号="D-99",
            物资名称="物资乙",
            到货数量=3,
        ),
        _row(
            送货单号="DN-DRAW-B163",
            ship_no="H-A",
            托盘号="P-A2",
            托盘描述="S1",
            图号="D-11",
            物资名称="物资甲",
            到货数量=4,
        ),
        _row(
            送货单号="DN-DRAW-B163",
            ship_no="H-A",
            托盘号="/",
            托盘描述="下游规格",
            图号="D-NOPAL",
            物资名称="图物资",
            到货数量=5,
        ),
        _row(
            送货单号="DN-DRAW-B163",
            ship_no="H-A",
            托盘号="P-OTHER",
            托盘描述="S1",
            图号="D-OTHER",
            物资名称="别托物资",
            到货数量=1,
        ),
    ]
    _import_rows(client, auth_headers, rows, filename="B163-drawing.xlsx")
    opened = _open_ok(client, auth_headers, "DN-DRAW-B163")
    session_id = opened["session"]["session_id"]
    assert not any(
        target["target_kind"] == "DRAWING" and target["drawing_no"] == "D-11"
        for target in opened["targets"]
    )
    p_a1 = _target(opened, "PALLET", "H-A", pallet_no="P-A1")
    assert _bucket(p_a1, "S1")["drawing_nos"] == ["D-11"]
    assert _bucket(p_a1, "S2")["drawing_nos"] == ["D-99"]

    candidates = [
        _allocation("DRAWING", "2", material_spec="S1", location="LOC-D")
    ]
    invalid_drawing = _register(
        client,
        auth_headers,
        session_id,
        {
            "entry_mode": "DRAWING",
            "ship_no": "H-A",
            "drawing_no": "D-11",
            "reported_quantity": "2",
            "allocations": candidates,
        },
    )
    assert invalid_drawing.status_code == 422
    assert invalid_drawing.get_json()["error"] == (
        "prewarehouse_drawing_count_registration_invalid"
    )
    wrong_pallet = _register(
        client,
        auth_headers,
        session_id,
        {
            "entry_mode": "DRAWING",
            "ship_no": "H-A",
            "drawing_no": "D-11",
            "reported_quantity": "1",
            "allocations": [
                _allocation(
                    "PALLET",
                    "1",
                    pallet_no="P-OTHER",
                    material_spec="S1",
                    location="LOC-OTHER",
                )
            ],
        },
    )
    assert wrong_pallet.status_code == 422
    wrong_spec = _register(
        client,
        auth_headers,
        session_id,
        {
            "entry_mode": "DRAWING",
            "ship_no": "H-A",
            "drawing_no": "D-11",
            "reported_quantity": "1",
            "allocations": [
                _allocation(
                    "PALLET",
                    "1",
                    pallet_no="P-A2",
                    material_spec="不存在",
                    location="LOC-D",
                )
            ],
        },
    )
    assert wrong_spec.status_code == 422
    mixed = _register(
        client,
        auth_headers,
        session_id,
        {
            "entry_mode": "DRAWING",
            "ship_no": "H-A",
            "drawing_no": "D-11",
            "reported_quantity": "2",
            "allocations": [
                _allocation(
                    "PALLET",
                    "1",
                    pallet_no="P-A1",
                    material_spec="S2",
                    location="LOC-D",
                ),
                _allocation(
                    "DRAWING",
                    "1",
                    material_spec="S2",
                    location="LOC-D",
                ),
            ],
        },
    )
    assert mixed.status_code == 422
    multi_pallet = _register(
        client,
        auth_headers,
        session_id,
        {
            "entry_mode": "PALLET",
            "ship_no": "H-A",
            "pallet_no": "P-A1",
            "reported_quantity": "3",
            "allocations": [
                _allocation(
                    "PALLET",
                    "1",
                    pallet_no="P-A1",
                    material_spec="S1",
                    location="LOC-D",
                ),
                _allocation(
                    "PALLET",
                    "2",
                    pallet_no="P-A2",
                    material_spec="S1",
                    location="LOC-D",
                ),
            ],
        },
    )
    assert multi_pallet.status_code == 422
    assert _count("shipyard_prewarehouse_drawing_count_events") == 0

    # DRAWING selection uses the candidate pallets, including another spec on
    # the same physical pallet (whole-pallet buckets).
    first = _register(
        client,
        auth_headers,
        session_id,
        {
            "entry_mode": "DRAWING",
            "ship_no": "H-A",
            "drawing_no": "D-11",
            "reported_quantity": "2",
            "allocations": [
                _allocation(
                    "PALLET",
                    "2",
                    pallet_no="P-A2",
                    material_spec="S1",
                    location="LOC-A2",
                )
            ],
        },
    )
    assert first.status_code == 201, first.get_json()
    first_registration = first.get_json()["registration"]
    assert first_registration["entry_mode"] == "DRAWING"
    assert first_registration["drawing_no"] == "D-11"
    assert first_registration["pallet_no"] is None
    assert first_registration["allocations"][0]["target_kind"] == "PALLET"
    assert first_registration["allocations"][0]["pallet_no"] == "P-A2"
    assert _bucket(
        _target(first.get_json(), "PALLET", "H-A", pallet_no="P-A2"), "S1"
    )["registered"] is True

    # P-A1's S2 bucket belongs to another drawing but is still part of this
    # selected pallet's whole-tray candidate set.
    second = _register(
        client,
        auth_headers,
        session_id,
        {
            "entry_mode": "DRAWING",
            "ship_no": "H-A",
            "drawing_no": "D-11",
            "reported_quantity": "3",
            "allocations": [
                _allocation(
                    "PALLET",
                    "3",
                    pallet_no="P-A1",
                    material_spec="S2",
                    location="LOC-A1-S2",
                )
            ],
        },
    )
    assert second.status_code == 201, second.get_json()
    third = _register(
        client,
        auth_headers,
        session_id,
        _pallet_payload(
            "P-A1",
            "2",
            material_spec="S1",
            location="LOC-A1-S1",
        ),
    )
    assert third.status_code == 201, third.get_json()
    assert _count("shipyard_prewarehouse_drawing_count_receipts") == 3
    duplicate = _register(
        client,
        auth_headers,
        session_id,
        _pallet_payload("P-A2", "1", material_spec="S1"),
    )
    assert duplicate.status_code == 409

    nopal = _register(
        client,
        auth_headers,
        session_id,
        _drawing_payload(
            drawing_no="D-NOPAL",
            qty="5",
            material_spec="下游规格",
            location="LOC-NOPAL",
        ),
    )
    assert nopal.status_code == 201, nopal.get_json()
    nopal_registration = nopal.get_json()["registration"]
    assert nopal_registration["entry_mode"] == "DRAWING"
    assert nopal_registration["allocations"][0]["target_kind"] == "DRAWING"
    assert nopal_registration["allocations"][0]["drawing_no"] == "D-NOPAL"
    target = _target(nopal.get_json(), "DRAWING", "H-A", drawing_no="D-NOPAL")
    assert _bucket(target, "下游规格")["registered"] is True


def test_manual_null_empty_spec_zero_and_validation_errors(client, auth_headers):
    rows = [
        _row(
            送货单号="DN-MAN-B163",
            ship_no="H-A",
            托盘号="/",
            托盘描述="",
            图号=None,
            物资名称="人工物",
            到货数量=6,
        ),
        _row(
            送货单号="DN-MAN-B163",
            ship_no="H-A",
            托盘号="/",
            托盘描述="",
            图号=None,
            物资名称="人工物",
            到货数量=1.5,
        ),
        _row(
            送货单号="DN-MAN-B163",
            ship_no="H-A",
            托盘号="/",
            托盘描述="规格M",
            图号=None,
            物资名称="人工物",
            到货数量=2,
        ),
        _row(
            送货单号="DN-MAN-B163",
            ship_no="H-A",
            托盘号="/",
            托盘描述=None,
            图号=None,
            物资名称="人工零",
            到货数量=1,
        ),
    ]
    _import_rows(client, auth_headers, rows, filename="B163-manual.xlsx")
    opened = _open_ok(client, auth_headers, "DN-MAN-B163")
    session_id = opened["session"]["session_id"]
    manual = _target(opened, "MANUAL", "H-A", item_name="人工物")
    assert [bucket["material_spec"] for bucket in manual["buckets"]] == [
        None,
        "规格M",
    ]
    assert Decimal(_bucket(manual, None)["listed_quantity"]) == Decimal("7.5")
    assert Decimal(_bucket(manual, "规格M")["listed_quantity"]) == Decimal("2")

    before_counts = (
        _count("shipyard_prewarehouse_drawing_count_events"),
        _count("shipyard_prewarehouse_drawing_count_receipts"),
        _count("shipyard_prewarehouse_drawing_count_receipt_sources"),
    )

    def assert_invalid(payload):
        response = _register(client, auth_headers, session_id, payload)
        assert response.status_code == 422, response.get_json()
        assert response.get_json()["error"] == (
            "prewarehouse_drawing_count_registration_invalid"
        )
        assert (
            _count("shipyard_prewarehouse_drawing_count_events"),
            _count("shipyard_prewarehouse_drawing_count_receipts"),
            _count("shipyard_prewarehouse_drawing_count_receipt_sources"),
        ) == before_counts

    mismatch = _manual_payload(
        "人工物",
        "4",
        allocations=[
            _allocation("MANUAL", "1", material_spec=None),
            _allocation("MANUAL", "2", material_spec="规格M"),
        ],
    )
    assert_invalid(mismatch)

    duplicate = _manual_payload(
        "人工物",
        "2",
        allocations=[
            _allocation("MANUAL", "1", material_spec=None, location="LOC-M-1"),
            _allocation("MANUAL", "1", material_spec="", location="LOC-M-2"),
        ],
    )
    assert_invalid(duplicate)

    unknown_field = _manual_payload("人工物", "1")
    unknown_field["group_kind"] = "MANUAL"
    assert_invalid(unknown_field)

    missing_spec_key = _manual_payload("人工物", "1")
    del missing_spec_key["allocations"][0]["material_spec"]
    assert_invalid(missing_spec_key)

    wrong_kind = _manual_payload("人工物", "1")
    wrong_kind["allocations"][0]["target_kind"] = "PALLET"
    wrong_kind["allocations"][0]["pallet_no"] = "P-1"
    assert_invalid(wrong_kind)

    bad_location = _manual_payload("人工物", "1")
    bad_location["allocations"][0]["actual_storage_location"] = "   "
    assert_invalid(bad_location)

    negative = _manual_payload("人工物", "-1")
    assert_invalid(negative)

    too_many_decimals = _manual_payload("人工物", "1.23456")
    assert_invalid(too_many_decimals)

    missing_ship = _manual_payload("人工物", "1")
    missing_ship["ship_no"] = ""
    assert_invalid(missing_ship)

    unknown_object = _manual_payload("不存在的人工物", "1")
    unknown_response = _register(client, auth_headers, session_id, unknown_object)
    assert unknown_response.status_code == 404
    assert unknown_response.get_json()["error"] == (
        "prewarehouse_drawing_group_not_found"
    )

    # SQL NULL and an empty/whitespace spec are the same bucket.
    registered = _register(
        client,
        auth_headers,
        session_id,
        _manual_payload(
            "人工物",
            "1",
            allocations=[
                _allocation("MANUAL", "1", material_spec="", location="LOC-M-NULL")
            ],
        ),
    )
    assert registered.status_code == 201, registered.get_json()
    null_bucket = _bucket(
        _target(registered.get_json(), "MANUAL", "H-A", item_name="人工物"), None
    )
    assert null_bucket["registered"] is True
    assert null_bucket["registered_quantity"] == "1.0000"

    second_spec = _register(
        client,
        auth_headers,
        session_id,
        _manual_payload("人工物", "5", material_spec="规格M", location="LOC-M-SPEC"),
    )
    assert second_spec.status_code == 201, second_spec.get_json()
    assert _bucket(
        _target(second_spec.get_json(), "MANUAL", "H-A", item_name="人工物"),
        "规格M",
    )["registered_quantity"] == "5.0000"
    zero = _register(
        client,
        auth_headers,
        session_id,
        _manual_payload(
            "人工零",
            "0",
            allocations=[
                _allocation(
                    "MANUAL",
                    "0",
                    material_spec=None,
                    location="LOC-M-ZERO",
                )
            ],
        ),
    )
    assert zero.status_code == 201, zero.get_json()
    assert zero.get_json()["registration"]["reported_quantity"] == "0.0000"
    zero_target = _target(zero.get_json(), "MANUAL", "H-A", item_name="人工零")
    assert _bucket(zero_target, None)["registered_quantity"] == "0.0000"
    assert _count("shipyard_prewarehouse_drawing_count_events") == 3
    assert _count("shipyard_prewarehouse_drawing_count_receipts") == 3


def test_notes_status_counts_order_and_pagination(client, auth_headers):
    rows = _mixed_rows("DN-B163-A") + [
        _row(
            送货单号="DN-B163-B",
            ship_no="H-Z",
            托盘号="P-Z",
            托盘描述="规格Z",
            图号="D-Z",
            物资名称="单行",
            到货数量=1,
        )
    ]
    _import_rows(client, auth_headers, rows, filename="B163-notes-page.xlsx")
    first_page = _notes(client, auth_headers, limit=1, offset=0)
    second_page = _notes(client, auth_headers, limit=1, offset=1)
    assert first_page["total"] == second_page["total"] == 2
    assert [item["delivery_note_no"] for item in first_page["delivery_notes"]] == [
        "DN-B163-A"
    ]
    assert [item["delivery_note_no"] for item in second_page["delivery_notes"]] == [
        "DN-B163-B"
    ]
    assert _notes(client, auth_headers, limit=10, offset=2)["delivery_notes"] == []

    opened = _open_ok(client, auth_headers, "DN-B163-A")
    session_id = opened["session"]["session_id"]
    listed = _notes(client, auth_headers)
    first = listed["delivery_notes"][0]
    assert first["status"] == "OPEN" and first["session_id"] == session_id
    assert first["bucket_registered"] == 0
    assert first["bucket_unregistered"] == 7
    registered = _register(client, auth_headers, session_id, _pallet_payload())
    assert registered.status_code == 201, registered.get_json()
    listed = _notes(client, auth_headers)
    first = listed["delivery_notes"][0]
    assert first["bucket_registered"] == 1 and first["bucket_unregistered"] == 6
    closed = _close(client, auth_headers, session_id)
    assert closed.status_code == 200
    listed = _notes(client, auth_headers)
    first = listed["delivery_notes"][0]
    assert first["status"] == "CLOSED" and first["closed_by"] == "admin"
    assert first["closed_at"] == closed.get_json()["session"]["closed_at"]
    other = listed["delivery_notes"][1]
    assert other["status"] == "NOT_STARTED" and other["session_id"] is None


def test_permissions_scope_not_found_and_query_validation(
    client, auth_headers, app
):
    _import_rows(client, auth_headers, _mixed_rows("DN-PERM-B163"), filename="B163-perm.xlsx")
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
    viewer = _create_role_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    opened = _open_ok(client, manager, "DN-PERM-B163")
    session_id = opened["session"]["session_id"]
    assert opened["session"]["opened_by"] != "admin"

    for kind, key, wrong in (
        ("PALLET", {"pallet_no": "P-NOT-EXIST"}, _pallet_payload("P-NOT-EXIST")),
        (
            "DRAWING",
            {"drawing_no": "D-NOT-EXIST"},
            _drawing_payload("D-NOT-EXIST"),
        ),
        ("MANUAL", {"item_name": "人工不存在"}, _manual_payload("人工不存在")),
    ):
        missing = _register(client, auth_headers, session_id, wrong)
        assert missing.status_code == 404, (kind, missing.get_json())
        assert missing.get_json()["error"] == (
            "prewarehouse_drawing_group_not_found"
        )

    registered = _register(client, receiver, session_id, _pallet_payload("P-1"))
    assert registered.status_code == 201, registered.get_json()
    closed = _close(client, manager, session_id)
    assert closed.status_code == 200
    assert closed.get_json()["session"]["closed_by"] != "admin"

    assert _notes(client, viewer)["total"] == 1
    assert _detail(client, viewer, session_id)["session"]["status"] == "CLOSED"
    viewer_write = _open(client, viewer, "DN-PERM-B163")
    assert viewer_write.status_code == 403
    assert viewer_write.get_json()["error"] == "role_forbidden"
    wrong_role = _create_role_user(
        client,
        auth_headers,
        role="USER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    for response in (
        _open(client, wrong_role, "DN-PERM-B163"),
        _register(client, wrong_role, session_id, _pallet_payload("P-2")),
        _close(client, wrong_role, session_id),
    ):
        assert response.status_code == 403
        assert response.get_json()["error"] == "role_forbidden"
    no_page = _create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=[],
        warehouse_ids=[1],
    )
    no_page_read = _notes_response(client, no_page)
    assert no_page_read.status_code == 403
    assert no_page_read.get_json()["error"] == "Permission denied"
    assert _open(client, no_page, "DN-PERM-B163").status_code == 403

    scoped_other = _create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=["inbound"],
        warehouse_ids=[2],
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
        _register(client, scoped_other, session_id, _pallet_payload("P-2")),
        _register(client, scoped_other, str(uuid.uuid4()), _pallet_payload("P-2")),
        _close(client, scoped_other, session_id),
        _close(client, scoped_other, str(uuid.uuid4())),
    ):
        assert response.status_code == 403 and response.get_json() == denied_body
    foreign_open = _open(client, scoped_other, "DN-PERM-B163")
    assert foreign_open.status_code == 403
    assert foreign_open.get_json() == denied_body

    admin_unknown = client.get(f"{SESSIONS_URL}/{uuid.uuid4()}", headers=auth_headers)
    assert admin_unknown.status_code == 404
    assert admin_unknown.get_json()["error"] == (
        "prewarehouse_drawing_count_session_not_found"
    )
    for response in (
        _register(client, auth_headers, str(uuid.uuid4()), _pallet_payload()),
        _close(client, auth_headers, str(uuid.uuid4())),
    ):
        assert response.status_code == 404
        assert response.get_json()["error"] == (
            "prewarehouse_drawing_count_session_not_found"
        )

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
        assert response.get_json()["error"] == (
            "prewarehouse_drawing_count_request_invalid"
        )
    bad_open = client.post(
        SESSIONS_URL,
        json={"warehouse_id": "1", "delivery_note_no": "DN-PERM-B163"},
        headers=auth_headers,
    )
    assert bad_open.status_code == 400
    assert bad_open.get_json()["error"] == (
        "prewarehouse_drawing_count_request_invalid"
    )


def test_registration_and_close_audit_failure_roll_back_everything(
    client, auth_headers, monkeypatch
):
    _import_rows(
        client, auth_headers, _mixed_rows("DN-AUDIT-B163"), filename="B163-audit.xlsx"
    )
    opened = _open_ok(client, auth_headers, "DN-AUDIT-B163")
    session_id = opened["session"]["session_id"]
    import services.shipyard.prewarehouse_drawing_count_service as service

    def fail_audit(*args, **kwargs):
        raise RuntimeError("B163 synthetic audit failure")

    monkeypatch.setattr(service, "write_audit_log", fail_audit)
    with pytest.raises(RuntimeError, match="B163 synthetic audit failure"):
        _register(client, auth_headers, session_id, _pallet_payload("P-1"))
    assert _count("shipyard_prewarehouse_drawing_count_events") == 0
    assert _count("shipyard_prewarehouse_drawing_count_receipts") == 0
    assert _count("shipyard_prewarehouse_drawing_count_receipt_sources") == 0
    detail = _detail(client, auth_headers, session_id)
    assert detail["registrations"] == []
    assert _bucket(_target(detail, "PALLET", "H-A", pallet_no="P-1"), "规格甲")[
        "registered"
    ] is False

    with pytest.raises(RuntimeError, match="B163 synthetic audit failure"):
        _close(client, auth_headers, session_id)
    detail = _detail(client, auth_headers, session_id)
    assert detail["session"]["status"] == "OPEN"
    assert _count(
        "shipyard_prewarehouse_drawing_count_sessions",
        "WHERE status = 'CLOSED'",
    ) == 0


def test_concurrent_open_and_duplicate_bucket_allow_one_result():
    token = str(uuid.uuid4())
    note = f"DN-B163-CONC-{token[:8]}"
    upload_name = f"B163-{token[:8]}.xlsx"
    content = b"B163-concurrency-fixture"
    import_id = None
    group_id = None
    session_id = None
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    cursor = connection.cursor()
    try:
        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_imports
                (warehouse_id, source_file_name, source_file_sha256,
                 source_file_size, source_file_bytes, source_sheet_name,
                 header_row_no, accepted_row_count, pallet_group_count,
                 item_count, imported_by)
            VALUES (1, %s, %s, %s, %s, '交货明细', 1, 1, 1, 1, 'admin')
            RETURNING import_id
            """,
            (
                upload_name,
                hashlib.sha256(content).hexdigest(),
                len(content),
                psycopg2.Binary(content),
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
                (group_id, import_id, source_row_no, drawing_no, item_name,
                 pallet_description, listed_quantity, delivery_note_no, raw_data)
            VALUES (%s, %s, 2, 'D-CONC', '并发物资', '并发规格', 10, %s, '{}'::jsonb)
            """,
            (group_id, import_id, note),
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
        session_id = open_results[0][0]["session"]["session_id"]

        payload = _pallet_payload(
            f"P-CONC-{token[:8]}",
            "7.5",
            ship=f"H-CONC-{token[:8]}",
            material_spec="并发规格",
            location="LOC-CONC",
        )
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
        assert _count("shipyard_prewarehouse_drawing_count_events") == 1
        assert _count("shipyard_prewarehouse_drawing_count_receipts") == 1
        assert _count("shipyard_prewarehouse_drawing_count_receipt_sources") == 1
    finally:
        cleanup = psycopg2.connect(os.environ["DATABASE_URL"])
        cleanup.autocommit = True
        cleanup_cursor = cleanup.cursor()
        try:
            if session_id is not None:
                cleanup_cursor.execute(
                    """
                    DELETE FROM shipyard_prewarehouse_drawing_count_event_label_photos
                     WHERE session_id = %s
                    """,
                    (session_id,),
                )
                cleanup_cursor.execute(
                    """
                    DELETE FROM shipyard_prewarehouse_drawing_count_receipt_sources
                     WHERE session_id = %s
                    """,
                    (session_id,),
                )
                cleanup_cursor.execute(
                    """
                    DELETE FROM shipyard_prewarehouse_drawing_count_receipts
                     WHERE session_id = %s
                    """,
                    (session_id,),
                )
                cleanup_cursor.execute(
                    """
                    DELETE FROM shipyard_prewarehouse_drawing_count_events
                     WHERE session_id = %s
                    """,
                    (session_id,),
                )
                cleanup_cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_drawing_count_sessions WHERE session_id = %s",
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


def _invalid_registration_rows():
    return [
        _row(
            送货单号="DN-INV-B164",
            ship_no="H-INV",
            托盘号="P-INV",
            托盘描述="规格甲",
            图号="D-INV",
            物资名称="物资甲",
            到货数量=5,
        ),
        _row(
            送货单号="DN-INV-B164",
            ship_no="H-INV",
            托盘号="P-INV",
            托盘描述="规格乙",
            图号="D-INV",
            物资名称="物资乙",
            到货数量=2,
        ),
        _row(
            送货单号="DN-INV-B164",
            ship_no="H-INV",
            托盘号="P-OTHER",
            托盘描述="规格丙",
            图号="D-OTHER",
            物资名称="物资丙",
            到货数量=4,
        ),
    ]


def _duplicate_invalid_bucket(payload):
    payload["allocations"].append(
        {
            **payload["allocations"][0],
            "actual_storage_location": "LOC-INV-2",
        }
    )
    payload["reported_quantity"] = "10"


def _select_drawing_then_non_candidate_pallet(payload):
    payload.pop("pallet_no")
    payload.update(entry_mode="DRAWING", drawing_no="D-INV")
    payload["allocations"][0]["pallet_no"] = "P-OTHER"


@pytest.mark.parametrize(
    ("mutate", "diagnostic", "field"),
    [
        pytest.param(
            lambda p: p.pop("entry_mode"),
            "INVALID_ENTRY_MODE",
            "entry_mode",
            id="entry_mode_missing",
        ),
        pytest.param(
            lambda p: p.update(entry_mode="BOX"),
            "INVALID_ENTRY_MODE",
            "entry_mode",
            id="entry_mode_non_string",
        ),
        pytest.param(
            lambda p: p.pop("ship_no"),
            "INVALID_SHIP_NO",
            "ship_no",
            id="ship_no_missing",
        ),
        pytest.param(
            lambda p: p.update(ship_no="   "),
            "INVALID_SHIP_NO",
            "ship_no",
            id="ship_no_blank",
        ),
        pytest.param(
            lambda p: p.update(ship_no=["H-INV"]),
            "INVALID_SHIP_NO",
            "ship_no",
            id="ship_no_wrong_shape_list",
        ),
        pytest.param(
            lambda p: p.pop("pallet_no"),
            "INVALID_PALLET_NO",
            "pallet_no",
            id="pallet_no_missing",
        ),
        pytest.param(
            lambda p: p.update(pallet_no="/"),
            "INVALID_PALLET_NO",
            "pallet_no",
            id="pallet_no_ascii_slash",
        ),
        pytest.param(
            lambda p: p.update(pallet_no="／"),
            "INVALID_PALLET_NO",
            "pallet_no",
            id="pallet_no_fullwidth_slash",
        ),
        pytest.param(
            lambda p: p.update(pallet_no=123),
            "INVALID_PALLET_NO",
            "pallet_no",
            id="pallet_no_wrong_shape_number",
        ),
        pytest.param(
            lambda p: p.update(drawing_no="D-INV"),
            "WRONG_KIND_FIELD",
            "drawing_no",
            id="pallet_with_drawing_no",
        ),
        pytest.param(
            lambda p: p.update(lines=[]),
            "UNKNOWN_FIELD",
            "lines",
            id="unknown_top_level_field",
        ),
        pytest.param(
            lambda p: p.pop("reported_quantity"),
            "INVALID_REPORTED_QUANTITY",
            "reported_quantity",
            id="reported_quantity_missing",
        ),
        pytest.param(
            lambda p: p.update(reported_quantity="abc"),
            "INVALID_REPORTED_QUANTITY",
            "reported_quantity",
            id="reported_quantity_not_numeric",
        ),
        pytest.param(
            lambda p: p.update(reported_quantity=True),
            "INVALID_REPORTED_QUANTITY",
            "reported_quantity",
            id="reported_quantity_bool",
        ),
        pytest.param(
            lambda p: p.update(reported_quantity=None),
            "INVALID_REPORTED_QUANTITY",
            "reported_quantity",
            id="reported_quantity_null",
        ),
        pytest.param(
            lambda p: p.update(reported_quantity=[]),
            "INVALID_REPORTED_QUANTITY",
            "reported_quantity",
            id="reported_quantity_array",
        ),
        pytest.param(
            lambda p: p.update(reported_quantity={}),
            "INVALID_REPORTED_QUANTITY",
            "reported_quantity",
            id="reported_quantity_object",
        ),
        pytest.param(
            lambda p: p.update(reported_quantity="NaN"),
            "INVALID_REPORTED_QUANTITY",
            "reported_quantity",
            id="reported_quantity_nan",
        ),
        pytest.param(
            lambda p: p.update(reported_quantity="Infinity"),
            "INVALID_REPORTED_QUANTITY",
            "reported_quantity",
            id="reported_quantity_infinity",
        ),
        pytest.param(
            lambda p: p.update(reported_quantity="-1"),
            "INVALID_REPORTED_QUANTITY",
            "reported_quantity",
            id="reported_quantity_negative",
        ),
        pytest.param(
            lambda p: p.update(reported_quantity="1.23456"),
            "INVALID_REPORTED_QUANTITY",
            "reported_quantity",
            id="reported_quantity_too_many_decimals",
        ),
        pytest.param(
            lambda p: p.update(reported_quantity="100000000000000"),
            "INVALID_REPORTED_QUANTITY",
            "reported_quantity",
            id="reported_quantity_over_numeric_upper_bound",
        ),
        pytest.param(
            lambda p: p.update(allocations=[]),
            "INVALID_ALLOCATIONS",
            "allocations",
            id="allocations_empty",
        ),
        pytest.param(
            lambda p: p.update(allocations=None),
            "INVALID_ALLOCATIONS",
            "allocations",
            id="allocations_null",
        ),
        pytest.param(
            lambda p: p.update(allocations={"target_kind": "PALLET"}),
            "INVALID_ALLOCATIONS",
            "allocations",
            id="allocations_wrong_shape_object",
        ),
        pytest.param(
            lambda p: p.update(allocations=["not-an-object"]),
            "INVALID_ALLOCATION",
            "allocations[0]",
            id="allocation_wrong_shape_string",
        ),
        pytest.param(
            lambda p: p["allocations"][0].update(unexpected="x"),
            "UNKNOWN_FIELD",
            "allocations[0].unexpected",
            id="unknown_allocation_field",
        ),
        pytest.param(
            lambda p: p["allocations"][0].pop("target_kind"),
            "INVALID_TARGET_KIND",
            "allocations[0].target_kind",
            id="target_kind_missing",
        ),
        pytest.param(
            lambda p: p["allocations"][0].update(target_kind="BOX"),
            "INVALID_TARGET_KIND",
            "allocations[0].target_kind",
            id="target_kind_unknown",
        ),
        pytest.param(
            lambda p: p["allocations"][0].update(target_kind="MANUAL"),
            "ALLOCATION_KIND_MISMATCH",
            "allocations[0].target_kind",
            id="allocation_kind_mismatch",
        ),
        pytest.param(
            lambda p: p["allocations"][0].pop("material_spec"),
            "INVALID_MATERIAL_SPEC",
            "allocations[0].material_spec",
            id="material_spec_key_missing",
        ),
        pytest.param(
            lambda p: p["allocations"][0].update(material_spec=["规格甲"]),
            "INVALID_MATERIAL_SPEC",
            "material_spec",
            id="material_spec_wrong_shape_array",
        ),
        pytest.param(
            lambda p: p["allocations"][0].update(material_spec="不存在规格"),
            "NOT_A_CANDIDATE",
            "allocations[0].material_spec",
            id="non_candidate_spec",
        ),
        pytest.param(
            lambda p: p["allocations"][0].pop("actual_quantity"),
            "INVALID_ACTUAL_QUANTITY",
            "allocations[0].actual_quantity",
            id="actual_quantity_key_missing",
        ),
        pytest.param(
            lambda p: p["allocations"][0].update(actual_quantity="abc"),
            "INVALID_ACTUAL_QUANTITY",
            "allocations[0].actual_quantity",
            id="actual_quantity_not_numeric",
        ),
        pytest.param(
            lambda p: p["allocations"][0].update(actual_quantity=True),
            "INVALID_ACTUAL_QUANTITY",
            "allocations[0].actual_quantity",
            id="actual_quantity_bool",
        ),
        pytest.param(
            lambda p: p["allocations"][0].update(actual_quantity=None),
            "INVALID_ACTUAL_QUANTITY",
            "allocations[0].actual_quantity",
            id="actual_quantity_null",
        ),
        pytest.param(
            lambda p: p["allocations"][0].update(actual_quantity=[]),
            "INVALID_ACTUAL_QUANTITY",
            "allocations[0].actual_quantity",
            id="actual_quantity_array",
        ),
        pytest.param(
            lambda p: p["allocations"][0].update(actual_quantity={}),
            "INVALID_ACTUAL_QUANTITY",
            "allocations[0].actual_quantity",
            id="actual_quantity_object",
        ),
        pytest.param(
            lambda p: p["allocations"][0].update(actual_quantity="NaN"),
            "INVALID_ACTUAL_QUANTITY",
            "allocations[0].actual_quantity",
            id="actual_quantity_nan",
        ),
        pytest.param(
            lambda p: p["allocations"][0].update(actual_quantity="Infinity"),
            "INVALID_ACTUAL_QUANTITY",
            "allocations[0].actual_quantity",
            id="actual_quantity_infinity",
        ),
        pytest.param(
            lambda p: p["allocations"][0].update(actual_quantity="-1"),
            "INVALID_ACTUAL_QUANTITY",
            "allocations[0].actual_quantity",
            id="actual_quantity_negative",
        ),
        pytest.param(
            lambda p: p["allocations"][0].update(actual_quantity="1.00001"),
            "INVALID_ACTUAL_QUANTITY",
            "allocations[0].actual_quantity",
            id="actual_quantity_too_many_decimals",
        ),
        pytest.param(
            lambda p: p["allocations"][0].update(
                actual_quantity="100000000000000"
            ),
            "INVALID_ACTUAL_QUANTITY",
            "allocations[0].actual_quantity",
            id="actual_quantity_over_numeric_upper_bound",
        ),
        pytest.param(
            lambda p: p["allocations"][0].pop("actual_storage_location"),
            "INVALID_ACTUAL_STORAGE_LOCATION",
            "actual_storage_location",
            id="storage_location_key_missing",
        ),
        pytest.param(
            lambda p: p["allocations"][0].update(
                actual_storage_location="   "
            ),
            "INVALID_ACTUAL_STORAGE_LOCATION",
            "actual_storage_location",
            id="storage_location_blank",
        ),
        pytest.param(
            lambda p: p["allocations"][0].update(
                actual_storage_location="x" * 256
            ),
            "INVALID_ACTUAL_STORAGE_LOCATION",
            "actual_storage_location",
            id="storage_location_too_long",
        ),
        pytest.param(
            lambda p: p["allocations"][0].update(
                actual_storage_location="A\x00B"
            ),
            "INVALID_ACTUAL_STORAGE_LOCATION",
            "actual_storage_location",
            id="storage_location_nul",
        ),
        pytest.param(
            lambda p: p["allocations"][0].update(
                actual_storage_location=["LOC-INV"]
            ),
            "INVALID_ACTUAL_STORAGE_LOCATION",
            "actual_storage_location",
            id="storage_location_wrong_shape_array",
        ),
        pytest.param(
            lambda p: p.update(label_photo_ids="not-a-list"),
            "INVALID_LABEL_PHOTO_IDS",
            "label_photo_ids",
            id="label_photo_ids_wrong_shape",
        ),
        pytest.param(
            lambda p: p.update(label_photo_ids=["not-a-uuid"]),
            "INVALID_LABEL_PHOTO_ID",
            "label_photo_ids[0]",
            id="label_photo_id_not_uuid",
        ),
        pytest.param(
            lambda p: p["allocations"][0].update(pallet_no="/"),
            "INVALID_PALLET_NO",
            "allocations[0].pallet_no",
            id="allocation_pallet_no_slash",
        ),
        pytest.param(
            lambda p: p["allocations"][0].update(pallet_no="P-OTHER"),
            "PALLET_SELECTION_MISMATCH",
            "allocations[0].pallet_no",
            id="pallet_allocation_not_selected_pallet",
        ),
        pytest.param(
            _select_drawing_then_non_candidate_pallet,
            "NOT_A_CANDIDATE",
            "allocations[0].pallet_no",
            id="non_candidate_pallet_for_selected_drawing",
        ),
        pytest.param(
            _duplicate_invalid_bucket,
            "DUPLICATE_BUCKET",
            "allocations[1]",
            id="duplicate_bucket",
        ),
        pytest.param(
            lambda p: p.update(reported_quantity="6"),
            "REPORTED_QUANTITY_MISMATCH",
            "reported_quantity",
            id="reported_quantity_not_equal_allocation_sum",
        ),
    ],
)
def test_registration_invalid_matrix_is_422_and_writes_nothing(
    client, auth_headers, mutate, diagnostic, field
):
    _import_rows(
        client,
        auth_headers,
        _invalid_registration_rows(),
        filename="B164-invalid-matrix.xlsx",
    )
    session_id = _open_ok(client, auth_headers, "DN-INV-B164")["session"][
        "session_id"
    ]
    payload = _pallet_payload(
        "P-INV",
        "5",
        ship="H-INV",
        material_spec="规格甲",
        location="LOC-INV",
    )
    mutate(payload)

    write_counts = (
        _count("shipyard_prewarehouse_drawing_count_events"),
        _count("shipyard_prewarehouse_drawing_count_receipts"),
        _count("shipyard_prewarehouse_drawing_count_receipt_sources"),
        _count(
            "audit_log",
            "WHERE action_type = "
            "'SHIPYARD_PREWAREHOUSE_DRAWING_COUNT_REGISTERED'",
        ),
    )

    response = _register(client, auth_headers, session_id, payload)
    assert response.status_code == 422, (
        diagnostic,
        field,
        response.get_json(),
    )
    body = response.get_json()
    assert body["error"] == "prewarehouse_drawing_count_registration_invalid"
    assert any(
        item.get("code") == diagnostic and item.get("field") == field
        for item in body.get("diagnostics", [])
    ), (diagnostic, field, body.get("diagnostics"))

    assert (
        _count("shipyard_prewarehouse_drawing_count_events"),
        _count("shipyard_prewarehouse_drawing_count_receipts"),
        _count("shipyard_prewarehouse_drawing_count_receipt_sources"),
        _count(
            "audit_log",
            "WHERE action_type = "
            "'SHIPYARD_PREWAREHOUSE_DRAWING_COUNT_REGISTERED'",
        ),
    ) == write_counts

"""B140: automatic prewarehouse receipt difference exceptions and reads."""

from __future__ import annotations

import os
import uuid
from io import BytesIO
from pathlib import Path

import psycopg2
import pytest
from openpyxl import Workbook

from constants import ACTION_SHIPYARD_PREWAREHOUSE_RECEIPT_RECORDED
from db_test_context import get_raw_connection

IMPORT_URL = "/api/shipyard/prewarehouse/imports"
GROUPS_URL = "/api/shipyard/prewarehouse/pallet-groups"
EXCEPTIONS_URL = "/api/shipyard/prewarehouse/exceptions"
BASE_HEADERS = ["工程号（船号）", "托盘号", "物资名称", "图号", "单位", "到货数量"]
MIGRATION_PATHS = (
    Path(__file__).resolve().parents[3]
    / "db"
    / "migrations"
    / "114_shipyard_prewarehouse_core.sql",
    Path(__file__).resolve().parents[3]
    / "db"
    / "migrations"
    / "115_shipyard_prewarehouse_receipts.sql",
    Path(__file__).resolve().parents[3]
    / "db"
    / "migrations"
    / "116_shipyard_prewarehouse_actual_location.sql",
    Path(__file__).resolve().parents[3]
    / "db"
    / "migrations"
    / "117_shipyard_prewarehouse_exceptions.sql",
    Path(__file__).resolve().parents[3]
    / "db"
    / "migrations"
    / "118_shipyard_prewarehouse_pools.sql",
    Path(__file__).resolve().parents[3]
    / "db"
    / "migrations"
    / "122_shipyard_prewarehouse_item_description.sql",
)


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


def _xlsx(rows):
    workbook = Workbook()
    worksheet = workbook.active
    worksheet.title = "交货明细"
    worksheet.append(BASE_HEADERS)
    for row_index, row in enumerate(rows, start=2):
        for column, value in enumerate(row, start=1):
            if isinstance(value, str) and value.startswith("="):
                raise AssertionError("B140 test data must not use formulas")
            worksheet.cell(row=row_index, column=column, value=value)
    stream = BytesIO()
    workbook.save(stream)
    workbook.close()
    return stream.getvalue()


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


def _upload(client, headers, rows, *, warehouse_id=1, filename):
    return client.post(
        IMPORT_URL,
        data={
            "warehouse_id": str(warehouse_id),
            "file": (BytesIO(_xlsx(rows)), filename),
        },
        headers=headers,
        content_type="multipart/form-data",
    )


def _listed_groups(client, headers, *, warehouse_id=1):
    response = client.get(
        GROUPS_URL,
        query_string={"warehouse_id": warehouse_id},
        headers=headers,
    )
    assert response.status_code == 200, response.get_json()
    return {
        group["pallet_no"]: group
        for group in response.get_json()["pallet_groups"]
    }


def _import_groups(client, headers, rows, *, warehouse_id=1, filename):
    response = _upload(
        client,
        headers,
        rows,
        warehouse_id=warehouse_id,
        filename=filename,
    )
    assert response.status_code == 201, response.get_json()
    return _listed_groups(client, headers, warehouse_id=warehouse_id)


def _detail(client, headers, group_id):
    response = client.get(f"{GROUPS_URL}/{group_id}", headers=headers)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _receipt_body(detail, actuals, *, location="B140-A-01"):
    return {
        "actual_storage_location": location,
        "items": [
            {
                "item_id": item["item_id"],
                "actual_quantity": actual,
            }
            for item, actual in zip(detail["items"], actuals)
        ],
    }


def _post_receipt(client, headers, group_id, payload):
    return client.post(
        f"{GROUPS_URL}/{group_id}/receipts",
        json=payload,
        headers=headers,
    )


def _receive(client, headers, group_id, actuals, **kwargs):
    before = _detail(client, headers, group_id)
    response = _post_receipt(
        client,
        headers,
        group_id,
        _receipt_body(before, actuals, **kwargs),
    )
    assert response.status_code == 201, response.get_json()
    return response.get_json()


def _exceptions(client, headers, **query):
    query.setdefault("warehouse_id", 1)
    response = client.get(
        EXCEPTIONS_URL,
        query_string=query,
        headers=headers,
    )
    assert response.status_code == 200, response.get_json()
    return response.get_json()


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
    username = f"prewarehouse-b140-{token}"
    password = f"B140-{token}-Zz1!"
    created = client.post(
        "/api/admin/users",
        json={
            "username": username,
            "password": password,
            "full_name": f"B140 {role} exception reader",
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


def _row(ship_no, pallet_no, name, drawing_no, unit, quantity):
    return [ship_no, pallet_no, name, drawing_no, unit, quantity]


def test_migration_117_has_signed_difference_constraints_and_source_links():
    columns = {
        row[0]: row[1:]
        for row in _sql_all(
            """
            SELECT column_name, data_type, is_nullable, column_default
              FROM information_schema.columns
             WHERE table_schema = 'public'
               AND table_name = 'shipyard_prewarehouse_exceptions'
            """
        )
    }
    assert set(columns) == {
        "exception_id",
        "warehouse_id",
        "group_id",
        "item_id",
        "receipt_id",
        "exception_type",
        "listed_quantity",
        "actual_quantity",
        "difference_quantity",
        "status",
        "created_at",
        "created_by",
    }
    assert columns["exception_id"][0] == "uuid"
    assert columns["group_id"][0] == "uuid"
    assert columns["item_id"][0] == "uuid"
    assert columns["receipt_id"][0] == "uuid"
    assert columns["listed_quantity"][0] == "numeric"
    assert columns["actual_quantity"][0] == "numeric"
    assert columns["difference_quantity"][0] == "numeric"
    assert columns["status"][1] == "NO"
    assert "'OPEN'" in (columns["status"][2] or "")
    assert columns["created_at"][1] == "NO"
    assert "now()" in (columns["created_at"][2] or "").lower()
    assert columns["created_by"][1] == "NO"

    unique_constraints = _sql_all(
        """
        SELECT conname, pg_get_constraintdef(oid)
          FROM pg_constraint
         WHERE conrelid = 'shipyard_prewarehouse_exceptions'::regclass
           AND contype = 'u'
        """
    )
    assert unique_constraints == [
        ("uq_shipyard_prewarehouse_exception_item", "UNIQUE (item_id)")
    ]

    checks = {
        row[0]: row[1]
        for row in _sql_all(
            """
            SELECT conname, pg_get_constraintdef(oid)
              FROM pg_constraint
             WHERE conrelid = 'shipyard_prewarehouse_exceptions'::regclass
               AND contype = 'c'
            """
        )
    }
    assert "SHORTAGE" in checks["ck_shipyard_prewarehouse_exception_type"]
    assert "OVER" in checks["ck_shipyard_prewarehouse_exception_type"]
    status_check = checks["ck_shipyard_prewarehouse_exception_status"]
    assert "status" in status_check and "'OPEN'" in status_check
    assert (
        "difference_quantity = (listed_quantity - actual_quantity)"
        in checks["ck_shipyard_prewarehouse_exception_difference"]
    )
    sign = checks["ck_shipyard_prewarehouse_exception_sign"]
    assert "listed_quantity > actual_quantity" in sign
    assert "listed_quantity < actual_quantity" in sign
    assert "difference_quantity >" in sign
    assert "difference_quantity <" in sign
    quantities_check = checks["ck_shipyard_prewarehouse_exception_quantities"]
    assert "listed_quantity >" in quantities_check
    assert "actual_quantity >=" in quantities_check

    foreign_keys = {
        row[0]: row[1]
        for row in _sql_all(
            """
            SELECT conname, pg_get_constraintdef(oid)
              FROM pg_constraint
             WHERE conrelid = 'shipyard_prewarehouse_exceptions'::regclass
               AND contype = 'f'
            """
        )
    }
    assert "FOREIGN KEY (group_id, warehouse_id)" in foreign_keys[
        "fk_shipyard_prewarehouse_exception_group_warehouse"
    ]
    assert "shipyard_prewarehouse_pallet_groups(group_id, warehouse_id)" in (
        foreign_keys["fk_shipyard_prewarehouse_exception_group_warehouse"]
    )
    assert "FOREIGN KEY (item_id, group_id)" in foreign_keys[
        "fk_shipyard_prewarehouse_exception_item_group"
    ]
    assert "shipyard_prewarehouse_items(item_id, group_id)" in foreign_keys[
        "fk_shipyard_prewarehouse_exception_item_group"
    ]
    assert "FOREIGN KEY (receipt_id, group_id, warehouse_id)" in foreign_keys[
        "fk_shipyard_prewarehouse_exception_receipt"
    ]
    assert (
        "shipyard_prewarehouse_receipts(receipt_id, group_id, warehouse_id)"
        in foreign_keys["fk_shipyard_prewarehouse_exception_receipt"]
    )

    index_names = {
        row[0]
        for row in _sql_all(
            """
            SELECT indexname
              FROM pg_indexes
             WHERE schemaname = 'public'
               AND tablename = 'shipyard_prewarehouse_exceptions'
            """
        )
    }
    assert {
        "ix_shipyard_prewarehouse_exception_warehouse_created",
        "ix_shipyard_prewarehouse_exception_type_created",
        "ix_shipyard_prewarehouse_exception_group_created",
    } <= index_names


def test_receipt_creates_per_item_exceptions_without_netting(
    client, auth_headers
):
    rows = [
        _row("H-B140-DIFF", "P-B140-DIFF", "短收物资", "D-01", "件", 10),
        _row("H-B140-DIFF", "P-B140-DIFF", "超收物资", "D-02", "套", 8),
        _row("H-B140-DIFF", "P-B140-DIFF", "相等物资", "D-03", "米", 5),
    ]
    group = _import_groups(
        client,
        auth_headers,
        rows,
        filename="B140逐行差异.xlsx",
    )["P-B140-DIFF"]
    group_id = group["group_id"]
    recorded = _receive(
        client,
        auth_headers,
        group_id,
        ["8.0000", "10.0000", "5.0000"],
    )
    receipt = recorded["receipt"]
    items_by_name = {item["item_name"]: item for item in recorded["items"]}
    assert items_by_name["短收物资"]["difference_quantity"] == "2.0000"
    assert items_by_name["超收物资"]["difference_quantity"] == "-2.0000"
    assert items_by_name["相等物资"]["difference_quantity"] == "0.0000"
    assert recorded["pallet_group"]["difference_quantity_total"] == "0.0000"
    assert recorded["pallet_group"]["actual_quantity_total"] == "23.0000"
    assert recorded["pallet_group"]["inventory_quantity_total"] == "23.0000"

    body = _exceptions(client, auth_headers, group_id=group_id)
    assert body["total"] == 2
    assert body["limit"] == 50
    assert body["offset"] == 0
    assert len(body["exceptions"]) == 2
    by_name = {entry["item_name"]: entry for entry in body["exceptions"]}
    assert set(by_name) == {"短收物资", "超收物资"}

    shortage = by_name["短收物资"]
    assert shortage["warehouse_id"] == 1
    assert shortage["exception_type"] == "SHORTAGE"
    assert shortage["status"] == "OPEN"
    assert shortage["group_id"] == group_id
    assert shortage["item_id"] == items_by_name["短收物资"]["item_id"]
    assert shortage["receipt_id"] == receipt["receipt_id"]
    assert shortage["ship_no"] == "H-B140-DIFF"
    assert shortage["pallet_no"] == "P-B140-DIFF"
    assert shortage["drawing_no"] == "D-01"
    assert shortage["unit"] == "件"
    assert shortage["listed_quantity"] == "10.0000"
    assert shortage["actual_quantity"] == "8.0000"
    assert shortage["difference_quantity"] == "2.0000"
    assert shortage["created_by"] == "admin"
    assert shortage["created_at"] == receipt["received_at"]
    uuid.UUID(shortage["exception_id"])

    over = by_name["超收物资"]
    assert over["exception_type"] == "OVER"
    assert over["status"] == "OPEN"
    assert over["listed_quantity"] == "8.0000"
    assert over["actual_quantity"] == "10.0000"
    assert over["difference_quantity"] == "-2.0000"
    assert over["drawing_no"] == "D-02"
    assert over["unit"] == "套"
    assert over["created_at"] == receipt["received_at"]

    assert _sql_one(
        """
        SELECT COUNT(*)
          FROM shipyard_prewarehouse_exceptions
         WHERE item_id = %s
        """,
        (items_by_name["相等物资"]["item_id"],),
    )[0] == 0
    audit = _sql_one(
        """
        SELECT details
          FROM audit_log
         WHERE action_type = %s
           AND details->>'receipt_id' = %s
        """,
        (ACTION_SHIPYARD_PREWAREHOUSE_RECEIPT_RECORDED, receipt["receipt_id"]),
    )
    assert audit is not None
    assert audit[0]["shortage_exception_count"] == 1
    assert audit[0]["over_exception_count"] == 1


def test_zero_and_decimal_actuals_are_compared_with_decimal_not_truthiness(
    client, auth_headers
):
    rows = [
        _row("H-B140-DEC", "P-B140-DEC", "零实收物资", "D-10", "件", 3),
        _row("H-B140-DEC", "P-B140-DEC", "小数超收物资", "D-11", "米", 0.75),
        _row("H-B140-DEC", "P-B140-DEC", "小数相等物资", "D-12", "米", 2.5),
    ]
    group_id = _import_groups(
        client,
        auth_headers,
        rows,
        filename="B140零与小数.xlsx",
    )["P-B140-DEC"]["group_id"]
    _receive(client, auth_headers, group_id, ["0", "1.25", "2.5000"])
    body = _exceptions(client, auth_headers, group_id=group_id)
    assert body["total"] == 2
    by_name = {entry["item_name"]: entry for entry in body["exceptions"]}
    assert by_name["零实收物资"]["exception_type"] == "SHORTAGE"
    assert by_name["零实收物资"]["difference_quantity"] == "3.0000"
    assert by_name["零实收物资"]["actual_quantity"] == "0.0000"
    assert by_name["小数超收物资"]["exception_type"] == "OVER"
    assert by_name["小数超收物资"]["listed_quantity"] == "0.7500"
    assert by_name["小数超收物资"]["actual_quantity"] == "1.2500"
    assert by_name["小数超收物资"]["difference_quantity"] == "-0.5000"
    assert "小数相等物资" not in by_name


def test_only_the_receipted_group_gets_exceptions(client, auth_headers):
    rows = [
        _row("H-B140-ONLY", "P-B140-ONLY-A", "已实收差异物资", "D-20", "件", 6),
        _row("H-B140-ONLY", "P-B140-ONLY-B", "未实收物资", "D-21", "件", 9),
    ]
    groups = _import_groups(
        client,
        auth_headers,
        rows,
        filename="B140仅实收组.xlsx",
    )
    assert _exceptions(client, auth_headers)["total"] == 0
    a_id = groups["P-B140-ONLY-A"]["group_id"]
    b_id = groups["P-B140-ONLY-B"]["group_id"]
    _receive(client, auth_headers, a_id, ["4"])
    assert _sql_one(
        "SELECT COUNT(*) FROM shipyard_prewarehouse_exceptions"
    )[0] == 1
    body = _exceptions(client, auth_headers)
    assert body["total"] == 1
    assert body["exceptions"][0]["group_id"] == a_id
    assert _exceptions(
        client, auth_headers, group_id=b_id
    ) == {
        "exceptions": [],
        "total": 0,
        "limit": 50,
        "offset": 0,
    }
    assert _sql_one(
        """
        SELECT COUNT(*)
          FROM shipyard_prewarehouse_exceptions
         WHERE group_id = %s
        """,
        (b_id,),
    )[0] == 0


def test_second_receipt_409_keeps_the_original_exceptions(
    client, auth_headers
):
    rows = [
        _row("H-B140-AGAIN", "P-B140-AGAIN", "重复短收", "D-30", "件", 10),
        _row("H-B140-AGAIN", "P-B140-AGAIN", "重复超收", "D-31", "件", 5),
    ]
    group_id = _import_groups(
        client,
        auth_headers,
        rows,
        filename="B140重复实收.xlsx",
    )["P-B140-AGAIN"]["group_id"]
    recorded = _receive(client, auth_headers, group_id, ["8", "7"])
    original = _exceptions(client, auth_headers, group_id=group_id)
    assert original["total"] == 2
    original_ids = {entry["exception_id"] for entry in original["exceptions"]}

    before = _detail(client, auth_headers, group_id)
    second = _post_receipt(
        client,
        auth_headers,
        group_id,
        _receipt_body(
            before,
            ["1", "99"],
            location="B140-OTHER-LOCATION",
        ),
    )
    assert second.status_code == 409, second.get_json()
    assert second.get_json()["error"] == "prewarehouse_receipt_already_recorded"
    assert second.get_json()["receipt_id"] == recorded["receipt"]["receipt_id"]

    after = _exceptions(client, auth_headers, group_id=group_id)
    assert after == original
    assert {entry["exception_id"] for entry in after["exceptions"]} == original_ids
    assert _sql_one(
        "SELECT COUNT(*) FROM shipyard_prewarehouse_exceptions WHERE group_id = %s",
        (group_id,),
    )[0] == 2
    assert _sql_one(
        """
        SELECT actual_storage_location
          FROM shipyard_prewarehouse_receipts
         WHERE group_id = %s
        """,
        (group_id,),
    )[0] == "B140-A-01"
    stored_actuals = _sql_all(
        """
        SELECT actual_quantity::text
          FROM shipyard_prewarehouse_items
         WHERE group_id = %s
         ORDER BY source_row_no
        """,
        (group_id,),
    )
    assert stored_actuals == [("8.0000",), ("7.0000",)]


def test_exception_insert_failure_rolls_back_receipt_actual_and_audit(
    client, auth_headers
):
    group_id = _import_groups(
        client,
        auth_headers,
        [_row("H-B140-ROLLBACK", "P-B140-ROLLBACK", "回滚物资", "D-40", "件", 10)],
        filename="B140异常插入失败回滚.xlsx",
    )["P-B140-ROLLBACK"]["group_id"]
    before = _detail(client, auth_headers, group_id)

    _sql_exec(
        """
        CREATE OR REPLACE FUNCTION test_b140_fail_exception_insert()
        RETURNS trigger
        LANGUAGE plpgsql
        AS $$
        BEGIN
            RAISE EXCEPTION 'B140 synthetic exception insert failure';
        END;
        $$
        """
    )
    _sql_exec(
        """
        DROP TRIGGER IF EXISTS test_b140_fail_exception_insert
            ON shipyard_prewarehouse_exceptions
        """
    )
    _sql_exec(
        """
        CREATE TRIGGER test_b140_fail_exception_insert
            BEFORE INSERT ON shipyard_prewarehouse_exceptions
            FOR EACH ROW
            EXECUTE FUNCTION test_b140_fail_exception_insert()
        """
    )
    try:
        response = _post_receipt(
            client,
            auth_headers,
            group_id,
            _receipt_body(before, ["4"]),
        )
        assert response.status_code == 503, response.get_json()
        assert response.get_json() == {"error": "shipyard_database_unavailable"}
    finally:
        _sql_exec(
            """
            DROP TRIGGER IF EXISTS test_b140_fail_exception_insert
                ON shipyard_prewarehouse_exceptions
            """
        )
        _sql_exec(
            "DROP FUNCTION IF EXISTS test_b140_fail_exception_insert()"
        )

    assert _sql_one(
        "SELECT COUNT(*) FROM shipyard_prewarehouse_receipts WHERE group_id = %s",
        (group_id,),
    )[0] == 0
    assert _sql_one(
        "SELECT COUNT(*) FROM shipyard_prewarehouse_exceptions WHERE group_id = %s",
        (group_id,),
    )[0] == 0
    assert _sql_one(
        """
        SELECT actual_quantity IS NULL
          FROM shipyard_prewarehouse_items
         WHERE group_id = %s
        """,
        (group_id,),
    )[0] is True
    assert _sql_one(
        """
        SELECT COUNT(*)
          FROM audit_log
         WHERE action_type = %s
           AND details->>'group_id' = %s
        """,
        (ACTION_SHIPYARD_PREWAREHOUSE_RECEIPT_RECORDED, group_id),
    )[0] == 0
    assert _detail(client, auth_headers, group_id)["receipt"] is None


def test_list_filters_pagination_totals_and_stable_order(client, auth_headers):
    a_rows = [
        _row("H-B140-LIST-A", "P-B140-LIST-A", "A短收一", "LA-01", "件", 10),
        _row("H-B140-LIST-A", "P-B140-LIST-A", "A超收一", "LA-02", "件", 8),
        _row("H-B140-LIST-A", "P-B140-LIST-A", "A短收二", "LA-03", "件", 5),
    ]
    b_rows = [
        _row("H-B140-LIST-B", "P-B140-LIST-B", "B短收一", "LB-01", "件", 9),
        _row("H-B140-LIST-B", "P-B140-LIST-B", "B超收一", "LB-02", "件", 4),
    ]
    a_id = _import_groups(
        client, auth_headers, a_rows, filename="B140列表A.xlsx"
    )["P-B140-LIST-A"]["group_id"]
    b_id = _import_groups(
        client, auth_headers, b_rows, filename="B140列表B.xlsx"
    )["P-B140-LIST-B"]["group_id"]
    _receive(client, auth_headers, a_id, ["8", "10", "3"])
    _receive(client, auth_headers, b_id, ["7", "6"])

    all_rows = _exceptions(client, auth_headers)
    assert all_rows["total"] == 5
    assert all_rows["limit"] == 50
    assert all_rows["offset"] == 0
    expected_ids = [
        row[0]
        for row in _sql_all(
            """
            SELECT exception_id::text
              FROM shipyard_prewarehouse_exceptions
             WHERE warehouse_id = 1
             ORDER BY created_at DESC, exception_id
            """
        )
    ]
    assert [row["exception_id"] for row in all_rows["exceptions"]] == expected_ids
    assert len(set(expected_ids)) == 5

    first_page = _exceptions(client, auth_headers, limit=2, offset=0)
    second_page = _exceptions(client, auth_headers, limit=2, offset=2)
    last_page = _exceptions(client, auth_headers, limit=2, offset=4)
    beyond = _exceptions(client, auth_headers, limit=2, offset=99)
    for page in (first_page, second_page, last_page, beyond):
        assert page["total"] == 5
        assert page["limit"] == 2
    assert [row["exception_id"] for row in first_page["exceptions"]] == expected_ids[:2]
    assert [row["exception_id"] for row in second_page["exceptions"]] == expected_ids[2:4]
    assert [row["exception_id"] for row in last_page["exceptions"]] == expected_ids[4:]
    assert beyond["offset"] == 99
    assert beyond["exceptions"] == []

    shortage = _exceptions(client, auth_headers, exception_type="SHORTAGE")
    assert shortage["total"] == 3
    assert {row["exception_type"] for row in shortage["exceptions"]} == {"SHORTAGE"}
    over = _exceptions(client, auth_headers, exception_type="over")
    assert over["total"] == 2
    assert {row["exception_type"] for row in over["exceptions"]} == {"OVER"}
    open_rows = _exceptions(client, auth_headers, status="open")
    assert open_rows["total"] == 5
    assert {row["status"] for row in open_rows["exceptions"]} == {"OPEN"}
    a_rows = _exceptions(client, auth_headers, group_id=a_id)
    assert a_rows["total"] == 3
    assert {row["group_id"] for row in a_rows["exceptions"]} == {a_id}
    a_over = _exceptions(
        client,
        auth_headers,
        group_id=a_id,
        exception_type="OVER",
        status="OPEN",
    )
    assert a_over["total"] == 1
    assert a_over["exceptions"][0]["item_name"] == "A超收一"
    assert _exceptions(
        client,
        auth_headers,
        group_id=str(uuid.uuid4()),
    )["total"] == 0
    assert _exceptions(
        client,
        auth_headers,
        group_id=a_id,
        exception_type="SHORTAGE",
        limit=1,
        offset=1,
    ) == {
        "exceptions": [
            _exceptions(
                client,
                auth_headers,
                group_id=a_id,
                exception_type="SHORTAGE",
            )["exceptions"][1]
        ],
        "total": 2,
        "limit": 1,
        "offset": 1,
    }


@pytest.mark.parametrize(
    "query",
    [
        {},
        {"warehouse_id": ""},
        {"warehouse_id": "abc"},
        {"warehouse_id": "1.5"},
        {"warehouse_id": 1, "limit": "abc"},
        {"warehouse_id": 1, "limit": 0},
        {"warehouse_id": 1, "limit": 201},
        {"warehouse_id": 1, "offset": "abc"},
        {"warehouse_id": 1, "offset": -1},
        {"warehouse_id": 1, "status": "CLOSED"},
        {"warehouse_id": 1, "exception_type": "QUALITY"},
        {"warehouse_id": 1, "group_id": "not-a-uuid"},
    ],
)
def test_list_rejects_invalid_filters_and_paging(client, auth_headers, query):
    response = client.get(
        EXCEPTIONS_URL,
        query_string=query,
        headers=auth_headers,
    )
    assert response.status_code == 400, (query, response.get_json())


def test_detail_has_source_group_receipt_and_typed_admin_not_found(
    client, auth_headers
):
    group = _import_groups(
        client,
        auth_headers,
        [
            _row("H-B140-DETAIL", "P-B140-DETAIL", "详情短收物资", "D-50", "件", 10),
            _row("H-B140-DETAIL", "P-B140-DETAIL", "详情超收物资", "D-51", "件", 8),
        ],
        filename="B140详情.xlsx",
    )["P-B140-DETAIL"]
    recorded = _receive(
        client,
        auth_headers,
        group["group_id"],
        ["6.5", "8.5"],
        location="B140-DETAIL-LOC",
    )
    listed = _exceptions(client, auth_headers, group_id=group["group_id"])
    assert listed["total"] == 2
    list_row = listing = next(
        row for row in listed["exceptions"] if row["exception_type"] == "SHORTAGE"
    )
    detail = client.get(
        f"{EXCEPTIONS_URL}/{list_row['exception_id']}",
        headers=auth_headers,
    )
    assert detail.status_code == 200, detail.get_json()
    payload = detail.get_json()
    assert {key: payload[key] for key in listing} == list_row
    group_detail = _detail(client, auth_headers, group["group_id"])["pallet_group"]
    assert payload["pallet_group"] == {
        key: group_detail[key]
        for key in (
            "group_id",
            "import_id",
            "warehouse_id",
            "ship_no",
            "pallet_no",
            "pallet_description",
            "storage_location",
            "created_at",
        )
    }
    assert payload["receipt"] == recorded["receipt"]
    assert payload["receipt"]["actual_storage_location"] == "B140-DETAIL-LOC"
    assert payload["receipt"]["received_by"] == "admin"
    assert payload["receipt"]["received_at"] == recorded["receipt"]["received_at"]

    stored_before = _sql_one(
        """
        SELECT status, difference_quantity::text, created_by, created_at
          FROM shipyard_prewarehouse_exceptions
         WHERE exception_id = %s
        """,
        (list_row["exception_id"],),
    )
    again = client.get(
        f"{EXCEPTIONS_URL}/{list_row['exception_id']}",
        headers=auth_headers,
    )
    assert again.status_code == 200
    assert _sql_one(
        """
        SELECT status, difference_quantity::text, created_by, created_at
          FROM shipyard_prewarehouse_exceptions
         WHERE exception_id = %s
        """,
        (list_row["exception_id"],),
    ) == stored_before

    unknown_id = str(uuid.uuid4())
    unknown = client.get(
        f"{EXCEPTIONS_URL}/{unknown_id}",
        headers=auth_headers,
    )
    assert unknown.status_code == 404, unknown.get_json()
    assert unknown.get_json() == {
        "error": "prewarehouse_exception_not_found",
        "message": "前置仓差异异常不存在",
    }


def test_exception_reads_require_login_permission_and_warehouse_scope(
    client, auth_headers, app
):
    w1_id = _import_groups(
        client,
        auth_headers,
        [_row("H-B140-W1", "P-B140-W1", "一仓差异", "W1-01", "件", 5)],
        filename="B140仓一.xlsx",
        warehouse_id=1,
    )["P-B140-W1"]["group_id"]
    w2_id = _import_groups(
        client,
        auth_headers,
        [_row("H-B140-W2", "P-B140-W2", "二仓差异", "W2-01", "件", 7)],
        filename="B140仓二.xlsx",
        warehouse_id=2,
    )["P-B140-W2"]["group_id"]
    _receive(client, auth_headers, w1_id, ["3"], location="B140-W1-LOC")
    _receive(client, auth_headers, w2_id, ["2"], location="B140-W2-LOC")
    w1_exceptions = _exceptions(
        client, auth_headers, warehouse_id=1
    )["exceptions"]
    w2_exceptions = _exceptions(
        client, auth_headers, warehouse_id=2
    )["exceptions"]
    assert len(w1_exceptions) == len(w2_exceptions) == 1
    w1_exception_id = w1_exceptions[0]["exception_id"]
    w2_exception_id = w2_exceptions[0]["exception_id"]
    assert {row["warehouse_id"] for row in w1_exceptions} == {1}
    assert {row["warehouse_id"] for row in w2_exceptions} == {2}

    anonymous_client = app.test_client()
    assert anonymous_client.get(
        EXCEPTIONS_URL,
        query_string={"warehouse_id": 1},
    ).status_code == 401
    assert anonymous_client.get(
        f"{EXCEPTIONS_URL}/{w1_exception_id}"
    ).status_code == 401

    no_page = _create_role_user(
        client,
        auth_headers,
        role="USER",
        page_keys=[],
        warehouse_ids=[1],
    )
    denied_list = client.get(
        EXCEPTIONS_URL,
        query_string={"warehouse_id": 1},
        headers=no_page,
    )
    assert denied_list.status_code == 403, denied_list.get_json()
    assert denied_list.get_json() == {
        "error": "Permission denied",
        "page_key": "inbound",
    }
    denied_detail = client.get(
        f"{EXCEPTIONS_URL}/{w1_exception_id}",
        headers=no_page,
    )
    assert denied_detail.status_code == 403, denied_detail.get_json()

    scoped = _create_role_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    own_list = client.get(
        EXCEPTIONS_URL,
        query_string={"warehouse_id": 1},
        headers=scoped,
    )
    assert own_list.status_code == 200, own_list.get_json()
    assert own_list.get_json()["total"] == 1
    assert own_list.get_json()["exceptions"][0]["exception_id"] == w1_exception_id
    own_detail = client.get(
        f"{EXCEPTIONS_URL}/{w1_exception_id}",
        headers=scoped,
    )
    assert own_detail.status_code == 200, own_detail.get_json()
    assert own_detail.get_json()["exception_id"] == w1_exception_id

    foreign_list = client.get(
        EXCEPTIONS_URL,
        query_string={"warehouse_id": 2},
        headers=scoped,
    )
    assert foreign_list.status_code == 403, foreign_list.get_json()
    assert foreign_list.get_json() == {
        "error": "Access denied for this warehouse"
    }
    foreign_detail = client.get(
        f"{EXCEPTIONS_URL}/{w2_exception_id}",
        headers=scoped,
    )
    assert foreign_detail.status_code == 403, foreign_detail.get_json()
    assert foreign_detail.get_json() == {
        "error": "Access denied for this warehouse"
    }
    unknown_as_scoped = client.get(
        f"{EXCEPTIONS_URL}/{uuid.uuid4()}",
        headers=scoped,
    )
    assert unknown_as_scoped.status_code == 403, unknown_as_scoped.get_json()
    assert unknown_as_scoped.get_json() == {
        "error": "Access denied for this warehouse"
    }

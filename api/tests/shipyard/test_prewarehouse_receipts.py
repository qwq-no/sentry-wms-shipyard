"""B133: whole-group actual receipts and per-item difference read model."""

from __future__ import annotations

import hashlib
import os
import threading
import uuid
from io import BytesIO
from pathlib import Path

import psycopg2
import pytest
from openpyxl import Workbook
from sqlalchemy.orm import sessionmaker

import models.database as database
from constants import ACTION_SHIPYARD_PREWAREHOUSE_RECEIPT_RECORDED
from db_test_context import get_raw_connection
from services.shipyard.errors import (
    PreWarehouseReceiptAlreadyRecordedError,
)
from services.shipyard.prewarehouse_service import record_prewarehouse_receipt

IMPORT_URL = "/api/shipyard/prewarehouse/imports"
GROUPS_URL = "/api/shipyard/prewarehouse/pallet-groups"
BASE_HEADERS = ["工程号（船号）", "托盘号", "物资名称", "到货数量"]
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
    for row in rows:
        worksheet.append(row)
    stream = BytesIO()
    workbook.save(stream)
    workbook.close()
    return stream.getvalue()


def _upload(client, headers, rows, *, filename="B133合成实收明细.xlsx"):
    return client.post(
        IMPORT_URL,
        data={
            "warehouse_id": "1",
            "file": (BytesIO(_xlsx(rows)), filename),
        },
        headers=headers,
        content_type="multipart/form-data",
    )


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


def _listed_groups(client, headers):
    response = client.get(
        GROUPS_URL,
        query_string={"warehouse_id": 1},
        headers=headers,
    )
    assert response.status_code == 200, response.get_json()
    return {
        group["pallet_no"]: group
        for group in response.get_json()["pallet_groups"]
    }


def _import_groups(client, headers, rows, *, filename="B133合成实收明细.xlsx"):
    response = _upload(client, headers, rows, filename=filename)
    assert response.status_code == 201, response.get_json()
    return _listed_groups(client, headers)


def _detail(client, headers, group_id):
    response = client.get(f"{GROUPS_URL}/{group_id}", headers=headers)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _receipt_body(detail, actuals, *, actual_storage_location="B133-A-01"):
    return {
        "actual_storage_location": actual_storage_location,
        "items": [
            {
                "item_id": item["item_id"],
                "actual_quantity": actual,
            }
            for item, actual in zip(detail["items"], actuals)
        ]
    }


def _post_receipt(client, headers, group_id, payload):
    return client.post(
        f"{GROUPS_URL}/{group_id}/receipts",
        json=payload,
        headers=headers,
    )


def _assert_not_recorded(group_id):
    assert _sql_one(
        "SELECT COUNT(*) FROM shipyard_prewarehouse_receipts WHERE group_id = %s",
        (group_id,),
    )[0] == 0
    assert _sql_one(
        """
        SELECT COUNT(*)
          FROM shipyard_prewarehouse_items
         WHERE group_id = %s
           AND actual_quantity IS NOT NULL
        """,
        (group_id,),
    )[0] == 0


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
    username = f"prewarehouse-b133-{token}"
    password = f"B133-{token}-Zz1!"
    created = client.post(
        "/api/admin/users",
        json={
            "username": username,
            "password": password,
            "full_name": f"B133 {role} receipt user",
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
    return _login(client, username, password), username


def test_receipt_success_updates_read_models_audit_and_leaves_other_group(
    client, auth_headers
):
    rows = [
        ["H-B133-RECEIPT", "P-RECEIPT-133", "合成短收物资", 10],
        ["H-B133-RECEIPT", "P-RECEIPT-133", "合成超收物资", 5],
        ["H-B133-PENDING", "P-PENDING-133", "合成未实收物资", 7],
    ]
    groups = _import_groups(
        client,
        auth_headers,
        rows,
        filename="B133合成整组实收.xlsx",
    )
    target = groups["P-RECEIPT-133"]
    pending = groups["P-PENDING-133"]
    group_id = target["group_id"]
    pending_id = pending["group_id"]

    before = _detail(client, auth_headers, group_id)
    before_pending = _detail(client, auth_headers, pending_id)
    assert before["receipt"] is None
    assert before_pending["receipt"] is None
    assert before["pallet_group"]["listed_quantity_total"] == "15.0000"
    assert before["pallet_group"]["actual_quantity_total"] is None
    assert before["pallet_group"]["inventory_quantity_total"] is None
    assert before["pallet_group"]["difference_quantity_total"] is None
    assert [item["actual_quantity"] for item in before["items"]] == [None, None]
    assert [item["inventory_quantity"] for item in before["items"]] == [None, None]
    assert [item["difference_quantity"] for item in before["items"]] == [None, None]
    assert [item["listed_quantity"] for item in before["items"]] == [
        "10.0000",
        "5.0000",
    ]
    assert target["difference_quantity_total"] is None
    assert pending["difference_quantity_total"] is None

    payload = _receipt_body(before, ["8.5000", 6.5])
    payload["note"] = " 首托人工清点 "
    response = _post_receipt(client, auth_headers, group_id, payload)
    assert response.status_code == 201, response.get_json()
    recorded = response.get_json()

    receipt = recorded["receipt"]
    assert set(receipt) == {
        "receipt_id",
        "group_id",
        "warehouse_id",
        "received_by",
        "received_at",
        "note",
        "actual_storage_location",
    }
    uuid.UUID(receipt["receipt_id"])
    assert receipt["group_id"] == group_id
    assert receipt["warehouse_id"] == 1
    assert receipt["received_by"] == "admin"
    assert receipt["received_at"]
    assert receipt["note"] == "首托人工清点"
    assert receipt["actual_storage_location"] == "B133-A-01"

    group = recorded["pallet_group"]
    assert group["listed_quantity_total"] == "15.0000"
    assert group["actual_quantity_total"] == "15.0000"
    assert group["inventory_quantity_total"] == "15.0000"
    assert group["difference_quantity_total"] == "0.0000"
    assert [
        (item["source_row_no"], item["actual_quantity"])
        for item in recorded["items"]
    ] == [(2, "8.5000"), (3, "6.5000")]
    assert [
        (item["inventory_quantity"], item["difference_quantity"])
        for item in recorded["items"]
    ] == [("8.5000", "1.5000"), ("6.5000", "-1.5000")]
    assert [item["listed_quantity"] for item in recorded["items"]] == [
        "10.0000",
        "5.0000",
    ]
    assert [item["source_row_no"] for item in recorded["items"]] == [2, 3]
    assert [item["raw_data"] for item in recorded["items"]] == [
        item["raw_data"] for item in before["items"]
    ]

    fetched = _detail(client, auth_headers, group_id)
    assert fetched == recorded
    after_pending = _detail(client, auth_headers, pending_id)
    assert after_pending["receipt"] is None
    assert after_pending["pallet_group"]["actual_quantity_total"] is None
    assert after_pending["pallet_group"]["inventory_quantity_total"] is None
    assert after_pending["pallet_group"]["difference_quantity_total"] is None
    assert [item["actual_quantity"] for item in after_pending["items"]] == [None]
    assert [item["difference_quantity"] for item in after_pending["items"]] == [None]

    listed = _listed_groups(client, auth_headers)
    assert listed["P-RECEIPT-133"]["listed_quantity_total"] == "15.0000"
    assert listed["P-RECEIPT-133"]["actual_quantity_total"] == "15.0000"
    assert listed["P-RECEIPT-133"]["inventory_quantity_total"] == "15.0000"
    assert listed["P-RECEIPT-133"]["difference_quantity_total"] == "0.0000"
    assert listed["P-PENDING-133"]["actual_quantity_total"] is None
    assert listed["P-PENDING-133"]["inventory_quantity_total"] is None
    assert listed["P-PENDING-133"]["difference_quantity_total"] is None

    stored = _sql_all(
        """
        SELECT source_row_no, listed_quantity::text, actual_quantity::text,
               outbound_quantity::text, inventory_quantity::text
          FROM shipyard_prewarehouse_items
         WHERE group_id = %s
         ORDER BY source_row_no
        """,
        (group_id,),
    )
    assert stored == [
        (2, "10.0000", "8.5000", "0.0000", "8.5000"),
        (3, "5.0000", "6.5000", "0.0000", "6.5000"),
    ]
    assert _sql_one(
        "SELECT COUNT(*) FROM shipyard_prewarehouse_receipts WHERE group_id = %s",
        (group_id,),
    )[0] == 1

    audit = _sql_one(
        """
        SELECT action_type, entity_type, user_id, warehouse_id, details
          FROM audit_log
         WHERE action_type = %s
         ORDER BY log_id DESC
         LIMIT 1
        """,
        (ACTION_SHIPYARD_PREWAREHOUSE_RECEIPT_RECORDED,),
    )
    assert audit is not None
    assert audit[0] == ACTION_SHIPYARD_PREWAREHOUSE_RECEIPT_RECORDED
    assert audit[1] == "shipyard_prewarehouse_receipt"
    assert audit[2] == "admin"
    assert audit[3] == 1
    details = audit[4]
    assert details == {
        "receipt_id": receipt["receipt_id"],
        "group_id": group_id,
        "received_item_count": 2,
        "difference_item_count": 2,
        "shortage_exception_count": 1,
        "over_exception_count": 1,
    }
    assert "首托人工清点" not in str(details)


def test_zero_is_a_valid_actual_quantity_not_a_missing_value(client, auth_headers):
    groups = _import_groups(
        client,
        auth_headers,
        [
            ["H-ZERO-133", "P-ZERO-133", "零实收物资甲", 10],
            ["H-ZERO-133", "P-ZERO-133", "零实收物资乙", 5],
        ],
        filename="B133零实收.xlsx",
    )
    group_id = groups["P-ZERO-133"]["group_id"]
    before = _detail(client, auth_headers, group_id)
    payload = _receipt_body(before, [0, "0"])
    response = _post_receipt(client, auth_headers, group_id, payload)
    assert response.status_code == 201, response.get_json()
    body = response.get_json()
    assert body["receipt"]["note"] is None
    assert body["pallet_group"]["actual_quantity_total"] == "0.0000"
    assert body["pallet_group"]["inventory_quantity_total"] == "0.0000"
    assert body["pallet_group"]["difference_quantity_total"] == "15.0000"
    assert [item["actual_quantity"] for item in body["items"]] == [
        "0.0000",
        "0.0000",
    ]
    assert [item["inventory_quantity"] for item in body["items"]] == [
        "0.0000",
        "0.0000",
    ]
    assert [item["difference_quantity"] for item in body["items"]] == [
        "10.0000",
        "5.0000",
    ]


def test_max_numeric_18_4_quantity_is_accepted(client, auth_headers):
    groups = _import_groups(
        client,
        auth_headers,
        [["H-MAX-133", "P-MAX-133", "上限实收物资", 1]],
        filename="B133数量上限.xlsx",
    )
    group_id = groups["P-MAX-133"]["group_id"]
    before = _detail(client, auth_headers, group_id)
    response = _post_receipt(
        client,
        auth_headers,
        group_id,
        _receipt_body(before, ["99999999999999.9999"]),
    )
    assert response.status_code == 201, response.get_json()
    body = response.get_json()
    assert body["items"][0]["actual_quantity"] == "99999999999999.9999"
    assert body["items"][0]["difference_quantity"] == "-99999999999998.9999"


@pytest.mark.parametrize(
    "body",
    [None, [], "text", 7],
    ids=["null", "array", "string", "number"],
)
def test_non_object_body_is_rejected_without_writes(client, auth_headers, body):
    groups = _import_groups(
        client,
        auth_headers,
        [["H-BODY-133", "P-BODY-133", "请求体物资", 3]],
        filename="B133非对象请求体.xlsx",
    )
    group_id = groups["P-BODY-133"]["group_id"]
    response = _post_receipt(client, auth_headers, group_id, body)
    assert response.status_code == 422, response.get_json()
    assert response.get_json()["error"] == "prewarehouse_receipt_invalid"
    assert response.get_json()["diagnostics"][0]["code"] == "INVALID_RECEIPT_BODY"
    _assert_not_recorded(group_id)


def test_missing_duplicate_foreign_and_unknown_items_reject_whole_batch(
    client, auth_headers
):
    groups = _import_groups(
        client,
        auth_headers,
        [
            ["H-MISMATCH-133", "P-MISMATCH-A", "匹配物资甲", 10],
            ["H-MISMATCH-133", "P-MISMATCH-A", "匹配物资乙", 5],
            ["H-MISMATCH-133", "P-MISMATCH-B", "外组物资", 2],
        ],
        filename="B133明细匹配.xlsx",
    )
    group_id = groups["P-MISMATCH-A"]["group_id"]
    foreign_group_id = groups["P-MISMATCH-B"]["group_id"]
    before = _detail(client, auth_headers, group_id)
    foreign_item_id = _detail(client, auth_headers, foreign_group_id)["items"][0][
        "item_id"
    ]
    first, second = before["items"]
    first_entry = {"item_id": first["item_id"], "actual_quantity": "8"}
    second_entry = {"item_id": second["item_id"], "actual_quantity": "4"}
    location = {"actual_storage_location": "B133-A-01"}
    cases = [
        (
            {**location, "items": []},
            "MISSING_ITEM_IDS",
        ),
        (
            {**location, "items": [first_entry]},
            "MISSING_ITEM_IDS",
        ),
        (
            {**location, "items": [first_entry, dict(first_entry)]},
            "DUPLICATE_ITEM_ID",
        ),
        (
            {
                **location,
                "items": [
                    first_entry,
                    second_entry,
                    {"item_id": str(uuid.uuid4()), "actual_quantity": "1"},
                ],
            },
            "UNKNOWN_ITEM_IDS",
        ),
        (
            {
                **location,
                "items": [
                    first_entry,
                    second_entry,
                    {"item_id": foreign_item_id, "actual_quantity": "1"},
                ],
            },
            "UNKNOWN_ITEM_IDS",
        ),
        (
            {**location, "items": "not-a-list"},
            "INVALID_ITEMS",
        ),
        (
            {
                **location,
                "items": [first_entry, second_entry, "not-an-object"],
            },
            "INVALID_RECEIPT_ITEM",
        ),
        (
            {
                **location,
                "items": [
                    first_entry,
                    {"item_id": "not-a-uuid", "actual_quantity": "1"},
                ],
            },
            "INVALID_ITEM_ID",
        ),
        (
            {
                **location,
                "items": [first_entry, second_entry],
                "note": 123,
            },
            "INVALID_NOTE",
        ),
    ]
    for payload, expected_code in cases:
        response = _post_receipt(client, auth_headers, group_id, payload)
        assert response.status_code == 422, (payload, response.get_json())
        body = response.get_json()
        assert body["error"] == "prewarehouse_receipt_invalid"
        assert expected_code in [
            diagnostic["code"] for diagnostic in body["diagnostics"]
        ]
        _assert_not_recorded(group_id)
        assert _sql_one(
            "SELECT COUNT(*) FROM shipyard_prewarehouse_receipts WHERE group_id = %s",
            (foreign_group_id,),
        )[0] == 0


@pytest.mark.parametrize(
    "actual_quantity",
    [
        None,
        "",
        "   ",
        "abc",
        "1,000",
        "1_000",
        "-0.0001",
        -1,
        True,
        False,
        float("nan"),
        float("inf"),
        float("-inf"),
        "NaN",
        "Infinity",
        "100000000000000",
        "99999999999999.99995",
        "1.23456",
        1.23456,
        "1e-5",
        [],
        {},
        10**30,
    ],
    ids=[
        "null",
        "empty",
        "blank",
        "text",
        "comma",
        "underscore",
        "negative",
        "negative-int",
        "true",
        "false",
        "nan",
        "inf",
        "neg-inf",
        "nan-text",
        "inf-text",
        "too-large",
        "scale-overflow",
        "five-decimals",
        "float-five-decimals",
        "scientific-small",
        "list",
        "object",
        "huge-int",
    ],
)
def test_invalid_actual_quantity_rejects_whole_batch(
    client, auth_headers, actual_quantity
):
    groups = _import_groups(
        client,
        auth_headers,
        [
            ["H-QUANTITY-133", "P-QUANTITY-133", "非法数量甲", 10],
            ["H-QUANTITY-133", "P-QUANTITY-133", "非法数量乙", 5],
        ],
        filename="B133非法数量.xlsx",
    )
    group_id = groups["P-QUANTITY-133"]["group_id"]
    before = _detail(client, auth_headers, group_id)
    payload = _receipt_body(before, [actual_quantity, "1"])
    response = _post_receipt(client, auth_headers, group_id, payload)
    assert response.status_code == 422, response.get_json()
    body = response.get_json()
    assert body["error"] == "prewarehouse_receipt_invalid"
    assert body["diagnostics"][0]["code"] == "INVALID_ACTUAL_QUANTITY"
    _assert_not_recorded(group_id)


def test_existing_actual_or_outbound_is_a_typed_conflict_and_not_overwritten(
    client, auth_headers
):
    groups = _import_groups(
        client,
        auth_headers,
        [
            ["H-STATE-133", "P-STATE-OUTBOUND", "已有出库物资", 3],
            ["H-STATE-133", "P-STATE-ACTUAL", "已有实收物资", 4],
        ],
        filename="B133实收状态冲突.xlsx",
    )
    outbound_group_id = groups["P-STATE-OUTBOUND"]["group_id"]
    actual_group_id = groups["P-STATE-ACTUAL"]["group_id"]
    _sql_exec(
        "UPDATE shipyard_prewarehouse_items SET outbound_quantity = 1 WHERE group_id = %s",
        (outbound_group_id,),
    )
    _sql_exec(
        "UPDATE shipyard_prewarehouse_items SET actual_quantity = 3 WHERE group_id = %s",
        (actual_group_id,),
    )
    for group_id, reason in (
        (outbound_group_id, "OUTBOUND_QUANTITY_NONZERO"),
        (actual_group_id, "ACTUAL_QUANTITY_ALREADY_PRESENT"),
    ):
        before = _detail(client, auth_headers, group_id)
        response = _post_receipt(
            client,
            auth_headers,
            group_id,
            _receipt_body(before, ["9"]),
        )
        assert response.status_code == 409, response.get_json()
        assert response.get_json()["error"] == "prewarehouse_receipt_state_conflict"
        assert response.get_json()["reason"] == reason
        assert _sql_one(
            "SELECT COUNT(*) FROM shipyard_prewarehouse_receipts WHERE group_id = %s",
            (group_id,),
        )[0] == 0
    assert _sql_one(
        "SELECT actual_quantity::text, outbound_quantity::text FROM shipyard_prewarehouse_items WHERE group_id = %s",
        (outbound_group_id,),
    ) == (None, "1.0000")
    assert _sql_one(
        "SELECT actual_quantity::text, outbound_quantity::text FROM shipyard_prewarehouse_items WHERE group_id = %s",
        (actual_group_id,),
    ) == ("3.0000", "0.0000")


def test_second_receipt_returns_original_receipt_id_without_overwrite(
    client, auth_headers
):
    groups = _import_groups(
        client,
        auth_headers,
        [
            ["H-TWICE-133", "P-TWICE-133", "重复实收物资甲", 10],
            ["H-TWICE-133", "P-TWICE-133", "重复实收物资乙", 5],
        ],
        filename="B133重复实收.xlsx",
    )
    group_id = groups["P-TWICE-133"]["group_id"]
    before = _detail(client, auth_headers, group_id)
    first = _post_receipt(
        client,
        auth_headers,
        group_id,
        _receipt_body(before, ["8", "6"]),
    )
    assert first.status_code == 201, first.get_json()
    first_data = first.get_json()
    original_receipt_id = first_data["receipt"]["receipt_id"]

    second = _post_receipt(
        client,
        auth_headers,
        group_id,
        _receipt_body(
            before,
            ["1", "2"],
            actual_storage_location="B133-不应覆盖",
        )
        | {"note": "不应覆盖"},
    )
    assert second.status_code == 409, second.get_json()
    assert second.get_json() == {
        "error": "prewarehouse_receipt_already_recorded",
        "message": "该托盘组已经登记过实收，不能再次覆盖",
        "receipt_id": original_receipt_id,
        "group_id": group_id,
    }
    after = _detail(client, auth_headers, group_id)
    assert after == first_data
    assert after["receipt"]["receipt_id"] == original_receipt_id
    assert after["receipt"]["note"] is None
    assert [item["actual_quantity"] for item in after["items"]] == [
        "8.0000",
        "6.0000",
    ]
    assert _sql_one(
        "SELECT COUNT(*) FROM shipyard_prewarehouse_receipts WHERE group_id = %s",
        (group_id,),
    )[0] == 1
    assert _sql_one(
        """
        SELECT COUNT(*)
          FROM audit_log
         WHERE action_type = %s
           AND details->>'group_id' = %s
        """,
        (ACTION_SHIPYARD_PREWAREHOUSE_RECEIPT_RECORDED, group_id),
    )[0] == 1


def test_failure_after_updates_rolls_back_receipt_and_actual_quantities(
    client, auth_headers, monkeypatch
):
    groups = _import_groups(
        client,
        auth_headers,
        [["H-ROLLBACK-133", "P-ROLLBACK-133", "回滚物资", 10]],
        filename="B133事务回滚.xlsx",
    )
    group_id = groups["P-ROLLBACK-133"]["group_id"]
    before = _detail(client, auth_headers, group_id)

    import services.shipyard.prewarehouse_service as prewarehouse_service

    def fail_audit(*args, **kwargs):
        raise RuntimeError("B133 synthetic audit failure")

    monkeypatch.setattr(prewarehouse_service, "write_audit_log", fail_audit)
    with pytest.raises(RuntimeError, match="B133 synthetic audit failure"):
        _post_receipt(
            client,
            auth_headers,
            group_id,
            _receipt_body(before, ["4"]),
        )
    _assert_not_recorded(group_id)
    assert _sql_one(
        "SELECT actual_quantity::text FROM shipyard_prewarehouse_items WHERE group_id = %s",
        (group_id,),
    )[0] is None
    assert _sql_one(
        """
        SELECT COUNT(*)
          FROM audit_log
         WHERE action_type = %s
           AND details->>'group_id' = %s
        """,
        (ACTION_SHIPYARD_PREWAREHOUSE_RECEIPT_RECORDED, group_id),
    )[0] == 0


@pytest.mark.parametrize("role", ["SHIPYARD_MANAGER", "RECEIVER"])
def test_manager_and_receiver_with_inbound_access_can_record_receipt(
    client, auth_headers, role
):
    groups = _import_groups(
        client,
        auth_headers,
        [["H-ROLE-133", "P-ROLE-133", "角色放行物资", 5]],
        filename=f"B133角色放行-{role}.xlsx",
    )
    group_id = groups["P-ROLE-133"]["group_id"]
    headers, username = _create_role_user(
        client,
        auth_headers,
        role=role,
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    before = _detail(client, headers, group_id)
    response = _post_receipt(
        client,
        headers,
        group_id,
        _receipt_body(before, ["4"]),
    )
    assert response.status_code == 201, response.get_json()
    assert response.get_json()["receipt"]["received_by"] == username
    assert response.get_json()["items"][0]["actual_quantity"] == "4.0000"


def test_disallowed_roles_are_403_and_do_not_write(client, auth_headers):
    groups = _import_groups(
        client,
        auth_headers,
        [["H-DENY-133", "P-DENY-133", "无权角色物资", 5]],
        filename="B133无权角色.xlsx",
    )
    group_id = groups["P-DENY-133"]["group_id"]
    before = _detail(client, auth_headers, group_id)
    payload = _receipt_body(before, ["4"])
    for role in ("USER", "VIEWER", "OUTBOUND"):
        headers, _username = _create_role_user(
            client,
            auth_headers,
            role=role,
            page_keys=["inbound"],
            warehouse_ids=[1],
        )
        response = _post_receipt(client, headers, group_id, payload)
        assert response.status_code == 403, (role, response.get_json())
        assert response.get_json()["error"] == "role_forbidden"
        _assert_not_recorded(group_id)


def test_inbound_page_permission_is_required_even_for_receiver(
    client, auth_headers
):
    groups = _import_groups(
        client,
        auth_headers,
        [["H-PAGE-133", "P-PAGE-133", "无页面权限物资", 5]],
        filename="B133页面权限.xlsx",
    )
    group_id = groups["P-PAGE-133"]["group_id"]
    headers, _username = _create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=[],
        warehouse_ids=[1],
    )
    before = _detail(client, auth_headers, group_id)
    response = _post_receipt(
        client,
        headers,
        group_id,
        _receipt_body(before, ["4"]),
    )
    assert response.status_code == 403, response.get_json()
    assert response.get_json() == {
        "error": "Permission denied",
        "page_key": "inbound",
    }
    _assert_not_recorded(group_id)


def test_warehouse_scope_unknown_uuid_and_authentication_rules(
    client, auth_headers, app
):
    groups = _import_groups(
        client,
        auth_headers,
        [["H-SCOPE-133", "P-SCOPE-133", "仓库范围物资", 5]],
        filename="B133仓库范围.xlsx",
    )
    group_id = groups["P-SCOPE-133"]["group_id"]
    before = _detail(client, auth_headers, group_id)
    payload = _receipt_body(before, ["4"])
    foreign_headers, _username = _create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["inbound"],
        warehouse_ids=[2],
    )
    foreign_response = _post_receipt(client, foreign_headers, group_id, payload)
    unknown_response = _post_receipt(
        client,
        foreign_headers,
        str(uuid.uuid4()),
        payload,
    )
    assert foreign_response.status_code == 403
    assert unknown_response.status_code == 403
    assert foreign_response.get_json() == unknown_response.get_json() == {
        "error": "Access denied for this warehouse"
    }
    _assert_not_recorded(group_id)

    admin_unknown = _post_receipt(
        client,
        auth_headers,
        str(uuid.uuid4()),
        payload,
    )
    assert admin_unknown.status_code == 404
    assert admin_unknown.get_json()["error"] == "prewarehouse_pallet_not_found"

    anonymous = app.test_client().post(
        f"{GROUPS_URL}/{group_id}/receipts",
        json=payload,
    )
    assert anonymous.status_code == 401
    _assert_not_recorded(group_id)


def test_concurrent_service_calls_allow_only_one_receipt():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    cursor = connection.cursor()
    token = uuid.uuid4().hex
    import_id = None
    group_id = None
    try:
        source = b"B133-concurrency-placeholder"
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
                f"B133-concurrency-{token}.xlsx",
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
            (import_id, f"H-CONCURRENT-{token[:8]}", f"P-CONCURRENT-{token[:8]}"),
        )
        group_id = cursor.fetchone()[0]
        cursor.execute(
            """
            INSERT INTO shipyard_prewarehouse_items
                (group_id, import_id, source_row_no, item_name,
                 listed_quantity, raw_data)
            VALUES (%s, %s, 2, '并发实收物资', 10, '{}'::jsonb)
            RETURNING item_id
            """,
            (group_id, import_id),
        )
        item_id = str(cursor.fetchone()[0])
    finally:
        cursor.close()
        connection.close()

    payload = {
        "actual_storage_location": "B133-并发-01",
        "items": [{"item_id": item_id, "actual_quantity": "7.5000"}],
        "note": "并发只许成功一次",
    }
    barricade = threading.Barrier(2)
    results = []
    already_errors = []
    unexpected_errors = []

    def worker():
        session = sessionmaker(bind=database.engine, expire_on_commit=False)()
        try:
            barricade.wait(timeout=10)
            try:
                results.append(
                    record_prewarehouse_receipt(
                        session,
                        group_id=str(group_id),
                        payload=payload,
                        received_by="admin",
                    )
                )
            except PreWarehouseReceiptAlreadyRecordedError as exc:
                already_errors.append(exc)
            except Exception as exc:  # pragma: no cover - assertion reports details
                unexpected_errors.append(exc)
        finally:
            session.close()

    threads = [threading.Thread(target=worker) for _ in range(2)]
    try:
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=15)
        assert all(not thread.is_alive() for thread in threads)
        assert unexpected_errors == []
        assert len(results) == 1
        assert len(already_errors) == 1
        assert already_errors[0].details["receipt_id"] == results[0]["receipt"][
            "receipt_id"
        ]

        check = psycopg2.connect(os.environ["DATABASE_URL"])
        try:
            check_cursor = check.cursor()
            check_cursor.execute(
                "SELECT COUNT(*) FROM shipyard_prewarehouse_receipts WHERE group_id = %s",
                (group_id,),
            )
            assert check_cursor.fetchone()[0] == 1
            check_cursor.execute(
                """
                SELECT actual_quantity::text, inventory_quantity::text
                  FROM shipyard_prewarehouse_items
                 WHERE group_id = %s
                """,
                (group_id,),
            )
            assert check_cursor.fetchone() == ("7.5000", "7.5000")
            check_cursor.close()
        finally:
            check.close()
    finally:
        cleanup = psycopg2.connect(os.environ["DATABASE_URL"])
        cleanup.autocommit = True
        try:
            cleanup_cursor = cleanup.cursor()
            if group_id is not None:
                cleanup_cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_exceptions WHERE group_id = %s",
                    (group_id,),
                )
                cleanup_cursor.execute(
                    "DELETE FROM shipyard_prewarehouse_receipts WHERE group_id = %s",
                    (group_id,),
                )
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
            cleanup_cursor.close()
        finally:
            cleanup.close()

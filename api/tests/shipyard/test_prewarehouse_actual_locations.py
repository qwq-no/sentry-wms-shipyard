"""B134: actual storage location persistence, filtering and summaries."""

from __future__ import annotations

import os
import uuid
from io import BytesIO
from pathlib import Path

import psycopg2
import pytest
from openpyxl import Workbook

from db_test_context import get_raw_connection

IMPORT_URL = "/api/shipyard/prewarehouse/imports"
GROUPS_URL = "/api/shipyard/prewarehouse/pallet-groups"
LOCATIONS_URL = "/api/shipyard/prewarehouse/storage-locations"
BASE_HEADERS = ["工程号（船号）", "托盘号", "物资名称", "到货数量"]
SOURCE_HEADERS = BASE_HEADERS + ["存放位置"]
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


def _xlsx(rows, headers=BASE_HEADERS):
    workbook = Workbook()
    worksheet = workbook.active
    worksheet.title = "交货明细"
    worksheet.append(headers)
    for row in rows:
        worksheet.append(row)
    stream = BytesIO()
    workbook.save(stream)
    workbook.close()
    return stream.getvalue()


def _upload(
    client,
    headers,
    rows,
    *,
    filename="B134合成库位明细.xlsx",
    warehouse_id=1,
    sheet_headers=BASE_HEADERS,
):
    return client.post(
        IMPORT_URL,
        data={
            "warehouse_id": str(warehouse_id),
            "file": (
                BytesIO(_xlsx(rows, headers=sheet_headers)),
                filename,
            ),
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


def _groups_response(client, headers, *, warehouse_id=1, **extra_query):
    query = {"warehouse_id": warehouse_id}
    query.update(extra_query)
    return client.get(GROUPS_URL, query_string=query, headers=headers)


def _listed_groups(client, headers, *, warehouse_id=1):
    response = _groups_response(
        client,
        headers,
        warehouse_id=warehouse_id,
    )
    assert response.status_code == 200, response.get_json()
    return {
        group["pallet_no"]: group
        for group in response.get_json()["pallet_groups"]
    }


def _import_groups(
    client,
    headers,
    rows,
    *,
    filename="B134合成库位明细.xlsx",
    warehouse_id=1,
    sheet_headers=BASE_HEADERS,
):
    response = _upload(
        client,
        headers,
        rows,
        filename=filename,
        warehouse_id=warehouse_id,
        sheet_headers=sheet_headers,
    )
    assert response.status_code == 201, response.get_json()
    return _listed_groups(client, headers, warehouse_id=warehouse_id)


def _detail(client, headers, group_id):
    response = client.get(f"{GROUPS_URL}/{group_id}", headers=headers)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _receipt_body(
    detail,
    actuals,
    *,
    actual_storage_location="B134-A-01",
):
    return {
        "actual_storage_location": actual_storage_location,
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


def _assert_nothing_written(group_id):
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
    username = f"prewarehouse-b134-{token}"
    password = f"B134-{token}-Zz1!"
    created = client.post(
        "/api/admin/users",
        json={
            "username": username,
            "password": password,
            "full_name": f"B134 {role} location reader",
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


def test_migration_116_has_nullable_location_check_and_non_unique_index():
    column = _sql_one(
        """
        SELECT data_type, character_maximum_length, is_nullable
          FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'shipyard_prewarehouse_receipts'
           AND column_name = 'actual_storage_location'
        """
    )
    assert column == ("character varying", 255, "YES")

    definition = _sql_one(
        """
        SELECT pg_get_constraintdef(oid)
          FROM pg_constraint
         WHERE conname = 'ck_shipyard_prewarehouse_receipt_actual_location'
           AND conrelid = 'shipyard_prewarehouse_receipts'::regclass
        """
    )
    assert definition is not None
    assert "actual_storage_location IS NULL" in definition[0]
    assert "btrim" in definition[0]

    index = _sql_one(
        """
        SELECT i.indisunique, pg_get_indexdef(i.indexrelid)
          FROM pg_index i
          JOIN pg_class c ON c.oid = i.indexrelid
         WHERE c.relname =
               'ix_shipyard_prewarehouse_receipt_actual_location'
        """
    )
    assert index is not None
    assert index[0] is False
    assert "(warehouse_id, actual_storage_location)" in index[1]


@pytest.mark.parametrize(
    "actual_storage_location",
    [
        None,
        "",
        " \t\n ",
        123,
        True,
        ["A-01"],
        {"location": "A-01"},
        "L" * 256,
        " " + "L" * 256 + " ",
        "\u3000",
    ],
    ids=[
        "null",
        "empty",
        "whitespace",
        "number",
        "bool",
        "list",
        "object",
        "too-long",
        "padded-too-long",
        "ideographic-space",
    ],
)
def test_invalid_actual_storage_location_rejects_whole_receipt(
    client, auth_headers, actual_storage_location
):
    groups = _import_groups(
        client,
        auth_headers,
        [["H-B134-INVALID", "P-B134-INVALID", "非法实际库位物资", 10]],
        filename="B134非法实际库位.xlsx",
    )
    group_id = groups["P-B134-INVALID"]["group_id"]
    before = _detail(client, auth_headers, group_id)
    response = _post_receipt(
        client,
        auth_headers,
        group_id,
        _receipt_body(
            before,
            ["4"],
            actual_storage_location=actual_storage_location,
        ),
    )
    assert response.status_code == 422, response.get_json()
    body = response.get_json()
    assert body["error"] == "prewarehouse_receipt_invalid"
    assert any(
        diagnostic["code"] == "INVALID_ACTUAL_STORAGE_LOCATION"
        for diagnostic in body["diagnostics"]
    )
    _assert_nothing_written(group_id)


def test_missing_actual_storage_location_rejects_whole_receipt(
    client, auth_headers
):
    groups = _import_groups(
        client,
        auth_headers,
        [["H-B134-MISSING", "P-B134-MISSING", "缺少实际库位物资", 10]],
        filename="B134缺少实际库位.xlsx",
    )
    group_id = groups["P-B134-MISSING"]["group_id"]
    before = _detail(client, auth_headers, group_id)
    payload = _receipt_body(before, ["4"])
    del payload["actual_storage_location"]
    response = _post_receipt(client, auth_headers, group_id, payload)
    assert response.status_code == 422, response.get_json()
    body = response.get_json()
    assert body["error"] == "prewarehouse_receipt_invalid"
    assert any(
        diagnostic["code"] == "INVALID_ACTUAL_STORAGE_LOCATION"
        for diagnostic in body["diagnostics"]
    )
    _assert_nothing_written(group_id)


def test_location_is_trimmed_preserved_and_does_not_replace_source_location(
    client, auth_headers
):
    groups = _import_groups(
        client,
        auth_headers,
        [["H-B134-TRIM", "P-B134-TRIM", "来源与实际库位物资", 10, "清单来源区"]],
        filename="B134实际库位原值.xlsx",
        sheet_headers=SOURCE_HEADERS,
    )
    target = groups["P-B134-TRIM"]
    group_id = target["group_id"]
    before = _detail(client, auth_headers, group_id)
    assert before["pallet_group"]["storage_location"] == "清单来源区"
    assert before["pallet_group"]["actual_storage_location"] is None
    assert before["items"][0]["storage_location"] == "清单来源区"

    raw_location = "  实际 库区 A-01  "
    expected_location = "实际 库区 A-01"
    response = _post_receipt(
        client,
        auth_headers,
        group_id,
        _receipt_body(
            before,
            ["7.5"],
            actual_storage_location=raw_location,
        ),
    )
    assert response.status_code == 201, response.get_json()
    body = response.get_json()
    assert body["receipt"]["actual_storage_location"] == expected_location
    assert (
        body["pallet_group"]["actual_storage_location"] == expected_location
    )
    assert body["pallet_group"]["storage_location"] == "清单来源区"
    assert body["items"][0]["storage_location"] == "清单来源区"
    assert "actual_storage_location" not in body["items"][0]
    assert _detail(client, auth_headers, group_id) == body

    listed = _listed_groups(client, auth_headers)["P-B134-TRIM"]
    assert listed["actual_storage_location"] == expected_location
    assert listed["storage_location"] == "清单来源区"
    stored = _sql_one(
        """
        SELECT actual_storage_location
          FROM shipyard_prewarehouse_receipts
         WHERE group_id = %s
        """,
        (group_id,),
    )
    assert stored == (expected_location,)


def test_255_character_location_is_accepted_after_trim(client, auth_headers):
    groups = _import_groups(
        client,
        auth_headers,
        [["H-B134-MAX", "P-B134-MAX", "库位长度上限物资", 3]],
        filename="B134库位长度上限.xlsx",
    )
    group_id = groups["P-B134-MAX"]["group_id"]
    before = _detail(client, auth_headers, group_id)
    location = "L" * 252 + "-01"
    assert len(location) == 255
    response = _post_receipt(
        client,
        auth_headers,
        group_id,
        _receipt_body(
            before,
            ["3"],
            actual_storage_location=f"  {location}  ",
        ),
    )
    assert response.status_code == 201, response.get_json()
    body = response.get_json()
    assert body["receipt"]["actual_storage_location"] == location
    assert body["pallet_group"]["actual_storage_location"] == location


def test_storage_locations_aggregate_groups_and_sort_without_unreceived(
    client, auth_headers
):
    groups = _import_groups(
        client,
        auth_headers,
        [
            ["H-B134-SUM", "P-B134-SUM-B02", "乙库物资", 7],
            ["H-B134-SUM", "P-B134-SUM-A1", "甲库第一条", 10],
            ["H-B134-SUM", "P-B134-SUM-A1", "甲库第二条", 5],
            ["H-B134-SUM", "P-B134-SUM-A2", "甲库零实收", 4],
            ["H-B134-SUM", "P-B134-SUM-PENDING", "未实收不出现在汇总", 6],
        ],
        filename="B134库位汇总.xlsx",
    )
    receipts = {
        "P-B134-SUM-A1": (["8", "6"], "A-01"),
        "P-B134-SUM-A2": ([0], "A-01"),
        "P-B134-SUM-B02": (["9"], "B-02"),
    }
    for pallet_no, (actuals, location) in receipts.items():
        group_id = groups[pallet_no]["group_id"]
        before = _detail(client, auth_headers, group_id)
        response = _post_receipt(
            client,
            auth_headers,
            group_id,
            _receipt_body(
                before,
                actuals,
                actual_storage_location=location,
            ),
        )
        assert response.status_code == 201, response.get_json()

    response = client.get(
        LOCATIONS_URL,
        query_string={"warehouse_id": 1},
        headers=auth_headers,
    )
    assert response.status_code == 200, response.get_json()
    assert response.get_json() == {
        "warehouse_id": 1,
        "storage_locations": [
            {
                "actual_storage_location": "A-01",
                "pallet_count": 2,
                "item_count": 3,
                "actual_quantity_total": "14.0000",
                "inventory_quantity_total": "14.0000",
                "difference_quantity_total": "5.0000",
            },
            {
                "actual_storage_location": "B-02",
                "pallet_count": 1,
                "item_count": 1,
                "actual_quantity_total": "9.0000",
                "inventory_quantity_total": "9.0000",
                "difference_quantity_total": "-2.0000",
            },
        ],
        "total": 2,
    }


def test_same_location_name_in_two_warehouses_does_not_mix(
    client, auth_headers
):
    groups_w1 = _import_groups(
        client,
        auth_headers,
        [["H-B134-W1", "P-B134-W1", "一仓同库位物资", 10]],
        filename="B134一仓库位.xlsx",
        warehouse_id=1,
    )
    groups_w2 = _import_groups(
        client,
        auth_headers,
        [["H-B134-W2", "P-B134-W2", "二仓同库位物资", 4]],
        filename="B134二仓库位.xlsx",
        warehouse_id=2,
    )
    for groups, actual, warehouse_id in (
        (groups_w1, "8", 1),
        (groups_w2, "3", 2),
    ):
        group_id = next(iter(groups.values()))["group_id"]
        before = _detail(client, auth_headers, group_id)
        response = _post_receipt(
            client,
            auth_headers,
            group_id,
            _receipt_body(
                before,
                [actual],
                actual_storage_location="共同库位-01",
            ),
        )
        assert response.status_code == 201, response.get_json()
        assert response.get_json()["pallet_group"]["warehouse_id"] == warehouse_id

    for warehouse_id, expected in (
        (
            1,
            {
                "actual_storage_location": "共同库位-01",
                "pallet_count": 1,
                "item_count": 1,
                "actual_quantity_total": "8.0000",
                "inventory_quantity_total": "8.0000",
                "difference_quantity_total": "2.0000",
            },
        ),
        (
            2,
            {
                "actual_storage_location": "共同库位-01",
                "pallet_count": 1,
                "item_count": 1,
                "actual_quantity_total": "3.0000",
                "inventory_quantity_total": "3.0000",
                "difference_quantity_total": "1.0000",
            },
        ),
    ):
        response = client.get(
            LOCATIONS_URL,
            query_string={"warehouse_id": warehouse_id},
            headers=auth_headers,
        )
        assert response.status_code == 200, response.get_json()
        assert response.get_json() == {
            "warehouse_id": warehouse_id,
            "storage_locations": [expected],
            "total": 1,
        }

    filtered = _groups_response(
        client,
        auth_headers,
        warehouse_id=1,
        actual_storage_location="共同库位-01",
    )
    assert filtered.status_code == 200, filtered.get_json()
    body = filtered.get_json()
    assert body["total"] == 1
    assert [group["pallet_no"] for group in body["pallet_groups"]] == [
        "P-B134-W1"
    ]


def test_summary_and_filter_exclude_unreceived_and_legacy_null_locations(
    client, auth_headers
):
    groups = _import_groups(
        client,
        auth_headers,
        [
            ["H-B134-LEGACY", "P-B134-NEW", "新库位物资", 10],
            ["H-B134-LEGACY", "P-B134-OLD", "旧实收无库位物资", 5],
            ["H-B134-LEGACY", "P-B134-PENDING", "未实收物资", 3],
        ],
        filename="B134旧实收与未实收.xlsx",
    )
    new_group_id = groups["P-B134-NEW"]["group_id"]
    old_group_id = groups["P-B134-OLD"]["group_id"]
    before_new = _detail(client, auth_headers, new_group_id)
    response = _post_receipt(
        client,
        auth_headers,
        new_group_id,
        _receipt_body(
            before_new,
            ["7"],
            actual_storage_location="新库位-01",
        ),
    )
    assert response.status_code == 201, response.get_json()

    _sql_exec(
        "UPDATE shipyard_prewarehouse_items SET actual_quantity = 4 WHERE group_id = %s",
        (old_group_id,),
    )
    _sql_exec(
        """
        INSERT INTO shipyard_prewarehouse_receipts
            (group_id, warehouse_id, received_by)
        VALUES (%s, 1, 'legacy-b133')
        """,
        (old_group_id,),
    )
    old_detail = _detail(client, auth_headers, old_group_id)
    assert old_detail["receipt"]["actual_storage_location"] is None
    assert old_detail["pallet_group"]["actual_storage_location"] is None
    assert old_detail["pallet_group"]["actual_quantity_total"] == "4.0000"

    response = client.get(
        LOCATIONS_URL,
        query_string={"warehouse_id": 1},
        headers=auth_headers,
    )
    assert response.status_code == 200, response.get_json()
    assert response.get_json() == {
        "warehouse_id": 1,
        "storage_locations": [
            {
                "actual_storage_location": "新库位-01",
                "pallet_count": 1,
                "item_count": 1,
                "actual_quantity_total": "7.0000",
                "inventory_quantity_total": "7.0000",
                "difference_quantity_total": "3.0000",
            }
        ],
        "total": 1,
    }

    listed = _listed_groups(client, auth_headers)
    assert listed["P-B134-NEW"]["actual_storage_location"] == "新库位-01"
    assert listed["P-B134-OLD"]["actual_storage_location"] is None
    assert listed["P-B134-PENDING"]["actual_storage_location"] is None

    for value in ("", "   "):
        unfiltered = _groups_response(
            client,
            auth_headers,
            actual_storage_location=value,
        )
        assert unfiltered.status_code == 200, unfiltered.get_json()
        assert unfiltered.get_json()["total"] == 3
    unknown = _groups_response(
        client,
        auth_headers,
        actual_storage_location="不存在库位",
    )
    assert unknown.status_code == 200, unknown.get_json()
    assert unknown.get_json()["pallet_groups"] == []
    assert unknown.get_json()["total"] == 0


def test_list_filter_is_exact_case_sensitive_and_keeps_pagination(
    client, auth_headers
):
    groups = _import_groups(
        client,
        auth_headers,
        [
            ["H-B134-FILTER", "P-B134-FILTER-A1", "筛选甲一", 1],
            ["H-B134-FILTER", "P-B134-FILTER-A2", "筛选甲二", 2],
            ["H-B134-FILTER", "P-B134-FILTER-B", "筛选乙", 3],
            ["H-B134-FILTER", "P-B134-FILTER-LOWER", "筛选小写", 4],
        ],
        filename="B134库位筛选.xlsx",
    )
    for pallet_no, location in (
        ("P-B134-FILTER-A1", "A-01"),
        ("P-B134-FILTER-A2", "A-01"),
        ("P-B134-FILTER-B", "A-02"),
        ("P-B134-FILTER-LOWER", "a-01"),
    ):
        group_id = groups[pallet_no]["group_id"]
        before = _detail(client, auth_headers, group_id)
        response = _post_receipt(
            client,
            auth_headers,
            group_id,
            _receipt_body(
                before,
                ["1"],
                actual_storage_location=location,
            ),
        )
        assert response.status_code == 201, response.get_json()

    first = _groups_response(
        client,
        auth_headers,
        actual_storage_location="  A-01  ",
        limit=1,
        offset=0,
    )
    second = _groups_response(
        client,
        auth_headers,
        actual_storage_location="  A-01  ",
        limit=1,
        offset=1,
    )
    assert first.status_code == second.status_code == 200
    first_body = first.get_json()
    second_body = second.get_json()
    assert first_body["total"] == second_body["total"] == 2
    assert (first_body["limit"], first_body["offset"]) == (1, 0)
    assert (second_body["limit"], second_body["offset"]) == (1, 1)
    first_pallet = first_body["pallet_groups"][0]
    second_pallet = second_body["pallet_groups"][0]
    assert {
        first_pallet["pallet_no"],
        second_pallet["pallet_no"],
    } == {"P-B134-FILTER-A1", "P-B134-FILTER-A2"}
    assert first_pallet["actual_storage_location"] == "A-01"
    assert second_pallet["actual_storage_location"] == "A-01"

    lower = _groups_response(
        client,
        auth_headers,
        actual_storage_location="a-01",
    )
    assert lower.status_code == 200, lower.get_json()
    assert lower.get_json()["total"] == 1
    assert lower.get_json()["pallet_groups"][0]["pallet_no"] == (
        "P-B134-FILTER-LOWER"
    )
    partial = _groups_response(
        client,
        auth_headers,
        actual_storage_location="A",
    )
    assert partial.status_code == 200, partial.get_json()
    assert partial.get_json()["pallet_groups"] == []
    assert partial.get_json()["total"] == 0
    all_groups = _groups_response(client, auth_headers)
    assert all_groups.status_code == 200, all_groups.get_json()
    assert all_groups.get_json()["total"] == 4


def test_empty_location_summary_and_invalid_warehouse_id(client, auth_headers):
    response = client.get(
        LOCATIONS_URL,
        query_string={"warehouse_id": 1},
        headers=auth_headers,
    )
    assert response.status_code == 200, response.get_json()
    assert response.get_json() == {
        "warehouse_id": 1,
        "storage_locations": [],
        "total": 0,
    }
    for query in (
        {},
        {"warehouse_id": ""},
        {"warehouse_id": "abc"},
        {"warehouse_id": "1.5"},
    ):
        response = client.get(
            LOCATIONS_URL,
            query_string=query,
            headers=auth_headers,
        )
        assert response.status_code == 400, (query, response.get_json())


def test_location_read_requires_login_inbound_permission_and_warehouse_scope(
    client, auth_headers, app
):
    anonymous = app.test_client().get(
        LOCATIONS_URL,
        query_string={"warehouse_id": 1},
    )
    assert anonymous.status_code == 401

    allowed_headers, _allowed_username = _create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    allowed = client.get(
        LOCATIONS_URL,
        query_string={"warehouse_id": 1},
        headers=allowed_headers,
    )
    assert allowed.status_code == 200, allowed.get_json()

    no_page_headers, _no_page_username = _create_role_user(
        client,
        auth_headers,
        role="USER",
        page_keys=[],
        warehouse_ids=[1],
    )
    no_page = client.get(
        LOCATIONS_URL,
        query_string={"warehouse_id": 1},
        headers=no_page_headers,
    )
    assert no_page.status_code == 403, no_page.get_json()
    assert no_page.get_json() == {
        "error": "Permission denied",
        "page_key": "inbound",
    }

    scoped_headers, _scoped_username = _create_role_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=["inbound"],
        warehouse_ids=[2],
    )
    foreign = client.get(
        LOCATIONS_URL,
        query_string={"warehouse_id": 1},
        headers=scoped_headers,
    )
    assert foreign.status_code == 403, foreign.get_json()
    assert foreign.get_json() == {
        "error": "Access denied for this warehouse"
    }
    own = client.get(
        LOCATIONS_URL,
        query_string={"warehouse_id": 2},
        headers=scoped_headers,
    )
    assert own.status_code == 200, own.get_json()

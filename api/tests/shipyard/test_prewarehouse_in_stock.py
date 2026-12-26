"""B143: shared read-only in-stock object and location views."""

from __future__ import annotations

import os
import uuid
from datetime import date, datetime, timezone
from decimal import Decimal
from io import BytesIO
from pathlib import Path

import psycopg2
from openpyxl import Workbook

from db_test_context import get_raw_connection


IMPORT_URL = "/api/shipyard/prewarehouse/imports"
GROUPS_URL = "/api/shipyard/prewarehouse/pallet-groups"
OBJECTS_URL = "/api/shipyard/prewarehouse/in-stock-objects"
LOCATIONS_URL = "/api/shipyard/prewarehouse/in-stock-locations"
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
FORBIDDEN_QUANTITY_PREFIXES = (
    "listed_quantity",
    "difference_quantity",
    "inventory_quantity",
    "outbound_quantity",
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
    worksheet.append(HEADERS)
    for row in rows:
        worksheet.append([row.get(label) for label in HEADERS])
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


def _row(
    ship_no,
    pallet_no,
    item_name,
    *,
    drawing_no="D-B143",
    unit="件",
    listed="5",
    delivery_note_no=None,
    po_no="PO-B143",
    po_line_no="10",
    change_order_no="CO-B143",
    supplier="供应商-B143",
    receipt_date=date(2026, 12, 20),
    storage_location="SOURCE-LOC-B143",
    remark="备注-B143",
):
    return {
        "工程号（船号）": ship_no,
        "托盘号": pallet_no,
        "托盘描述": None,
        "图号": drawing_no,
        "物资名称": item_name,
        "单位": unit,
        "重量(kg)": None,
        "到货数量": listed,
        "送货单号": delivery_note_no,
        "PO号": po_no,
        "PO行号": po_line_no,
        "改单号": change_order_no,
        "供应商": supplier,
        "收货日期": receipt_date,
        "存放位置": storage_location,
        "备注": remark,
    }


def _import(client, headers, rows, *, warehouse_id=1, filename="B143.xlsx"):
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


def _groups(client, headers, *, warehouse_id=1):
    response = client.get(
        GROUPS_URL,
        query_string={"warehouse_id": warehouse_id, "limit": 200},
        headers=headers,
    )
    assert response.status_code == 200, response.get_json()
    return {
        group["pallet_no"]: group["group_id"]
        for group in response.get_json()["pallet_groups"]
    }


def _group_id(client, headers, pallet_no, *, warehouse_id=1):
    return _groups(client, headers, warehouse_id=warehouse_id)[pallet_no]


def _receive(
    client,
    headers,
    group_id,
    actuals,
    *,
    location="LOC-B143",
    note=None,
):
    detail = client.get(f"{GROUPS_URL}/{group_id}", headers=headers)
    assert detail.status_code == 200, detail.get_json()
    items = detail.get_json()["items"]
    assert len(items) == len(actuals)
    response = client.post(
        f"{GROUPS_URL}/{group_id}/receipts",
        json={
            "actual_storage_location": location,
            "note": note,
            "items": [
                {"item_id": item["item_id"], "actual_quantity": actual}
                for item, actual in zip(items, actuals)
            ],
        },
        headers=headers,
    )
    assert response.status_code == 201, response.get_json()
    return response.get_json()


def _list(client, headers, **query):
    query.setdefault("warehouse_id", 1)
    response = client.get(
        OBJECTS_URL,
        query_string=query,
        headers=headers,
    )
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _locations(client, headers, **query):
    query.setdefault("warehouse_id", 1)
    response = client.get(
        LOCATIONS_URL,
        query_string=query,
        headers=headers,
    )
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _detail(client, headers, group_id):
    return client.get(f"{OBJECTS_URL}/{group_id}", headers=headers)


def _pallet_nos(payload):
    return {obj["pallet_no"] for obj in payload["objects"]}


def _all_keys(value):
    if isinstance(value, dict):
        for key, child in value.items():
            yield key
            yield from _all_keys(child)
    elif isinstance(value, list):
        for child in value:
            yield from _all_keys(child)


def _assert_no_legacy_quantity_fields(payload):
    offending = {
        key
        for key in _all_keys(payload)
        if key.startswith(FORBIDDEN_QUANTITY_PREFIXES)
    }
    assert offending == set()


def _decimal_sum(values):
    return sum((Decimal(value) for value in values), Decimal("0"))


def _assert_reconciliation(client, headers, *, warehouse_id=1, base_query=None):
    base_query = dict(base_query or {})
    listed = _list(
        client,
        headers,
        warehouse_id=warehouse_id,
        limit=200,
        **base_query,
    )
    located = _locations(
        client,
        headers,
        warehouse_id=warehouse_id,
        **base_query,
    )
    objects = listed["objects"]
    buckets = located["locations"]
    assert listed["warehouse_id"] == located["warehouse_id"] == warehouse_id
    assert listed["total"] == len(objects)
    assert located["total"] == len(buckets)
    assert sum(bucket["object_count"] for bucket in buckets) == listed["total"]
    assert sum(bucket["item_count"] for bucket in buckets) == sum(
        obj["item_count"] for obj in objects
    )
    assert _decimal_sum(
        bucket["actual_quantity_total"] for bucket in buckets
    ) == _decimal_sum(obj["actual_quantity_total"] for obj in objects)

    non_null = [
        bucket["actual_storage_location"]
        for bucket in buckets
        if bucket["actual_storage_location"] is not None
    ]
    assert non_null == sorted(non_null)
    if any(
        bucket["actual_storage_location"] is None for bucket in buckets
    ):
        assert buckets[-1]["actual_storage_location"] is None

    for bucket in buckets:
        bucket_query = dict(base_query)
        if bucket["actual_storage_location"] is None:
            bucket_query["location_missing"] = "true"
        else:
            bucket_query["actual_storage_location"] = [
                bucket["actual_storage_location"]
            ]
        matched = _list(
            client,
            headers,
            warehouse_id=warehouse_id,
            limit=200,
            **bucket_query,
        )
        assert matched["total"] == bucket["object_count"]
    return listed, located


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
    username = f"prewarehouse-b143-{token}"
    password = f"B143-{token}-Zz1!"
    created = client.post(
        "/api/admin/users",
        json={
            "username": username,
            "password": password,
            "full_name": f"B143 {role} stock reader",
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


def test_in_stock_requires_receipt_and_positive_actuals_and_detail_is_positive_only(
    client, auth_headers
):
    imported = _import(
        client,
        auth_headers,
        [
            _row(
                "H-B143-MIX",
                "P-B143-MIX",
                "乙钢管",
                drawing_no="DRW-MIX-1",
                delivery_note_no="DN-MIX-1",
                po_no="PO-MIX-1",
                po_line_no="11",
                change_order_no="CO-MIX-1",
                supplier="供-MIX-1",
                receipt_date=date(2026, 12, 20),
                storage_location="来源库位-MIX",
                remark="备注-MIX-1",
            ),
            _row(
                "H-B143-MIX",
                "P-B143-MIX",
                "甲钢管",
                drawing_no="DRW-MIX-2",
                delivery_note_no="DN-MIX-2",
                storage_location="来源库位-MIX",
            ),
            _row(
                "H-B143-MIX",
                "P-B143-MIX",
                "乙钢管",
                drawing_no="DRW-MIX-3",
                unit="米",
                delivery_note_no="DN-MIX-3",
                po_no="PO-MIX-3",
                po_line_no="33",
                change_order_no="CO-MIX-3",
                supplier="供-MIX-3",
                receipt_date=date(2026, 12, 21),
                storage_location="来源库位-MIX",
                remark="备注-MIX-3",
            ),
            _row(
                "H-B143-MIX",
                "P-B143-MIX",
                "丙钢管",
                drawing_no="DRW-MIX-4",
                delivery_note_no="DN-MIX-4",
                storage_location="来源库位-MIX",
            ),
        ],
        filename="B143混合正负.xlsx",
    )
    mixed_id = _group_id(client, auth_headers, "P-B143-MIX")
    receipt = _receive(
        client,
        auth_headers,
        mixed_id,
        ["1", "0", "2.5", "2"],
        location="实际库位-MIX",
        note="实收备注-MIX",
    )

    _import(
        client,
        auth_headers,
        [_row("H-B143-ZERO", "P-B143-ZERO", "零实收物资")],
        filename="B143全零.xlsx",
    )
    zero_id = _group_id(client, auth_headers, "P-B143-ZERO")
    _receive(client, auth_headers, zero_id, ["0"], location="LOC-ZERO")

    _import(
        client,
        auth_headers,
        [_row("H-B143-NORCPT", "P-B143-NORCPT", "只有实际数无实收头")],
        filename="B143无实收头.xlsx",
    )
    unreceived_id = _group_id(client, auth_headers, "P-B143-NORCPT")
    _sql_exec(
        "UPDATE shipyard_prewarehouse_items SET actual_quantity = 7 "
        "WHERE group_id = %s",
        (unreceived_id,),
    )
    assert _sql_one(
        "SELECT COUNT(*) FROM shipyard_prewarehouse_receipts "
        "WHERE group_id = %s",
        (unreceived_id,),
    )[0] == 0

    listed = _list(client, auth_headers)
    assert listed["warehouse_id"] == 1
    assert listed["limit"] == 50
    assert listed["offset"] == 0
    assert listed["total"] == 1
    assert len(listed["objects"]) == 1
    obj = listed["objects"][0]
    assert obj["object_type"] == "PALLET_GROUP"
    assert obj["object_id"] == obj["group_id"] == mixed_id
    assert obj["has_pallet"] is True
    assert obj["ship_no"] == "H-B143-MIX"
    assert obj["pallet_no"] == "P-B143-MIX"
    assert obj["actual_storage_location"] == "实际库位-MIX"
    assert obj["item_count"] == 3
    assert obj["actual_quantity_total"] == "5.5000"
    assert obj["item_names"] == ["乙钢管", "丙钢管"]
    assert obj["received_by"] == "admin"
    assert isinstance(obj["received_at"], str)
    assert obj["import_id"] == imported["import_id"]
    assert obj["source_file_name"] == "B143混合正负.xlsx"
    _assert_no_legacy_quantity_fields(listed)

    detail_response = _detail(client, auth_headers, mixed_id)
    assert detail_response.status_code == 200
    detail = detail_response.get_json()
    assert set(detail) == {
        "object",
        "items",
        "receipt",
        "registration",
        "sources",
        "source",
    }
    assert detail["object"] == obj
    assert len(detail["items"]) == 3
    assert [item["item_name"] for item in detail["items"]] == [
        "乙钢管",
        "乙钢管",
        "丙钢管",
    ]
    assert [item["actual_quantity"] for item in detail["items"]] == [
        "1.0000",
        "2.5000",
        "2.0000",
    ]
    assert [item["source_row_no"] for item in detail["items"]] == sorted(
        item["source_row_no"] for item in detail["items"]
    )
    assert all(item["group_id"] == mixed_id for item in detail["items"])
    assert all("甲钢管" != item["item_name"] for item in detail["items"])
    assert detail["items"][0]["drawing_no"] == "DRW-MIX-1"
    assert detail["items"][0]["unit"] == "件"
    assert detail["items"][0]["delivery_note_no"] == "DN-MIX-1"
    assert detail["items"][0]["po_no"] == "PO-MIX-1"
    assert detail["items"][0]["po_line_no"] == "11"
    assert detail["items"][0]["change_order_no"] == "CO-MIX-1"
    assert detail["items"][0]["supplier"] == "供-MIX-1"
    assert detail["items"][0]["receipt_date"] == "2026-12-20"
    assert detail["items"][0]["remark"] == "备注-MIX-1"
    assert detail["items"][1]["unit"] == "米"
    assert detail["items"][1]["receipt_date"] == "2026-12-21"
    assert detail["items"][1]["remark"] == "备注-MIX-3"
    assert detail["receipt"]["receipt_id"] == receipt["receipt"]["receipt_id"]
    assert detail["receipt"]["received_by"] == "admin"
    assert detail["receipt"]["received_at"] == obj["received_at"]
    assert detail["receipt"]["actual_storage_location"] == "实际库位-MIX"
    assert detail["receipt"]["note"] == "实收备注-MIX"
    assert detail["source"] == {
        "import_id": imported["import_id"],
        "source_file_name": "B143混合正负.xlsx",
        "source_sheet_name": "交货明细",
        "imported_by": "admin",
        "imported_at": detail["source"]["imported_at"],
    }
    _assert_no_legacy_quantity_fields(detail)

    for excluded_id in (zero_id, unreceived_id):
        excluded = _detail(client, auth_headers, excluded_id)
        assert excluded.status_code == 404, excluded.get_json()
        assert excluded.get_json()["error"] == "prewarehouse_pallet_not_found"


def test_legacy_null_location_remains_an_unrecorded_bucket_without_source_fallback(
    client, auth_headers
):
    _import(
        client,
        auth_headers,
        [
            _row(
                "H-B143-LEGACY",
                "P-B143-LEGACY",
                "旧实收物资",
                storage_location="来源库位不可当实际库位",
            )
        ],
        filename="B143旧实收.xlsx",
    )
    legacy_id = _group_id(client, auth_headers, "P-B143-LEGACY")
    _receive(
        client,
        auth_headers,
        legacy_id,
        ["4"],
        location="TEMP-LOC-TO-NULL",
    )
    _sql_exec(
        "UPDATE shipyard_prewarehouse_receipts "
        "SET actual_storage_location = NULL WHERE group_id = %s",
        (legacy_id,),
    )

    _import(
        client,
        auth_headers,
        [_row("H-B143-RECORDED", "P-B143-RECORDED", "已记录库位物资")],
        filename="B143实际库位.xlsx",
    )
    recorded_id = _group_id(client, auth_headers, "P-B143-RECORDED")
    _receive(client, auth_headers, recorded_id, ["2"], location="A-记录库位")

    listed, located = _assert_reconciliation(client, auth_headers)
    assert listed["total"] == 2
    by_pallet = {obj["pallet_no"]: obj for obj in listed["objects"]}
    assert by_pallet["P-B143-LEGACY"]["actual_storage_location"] is None
    assert by_pallet["P-B143-RECORDED"]["actual_storage_location"] == "A-记录库位"
    assert located["locations"] == [
        {
            "actual_storage_location": "A-记录库位",
            "object_count": 1,
            "item_count": 1,
            "actual_quantity_total": "2.0000",
        },
        {
            "actual_storage_location": None,
            "object_count": 1,
            "item_count": 1,
            "actual_quantity_total": "4.0000",
        },
    ]
    only_missing = _list(client, auth_headers, location_missing="true")
    assert _pallet_nos(only_missing) == {"P-B143-LEGACY"}
    assert only_missing["total"] == 1
    missing_false_without_location = _list(
        client, auth_headers, location_missing="false"
    )
    assert missing_false_without_location["total"] == 2
    _assert_no_legacy_quantity_fields(listed)
    _assert_no_legacy_quantity_fields(located)


def test_in_stock_objects_pagination_is_stable_and_does_not_repeat_or_drop(
    client, auth_headers
):
    rows = [
        _row(f"H-B143-PAGE-{index}", f"P-B143-PAGE-{index}", f"分页物资{index}")
        for index in range(1, 5)
    ]
    _import(client, auth_headers, rows, filename="B143分页.xlsx")
    ids = {
        index: _group_id(
            client, auth_headers, f"P-B143-PAGE-{index}"
        )
        for index in range(1, 5)
    }
    for index in range(1, 5):
        _receive(
            client,
            auth_headers,
            ids[index],
            [str(index)],
            location="LOC-PAGE",
        )
    time_a = datetime(2026, 12, 21, 8, 0, tzinfo=timezone.utc)
    time_b = datetime(2026, 12, 21, 8, 0, tzinfo=timezone.utc)
    _sql_exec(
        "UPDATE shipyard_prewarehouse_receipts SET received_at = %s "
        "WHERE group_id = %s",
        (time_a, ids[1]),
    )
    _sql_exec(
        "UPDATE shipyard_prewarehouse_receipts SET received_at = %s "
        "WHERE group_id = %s",
        (time_b, ids[2]),
    )
    _sql_exec(
        "UPDATE shipyard_prewarehouse_receipts SET received_at = %s "
        "WHERE group_id = %s",
        (datetime(2026, 12, 22, 9, 0, tzinfo=timezone.utc), ids[3]),
    )
    _sql_exec(
        "UPDATE shipyard_prewarehouse_receipts SET received_at = %s "
        "WHERE group_id = %s",
        (datetime(2026, 12, 20, 7, 0, tzinfo=timezone.utc), ids[4]),
    )
    tied = sorted([ids[1], ids[2]])
    expected = [ids[3], tied[0], tied[1], ids[4]]

    first = _list(client, auth_headers, limit=2, offset=0)
    second = _list(client, auth_headers, limit=2, offset=2)
    again = _list(client, auth_headers, limit=2, offset=0)
    tail = _list(client, auth_headers, limit=2, offset=3)
    beyond = _list(client, auth_headers, limit=2, offset=4)
    all_rows = _list(client, auth_headers, limit=200, offset=0)
    assert first["total"] == second["total"] == all_rows["total"] == 4
    assert first["limit"] == second["limit"] == 2
    assert first["offset"] == 0 and second["offset"] == 2
    assert first["objects"] == again["objects"]
    combined = first["objects"] + second["objects"]
    assert [obj["group_id"] for obj in combined] == expected
    assert [obj["group_id"] for obj in all_rows["objects"]] == expected
    assert len({obj["group_id"] for obj in combined}) == 4
    assert [obj["group_id"] for obj in tail["objects"]] == expected[3:]
    assert beyond["objects"] == [] and beyond["total"] == 4


def test_search_is_literal_case_insensitive_and_selects_objects_not_rows(
    client, auth_headers
):
    _import(
        client,
        auth_headers,
        [
            _row(
                "H-B143-CaseShip",
                "P-B143-SearchA",
                "AlphaPipe 钢管",
                drawing_no="DRW-ALPHA",
                delivery_note_no="DN-SEARCH-A",
                storage_location="SOURCE-ONLY-SECRET",
                remark="REMARK-ONLY-SECRET",
            ),
            _row(
                "H-B143-CaseShip",
                "P-B143-SearchA",
                "第二物资",
                drawing_no="DRW-SECOND",
                delivery_note_no="DN-SEARCH-A2",
                storage_location="SOURCE-ONLY-SECRET",
            ),
            _row(
                "H-B143-CaseShip",
                "P-B143-SearchA",
                "BetaZero 零行",
                drawing_no="DRW-BETA",
                delivery_note_no="DN-SEARCH-ZERO",
                storage_location="SOURCE-ONLY-SECRET",
            ),
        ],
        filename="B143搜索主组.xlsx",
    )
    _import(
        client,
        auth_headers,
        [
            _row(
                "H-B143-PCT",
                "P-B143-PCT",
                "含%百分号",
                drawing_no="D-PCT",
                delivery_note_no="DN-SEARCH-PCT",
            )
        ],
        filename="B143百分号.xlsx",
    )
    _import(
        client,
        auth_headers,
        [
            _row(
                "H-B143-USCORE",
                "P-B143-USCORE",
                "含_下划线",
                drawing_no="D-USCORE",
                delivery_note_no="DN-SEARCH-USCORE",
            )
        ],
        filename="B143下划线.xlsx",
    )
    _import(
        client,
        auth_headers,
        [
            _row(
                "H-B143-OTHER",
                "P-B143-OTHER",
                "含X百分号",
                drawing_no="D-OTHER",
                delivery_note_no="DN-SEARCH-OTHER",
            )
        ],
        filename="B143非百分号.xlsx",
    )
    main_id = _group_id(client, auth_headers, "P-B143-SearchA")
    _receive(
        client,
        auth_headers,
        main_id,
        ["2", "3", "0"],
        location="LOC-SEARCH-A",
    )
    pct_id = _group_id(client, auth_headers, "P-B143-PCT")
    _receive(client, auth_headers, pct_id, ["1"], location="LOC-PCT")
    underscore_id = _group_id(client, auth_headers, "P-B143-USCORE")
    _receive(client, auth_headers, underscore_id, ["1"], location="LOC-USCORE")
    other_id = _group_id(client, auth_headers, "P-B143-OTHER")
    _receive(client, auth_headers, other_id, ["1"], location="LOC-OTHER")

    for query in (
        "alphapipe",
        "ALPHAPIPE",
        "  钢管  ",
        "h-b143-caseship",
        "p-b143-searcha",
        "drw-second",
    ):
        found = _list(client, auth_headers, q=query, limit=200)
        assert found["total"] == 1, query
        assert found["objects"][0]["group_id"] == main_id, query
        assert found["objects"][0]["item_count"] == 2, query
        assert found["objects"][0]["actual_quantity_total"] == "5.0000"
        assert found["objects"][0]["item_names"] == ["AlphaPipe 钢管", "第二物资"]
    queried_detail = _detail(client, auth_headers, main_id).get_json()
    assert len(queried_detail["items"]) == 2
    assert {row["item_name"] for row in queried_detail["items"]} == {
        "AlphaPipe 钢管",
        "第二物资",
    }

    assert _list(client, auth_headers, q="betazero")["total"] == 0
    assert _list(client, auth_headers, q="DRW-BETA")["total"] == 0
    assert _list(client, auth_headers, q="SOURCE-ONLY-SECRET")["total"] == 0
    assert _list(client, auth_headers, q="REMARK-ONLY-SECRET")["total"] == 0
    assert _pallet_nos(_list(client, auth_headers, q="%")) == {"P-B143-PCT"}
    assert _pallet_nos(_list(client, auth_headers, q="_")) == {"P-B143-USCORE"}
    assert _list(client, auth_headers, q="   ")["total"] == 4


def test_filters_or_within_dimension_and_across_dimensions_and_reconcile(
    client, auth_headers
):
    first_import = _import(
        client,
        auth_headers,
        [
            _row(
                "H-B143-F1",
                "P-B143-F1",
                "过滤物资一",
                drawing_no="D-F1",
                delivery_note_no="DN-ONE",
            ),
            _row(
                "H-B143-F1",
                "P-B143-F1",
                "过滤物资一零行",
                drawing_no="D-F1-Z",
                delivery_note_no="DN-ZERO",
            ),
        ],
        filename="B143过滤一.xlsx",
    )
    second_import = _import(
        client,
        auth_headers,
        [
            _row(
                "H-B143-F2",
                "P-B143-F2",
                "过滤物资二",
                drawing_no="D-F2",
                delivery_note_no="DN-TWO",
            )
        ],
        filename="B143过滤二.xlsx",
    )
    third_import = _import(
        client,
        auth_headers,
        [
            _row(
                "H-B143-F3",
                "P-B143-F3",
                "过滤物资三",
                drawing_no="D-F3",
                delivery_note_no="DN-THREE",
            ),
            _row(
                "H-B143-F4",
                "P-B143-F4",
                "过滤物资四甲",
                drawing_no="D-F4-A",
                delivery_note_no="DN-FOUR-A",
            ),
            _row(
                "H-B143-F4",
                "P-B143-F4",
                "过滤物资四乙",
                drawing_no="D-F4-B",
                delivery_note_no="DN-FOUR-B",
            ),
        ],
        filename="B143过滤三四.xlsx",
    )
    ids = {
        pallet: _group_id(client, auth_headers, pallet)
        for pallet in ("P-B143-F1", "P-B143-F2", "P-B143-F3", "P-B143-F4")
    }
    _receive(
        client,
        auth_headers,
        ids["P-B143-F1"],
        ["1", "0"],
        location="LOC-F1",
    )
    _receive(
        client,
        auth_headers,
        ids["P-B143-F2"],
        ["2"],
        location="LOC-F2",
    )
    _receive(
        client,
        auth_headers,
        ids["P-B143-F3"],
        ["3"],
        location="TEMP-F3",
    )
    _sql_exec(
        "UPDATE shipyard_prewarehouse_receipts "
        "SET actual_storage_location = NULL WHERE group_id = %s",
        (ids["P-B143-F3"],),
    )
    _receive(
        client,
        auth_headers,
        ids["P-B143-F4"],
        ["1", "3"],
        location="LOC-F1",
    )

    default_list, default_locations = _assert_reconciliation(
        client, auth_headers
    )
    assert default_list["total"] == 4
    assert default_locations["locations"] == [
        {
            "actual_storage_location": "LOC-F1",
            "object_count": 2,
            "item_count": 3,
            "actual_quantity_total": "5.0000",
        },
        {
            "actual_storage_location": "LOC-F2",
            "object_count": 1,
            "item_count": 1,
            "actual_quantity_total": "2.0000",
        },
        {
            "actual_storage_location": None,
            "object_count": 1,
            "item_count": 1,
            "actual_quantity_total": "3.0000",
        },
    ]
    assert default_locations["total"] == 3

    assert _pallet_nos(
        _list(client, auth_headers, actual_storage_location=["LOC-F1"])
    ) == {"P-B143-F1", "P-B143-F4"}
    assert _pallet_nos(
        _list(
            client,
            auth_headers,
            actual_storage_location=[" LOC-F1 ", "", "   "],
        )
    ) == {"P-B143-F1", "P-B143-F4"}
    assert _pallet_nos(
        _list(client, auth_headers, location_missing="true")
    ) == {"P-B143-F3"}
    assert _pallet_nos(
        _list(
            client,
            auth_headers,
            actual_storage_location=["LOC-F1", "LOC-F2"],
        )
    ) == {"P-B143-F1", "P-B143-F2", "P-B143-F4"}
    assert _pallet_nos(
        _list(
            client,
            auth_headers,
            actual_storage_location=["LOC-F1", "LOC-F2"],
            location_missing="true",
        )
    ) == {"P-B143-F1", "P-B143-F2", "P-B143-F3", "P-B143-F4"}
    assert _pallet_nos(
        _list(
            client,
            auth_headers,
            actual_storage_location=["LOC-F1"],
            location_missing="false",
        )
    ) == {"P-B143-F1", "P-B143-F4"}

    assert _pallet_nos(
        _list(
            client,
            auth_headers,
            delivery_note_no=["DN-TWO", "DN-FOUR-B"],
        )
    ) == {"P-B143-F2", "P-B143-F4"}
    assert _pallet_nos(
        _list(client, auth_headers, delivery_note_no=["DN-FOUR-A"])
    ) == {"P-B143-F4"}
    assert _list(client, auth_headers, delivery_note_no="DN-ZERO")["total"] == 0
    assert _list(client, auth_headers, delivery_note_no="DN-TW")["total"] == 0
    assert _pallet_nos(
        _list(
            client,
            auth_headers,
            delivery_note_no=["", " DN-TWO "],
            actual_storage_location=["LOC-F2"],
        )
    ) == {"P-B143-F2"}

    assert _pallet_nos(
        _list(
            client,
            auth_headers,
            import_id=[first_import["import_id"], third_import["import_id"]],
        )
    ) == {"P-B143-F1", "P-B143-F3", "P-B143-F4"}
    assert _pallet_nos(
        _list(
            client,
            auth_headers,
            import_id=[
                second_import["import_id"].upper(),
                third_import["import_id"],
            ],
            location_missing="false",
        )
    ) == {"P-B143-F2", "P-B143-F3", "P-B143-F4"}
    assert _list(client, auth_headers, import_id=str(uuid.uuid4()))["total"] == 0

    assert _pallet_nos(
        _list(
            client,
            auth_headers,
            actual_storage_location=["LOC-F1"],
            delivery_note_no=["DN-FOUR-B"],
        )
    ) == {"P-B143-F4"}
    assert _pallet_nos(
        _list(
            client,
            auth_headers,
            actual_storage_location=["LOC-F1"],
            import_id=[third_import["import_id"]],
            delivery_note_no=["DN-FOUR-B"],
        )
    ) == {"P-B143-F4"}
    assert _list(
        client,
        auth_headers,
        q="过滤物资四",
        actual_storage_location=["LOC-F2"],
    )["total"] == 0
    assert _pallet_nos(
        _list(
            client,
            auth_headers,
            q="过滤物资四",
            actual_storage_location=["LOC-F1"],
            has_pallet="true",
        )
    ) == {"P-B143-F4"}

    assert _list(client, auth_headers, has_pallet="false") == {
        "warehouse_id": 1,
        "objects": [],
        "total": 0,
        "limit": 50,
        "offset": 0,
    }
    assert _list(client, auth_headers, has_pallet="true")["total"] == 4
    assert _list(client, auth_headers, has_pallet="")["total"] == 4
    assert _locations(client, auth_headers, has_pallet="false") == {
        "warehouse_id": 1,
        "locations": [],
        "total": 0,
    }

    _assert_reconciliation(
        client, auth_headers, base_query={"q": "过滤物资四"}
    )
    _assert_reconciliation(
        client,
        auth_headers,
        base_query={"delivery_note_no": ["DN-FOUR-B"]},
    )
    _assert_reconciliation(
        client,
        auth_headers,
        base_query={
            "import_id": [first_import["import_id"], third_import["import_id"]]
        },
    )
    _assert_reconciliation(
        client, auth_headers, base_query={"has_pallet": "true"}
    )
    _assert_reconciliation(
        client, auth_headers, base_query={"has_pallet": "false"}
    )
    _assert_no_legacy_quantity_fields(default_list)
    _assert_no_legacy_quantity_fields(default_locations)


def test_same_ship_pallet_and_location_in_two_warehouses_do_not_mix(
    client, auth_headers
):
    _import(
        client,
        auth_headers,
        [_row("H-B143-SAME", "P-B143-SAME", "同仓隔离一", listed="9")],
        warehouse_id=1,
        filename="B143同仓一.xlsx",
    )
    _import(
        client,
        auth_headers,
        [_row("H-B143-SAME", "P-B143-SAME", "同仓隔离二", listed="9")],
        warehouse_id=2,
        filename="B143同仓二.xlsx",
    )
    first_id = _group_id(client, auth_headers, "P-B143-SAME", warehouse_id=1)
    second_id = _group_id(client, auth_headers, "P-B143-SAME", warehouse_id=2)
    assert first_id != second_id
    _receive(
        client, auth_headers, first_id, ["2"], location="LOC-B143-SAME"
    )
    _receive(
        client, auth_headers, second_id, ["5"], location="LOC-B143-SAME"
    )

    first = _list(client, auth_headers, warehouse_id=1, q="H-B143-SAME")
    second = _list(client, auth_headers, warehouse_id=2, q="H-B143-SAME")
    assert first["total"] == second["total"] == 1
    assert [obj["group_id"] for obj in first["objects"]] == [first_id]
    assert [obj["group_id"] for obj in second["objects"]] == [second_id]
    assert first["objects"][0]["actual_quantity_total"] == "2.0000"
    assert second["objects"][0]["actual_quantity_total"] == "5.0000"
    first_payload, first_locations = _assert_reconciliation(
        client, auth_headers, warehouse_id=1
    )
    second_payload, second_locations = _assert_reconciliation(
        client, auth_headers, warehouse_id=2
    )
    assert first_locations["locations"] == [
        {
            "actual_storage_location": "LOC-B143-SAME",
            "object_count": 1,
            "item_count": 1,
            "actual_quantity_total": "2.0000",
        }
    ]
    assert second_locations["locations"] == [
        {
            "actual_storage_location": "LOC-B143-SAME",
            "object_count": 1,
            "item_count": 1,
            "actual_quantity_total": "5.0000",
        }
    ]
    assert first_payload["objects"][0]["group_id"] == first_id
    assert second_payload["objects"][0]["group_id"] == second_id


def test_new_read_model_ignores_nonzero_outbound_and_old_inventory(
    client, auth_headers
):
    _import(
        client,
        auth_headers,
        [_row("H-B143-OLD", "P-B143-OLD", "旧库存反例物资", listed="10")],
        filename="B143旧库存反例.xlsx",
    )
    group_id = _group_id(client, auth_headers, "P-B143-OLD")
    _receive(client, auth_headers, group_id, ["5"], location="LOC-OLD")
    _sql_exec(
        "UPDATE shipyard_prewarehouse_items SET outbound_quantity = 100 "
        "WHERE group_id = %s",
        (group_id,),
    )
    old_inventory = _sql_one(
        "SELECT outbound_quantity, inventory_quantity "
        "FROM shipyard_prewarehouse_items WHERE group_id = %s",
        (group_id,),
    )
    assert old_inventory == (Decimal("100.0000"), Decimal("-95.0000"))

    listed, located = _assert_reconciliation(client, auth_headers)
    obj = listed["objects"][0]
    assert listed["total"] == 1
    assert obj["group_id"] == group_id
    assert obj["item_count"] == 1
    assert obj["actual_quantity_total"] == "5.0000"
    assert located["locations"][0]["actual_quantity_total"] == "5.0000"
    detail = _detail(client, auth_headers, group_id).get_json()
    assert detail["items"][0]["actual_quantity"] == "5.0000"
    assert detail["object"]["actual_quantity_total"] == "5.0000"
    _assert_no_legacy_quantity_fields(listed)
    _assert_no_legacy_quantity_fields(located)
    _assert_no_legacy_quantity_fields(detail)


def test_in_stock_reads_require_login_permission_scope_and_validate_params(
    client, auth_headers, app
):
    _import(
        client,
        auth_headers,
        [
            _row("H-B143-PERM-RECV", "P-B143-PERM-RECV", "权限已实收"),
            _row("H-B143-PERM-UNRECV", "P-B143-PERM-UNRECV", "权限未实收"),
            _row("H-B143-PERM-ZERO", "P-B143-PERM-ZERO", "权限零实收"),
        ],
        filename="B143权限一.xlsx",
    )
    received_id = _group_id(client, auth_headers, "P-B143-PERM-RECV")
    unreceived_id = _group_id(client, auth_headers, "P-B143-PERM-UNRECV")
    zero_id = _group_id(client, auth_headers, "P-B143-PERM-ZERO")
    assert len({received_id, unreceived_id, zero_id}) == 3
    _receive(
        client, auth_headers, received_id, ["2"], location="LOC-PERM-RECV"
    )
    _receive(client, auth_headers, zero_id, ["0"], location="LOC-PERM-ZERO")
    _import(
        client,
        auth_headers,
        [_row("H-B143-PERM-W2", "P-B143-PERM-W2", "权限外仓")],
        warehouse_id=2,
        filename="B143权限二.xlsx",
    )
    foreign_id = _group_id(
        client, auth_headers, "P-B143-PERM-W2", warehouse_id=2
    )
    _receive(
        client, auth_headers, foreign_id, ["3"], location="LOC-PERM-W2"
    )

    anonymous = app.test_client()
    anonymous_list_query = {"warehouse_id": 1}
    for url, query in (
        (OBJECTS_URL, anonymous_list_query),
        (LOCATIONS_URL, anonymous_list_query),
        (f"{OBJECTS_URL}/{received_id}", None),
    ):
        assert anonymous.get(url, query_string=query).status_code == 401

    no_page = _create_role_user(
        client,
        auth_headers,
        role="USER",
        page_keys=[],
        warehouse_ids=[1],
    )
    for url, query in (
        (OBJECTS_URL, {"warehouse_id": 1}),
        (LOCATIONS_URL, {"warehouse_id": 1}),
        (f"{OBJECTS_URL}/{received_id}", None),
    ):
        denied = client.get(url, query_string=query, headers=no_page)
        assert denied.status_code == 403, denied.get_json()

    scoped = _create_role_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    own_list = client.get(
        OBJECTS_URL, query_string={"warehouse_id": 1}, headers=scoped
    )
    assert own_list.status_code == 200
    assert own_list.get_json()["total"] == 1
    assert own_list.get_json()["objects"][0]["group_id"] == received_id
    own_locations = client.get(
        LOCATIONS_URL, query_string={"warehouse_id": 1}, headers=scoped
    )
    assert own_locations.status_code == 200
    assert own_locations.get_json()["total"] == 1
    own_detail = _detail(client, scoped, received_id)
    assert own_detail.status_code == 200
    assert own_detail.get_json()["object"]["group_id"] == received_id

    for url, query in (
        (OBJECTS_URL, {"warehouse_id": 2}),
        (LOCATIONS_URL, {"warehouse_id": 2}),
    ):
        forbidden = client.get(url, query_string=query, headers=scoped)
        assert forbidden.status_code == 403, forbidden.get_json()
        assert forbidden.get_json() == {
            "error": "Access denied for this warehouse"
        }
    assert _detail(client, scoped, foreign_id).status_code == 403
    assert _detail(client, scoped, foreign_id).get_json() == {
        "error": "Access denied for this warehouse"
    }
    unknown_scoped = _detail(client, scoped, str(uuid.uuid4()))
    assert unknown_scoped.status_code == 403
    assert unknown_scoped.get_json() == {
        "error": "Access denied for this warehouse"
    }
    for own_not_in_stock in (unreceived_id, zero_id):
        not_found = _detail(client, scoped, own_not_in_stock)
        assert not_found.status_code == 404, not_found.get_json()
        assert not_found.get_json()["error"] == "prewarehouse_pallet_not_found"

    for unknown_like in (str(uuid.uuid4()), unreceived_id, zero_id):
        not_found = _detail(client, auth_headers, unknown_like)
        assert not_found.status_code == 404, not_found.get_json()
        assert not_found.get_json()["error"] == "prewarehouse_pallet_not_found"
    assert _detail(client, auth_headers, foreign_id).status_code == 200

    invalid_objects_queries = [
        {},
        {"warehouse_id": ""},
        {"warehouse_id": "abc"},
        {"warehouse_id": "1.5"},
        {"warehouse_id": 1, "limit": "0"},
        {"warehouse_id": 1, "limit": "201"},
        {"warehouse_id": 1, "limit": "abc"},
        {"warehouse_id": 1, "offset": "-1"},
        {"warehouse_id": 1, "offset": "abc"},
        {"warehouse_id": 1, "has_pallet": "TRUE"},
        {"warehouse_id": 1, "has_pallet": "yes"},
        {"warehouse_id": 1, "has_pallet": "1"},
        {"warehouse_id": 1, "location_missing": "TRUE"},
        {"warehouse_id": 1, "location_missing": "yes"},
        {"warehouse_id": 1, "location_missing": "1"},
        {"warehouse_id": 1, "import_id": "not-a-uuid"},
        {
            "warehouse_id": 1,
            "import_id": [
                "00000000-0000-0000-0000-000000000000",
                "not-a-uuid",
            ],
        },
    ]
    for query in invalid_objects_queries:
        response = client.get(
            OBJECTS_URL, query_string=query, headers=auth_headers
        )
        assert response.status_code == 400, (query, response.get_json())

    invalid_location_queries = [
        {},
        {"warehouse_id": ""},
        {"warehouse_id": "abc"},
        {"warehouse_id": "1.5"},
        {"warehouse_id": 1, "has_pallet": "TRUE"},
        {"warehouse_id": 1, "has_pallet": "yes"},
        {"warehouse_id": 1, "has_pallet": "1"},
        {"warehouse_id": 1, "import_id": "not-a-uuid"},
    ]
    for query in invalid_location_queries:
        response = client.get(
            LOCATIONS_URL, query_string=query, headers=auth_headers
        )
        assert response.status_code == 400, (query, response.get_json())

    for unknown_filter in (
        {"q": "不存在的搜索词"},
        {"actual_storage_location": "不存在的库位"},
        {"delivery_note_no": "不存在的送货单"},
        {"import_id": str(uuid.uuid4())},
        {"location_missing": "true"},
    ):
        response = client.get(
            OBJECTS_URL,
            query_string={"warehouse_id": 1, **unknown_filter},
            headers=auth_headers,
        )
        assert response.status_code == 200, response.get_json()
        assert response.get_json()["objects"] == []
        assert response.get_json()["total"] == 0
    for unknown_filter in (
        {"q": "不存在的搜索词"},
        {"delivery_note_no": "不存在的送货单"},
        {"import_id": str(uuid.uuid4())},
    ):
        response = client.get(
            LOCATIONS_URL,
            query_string={"warehouse_id": 1, **unknown_filter},
            headers=auth_headers,
        )
        assert response.status_code == 200, response.get_json()
        assert response.get_json()["locations"] == []
        assert response.get_json()["total"] == 0

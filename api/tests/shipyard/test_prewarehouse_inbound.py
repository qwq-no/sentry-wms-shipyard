"""B130: prewarehouse v1 pallet-based delivery-detail import and reads."""

from __future__ import annotations

import hashlib
import os
import uuid
from datetime import date
from decimal import Decimal
from io import BytesIO
from pathlib import Path

import psycopg2
import pytest
from openpyxl import Workbook

from db_test_context import get_raw_connection
from services.shipyard.prewarehouse_parser import parse_prewarehouse_workbook

IMPORT_URL = "/api/shipyard/prewarehouse/imports"
GROUPS_URL = "/api/shipyard/prewarehouse/pallet-groups"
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


def _xlsx(
    rows,
    *,
    headers=None,
    title="交货明细",
    prelude=(),
    extra_sheets=None,
    hidden=(),
):
    workbook = Workbook()
    worksheet = workbook.active
    worksheet.title = title
    for values in prelude:
        worksheet.append(values)
    header_row = list(headers or HEADERS)
    worksheet.append(header_row)
    for row in rows:
        if isinstance(row, dict):
            worksheet.append([row.get(label) for label in header_row])
        else:
            worksheet.append(row)
    for sheet_title, sheet_rows in (extra_sheets or {}).items():
        sheet = workbook.create_sheet(sheet_title)
        sheet.append(header_row)
        for row in sheet_rows:
            sheet.append([row.get(label) for label in header_row])
    for sheet_title in hidden:
        workbook[sheet_title].sheet_state = "hidden"
    stream = BytesIO()
    workbook.save(stream)
    workbook.close()
    return stream.getvalue()


def _row(**overrides):
    row = {
        "工程号（船号）": "H1407铁168",
        "托盘号": "P-001",
        "托盘描述": "合成托盘甲",
        "图号": "66LME301EM",
        "物资名称": "合成物资甲",
        "单位": "件",
        "重量(kg)": 12.5,
        "到货数量": 10,
        "送货单号": "DN-SYN-001",
        "PO号": "PO-SYN-001",
        "PO行号": "10",
        "改单号": "CO-SYN-001",
        "供应商": "合成供应商甲",
        "收货日期": date(2026, 12, 24),
        "存放位置": "A-01",
        "备注": "合成备注甲",
    }
    row.update(overrides)
    return row


def _upload(
    client,
    headers,
    content,
    *,
    filename="合成交货明细.xlsx",
    warehouse_id=1,
    sheet_name=None,
):
    data = {
        "warehouse_id": str(warehouse_id),
        "file": (BytesIO(content), filename),
    }
    if sheet_name is not None:
        data["sheet_name"] = sheet_name
    return client.post(
        IMPORT_URL,
        data=data,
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


def _count(table):
    return _sql_one(f"SELECT COUNT(*) FROM {table}")[0]  # noqa: S608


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
    username = f"prewarehouse-{uuid.uuid4().hex[:10]}"
    password = "B130-synthetic-Pass!9"
    created = client.post(
        "/api/admin/users",
        json={
            "username": username,
            "password": password,
            "full_name": f"{role} prewarehouse",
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


def test_parser_recognizes_aliases_without_database_writes():
    headers = [
        "船号",
        "托盘编号",
        "托盘名称",
        "制作图号",
        "品名",
        "计量单位",
        "重量（KG）",
        "清单数量",
        "送货单编号",
        "采购订单号",
        "PO LINE",
        "变更单号",
        "厂家",
        "到货日期",
        "库位",
        "说明",
    ]
    content = _xlsx(
        [
            [
                "H1407铁168",
                "P-ALIAS",
                "合成别名托盘",
                "D-ALIAS",
                "合成别名物资",
                "套",
                4.5,
                2.5,
                "DN-ALIAS",
                "PO-ALIAS",
                "20",
                "CO-ALIAS",
                "合成别名供应商",
                date(2026, 12, 23),
                "A-ALIAS",
                "合成别名备注",
            ],
            ["H1407铁168", "／", None, "D-NOPALLET", "合成无托物资", "件", None, 1],
        ],
        headers=headers,
    )
    parsed = parse_prewarehouse_workbook(content)
    assert parsed.sheet_name == "交货明细"
    assert parsed.header_row_no == 1
    assert len(parsed.pallets) == 1
    pallet = parsed.pallets[0]
    assert (pallet.ship_no, pallet.pallet_no) == ("H1407铁168", "P-ALIAS")
    assert pallet.pallet_description == "合成别名托盘"
    assert pallet.storage_location == "A-ALIAS"
    assert len(pallet.items) == 1
    item = pallet.items[0]
    assert item.drawing_no == "D-ALIAS"
    assert item.item_name == "合成别名物资"
    assert item.unit == "套"
    assert item.weight_kg == Decimal("4.5")
    assert item.listed_quantity == Decimal("2.5")
    assert item.delivery_note_no == "DN-ALIAS"
    assert item.po_no == "PO-ALIAS"
    assert item.po_line_no == "20"
    assert item.change_order_no == "CO-ALIAS"
    assert item.supplier == "合成别名供应商"
    assert item.receipt_date == date(2026, 12, 23)
    assert item.remark == "合成别名备注"
    assert parsed.skipped_no_pallet == ()
    assert len(parsed.pools) == 1
    pool = parsed.pools[0]
    assert (pool.ship_no, pool.item_name, pool.specification) == (
        "H1407铁168",
        "合成无托物资",
        "",
    )
    assert [line.source_row_no for line in pool.lines] == [3]


def test_import_groups_multi_pallet_reads_list_detail_and_preserves_source(
    client, auth_headers
):
    before = {
        table: _count(table)
        for table in (
            "shipyard_cargo_tickets",
            "shipyard_receipt_pallets",
            "shipyard_stock_ledger",
        )
    }
    content = _xlsx(
        [
            _row(),
            _row(
                图号="66LME301EM",
                物资名称="合成物资乙",
                单位="套",
                **{"重量(kg)": 3, "到货数量": 5, "PO行号": "20", "备注": "合成备注乙"},
            ),
            _row(
                **{
                    "托盘号": "P-002",
                    "托盘描述": "合成托盘乙",
                    "物资名称": "合成物资丙",
                    "到货数量": 7,
                    "存放位置": "B-02",
                    "备注": "合成备注丙",
                }
            ),
            _row(**{"托盘号": "/", "物资名称": "无托物资甲", "到货数量": 3}),
            _row(
                **{
                    "托盘号": "／",
                    "图号": None,
                    "物资名称": "无托物资乙",
                    "到货数量": 2,
                }
            ),
            [None] * len(HEADERS),
        ],
        prelude=[["合成前置仓交货明细"]],
    )
    response = _upload(
        client,
        auth_headers,
        content,
        filename="合成交货明细-多托.xlsx",
    )
    assert response.status_code == 201, response.get_json()
    payload = response.get_json()
    assert payload["warehouse_id"] == 1
    assert payload["source_file_name"] == "合成交货明细-多托.xlsx"
    assert payload["source_file_sha256"] == hashlib.sha256(content).hexdigest()
    assert payload["sheet_name"] == "交货明细"
    assert payload["header_row_no"] == 2
    assert payload["accepted_row_count"] == 5
    assert payload["pallet_group_count"] == 2
    assert payload["item_count"] == 3
    assert payload["pool_count"] == 2
    assert payload["pool_line_count"] == 2
    assert payload["skipped_no_pallet"] == {"count": 0, "rows": []}
    assert payload["imported_by"] == "admin"

    saved = _sql_one(
        """
        SELECT source_file_bytes, source_file_size, source_file_sha256,
               source_sheet_name, header_row_no, skipped_no_pallet_rows,
               skipped_no_pallet_count, pool_count, pool_line_count
          FROM shipyard_prewarehouse_imports
         WHERE import_id = %s
        """,
        (payload["import_id"],),
    )
    assert saved is not None
    assert bytes(saved[0]) == content
    assert saved[1] == len(content)
    assert saved[2] == hashlib.sha256(content).hexdigest()
    assert saved[3] == "交货明细"
    assert saved[4] == 2
    assert saved[5] == []
    assert saved[6:] == (0, 2, 2)

    audit = _sql_one(
        """
        SELECT COUNT(*), MIN(details->>'import_id')
          FROM audit_log
         WHERE action_type = 'SHIPYARD_PREWAREHOUSE_IMPORTED'
        """
    )
    assert audit == (1, payload["import_id"])
    assert _count("shipyard_prewarehouse_pallet_groups") == 2
    assert _count("shipyard_prewarehouse_items") == 3
    assert _count("shipyard_prewarehouse_pools") == 2
    assert _count("shipyard_prewarehouse_pool_lines") == 2
    for table, count_before in before.items():
        assert _count(table) == count_before
    no_pallet_groups = _sql_one(
        """
        SELECT COUNT(*)
          FROM shipyard_prewarehouse_pallet_groups
         WHERE pallet_no IN ('/', '／')
        """
    )[0]
    assert no_pallet_groups == 0

    listed = client.get(
        GROUPS_URL,
        query_string={"warehouse_id": 1},
        headers=auth_headers,
    )
    assert listed.status_code == 200, listed.get_json()
    body = listed.get_json()
    assert body["total"] == 2
    assert body["limit"] == 100
    assert body["offset"] == 0
    assert len(body["pallet_groups"]) == 2
    expected_list_fields = {
        "group_id",
        "ship_no",
        "pallet_no",
        "item_count",
        "listed_quantity_total",
        "actual_quantity_total",
        "inventory_quantity_total",
        "difference_quantity_total",
        "storage_location",
        "actual_storage_location",
    }
    assert all(set(group) == expected_list_fields for group in body["pallet_groups"])
    groups = {group["pallet_no"]: group for group in body["pallet_groups"]}
    first = groups["P-001"]
    assert first["ship_no"] == "H1407铁168"
    assert first["item_count"] == 2
    assert first["listed_quantity_total"] == "15.0000"
    assert first["actual_quantity_total"] is None
    assert first["inventory_quantity_total"] is None
    assert first["difference_quantity_total"] is None
    assert first["storage_location"] == "A-01"
    assert first["actual_storage_location"] is None
    assert groups["P-002"]["item_count"] == 1
    assert groups["P-002"]["listed_quantity_total"] == "7.0000"
    assert groups["P-002"]["actual_quantity_total"] is None
    assert groups["P-002"]["inventory_quantity_total"] is None
    assert groups["P-002"]["difference_quantity_total"] is None
    assert groups["P-002"]["storage_location"] == "B-02"
    assert groups["P-002"]["actual_storage_location"] is None

    detail_response = client.get(
        f"{GROUPS_URL}/{first['group_id']}",
        headers=auth_headers,
    )
    assert detail_response.status_code == 200, detail_response.get_json()
    detail = detail_response.get_json()
    group = detail["pallet_group"]
    assert group["group_id"] == first["group_id"]
    assert group["ship_no"] == "H1407铁168"
    assert group["pallet_no"] == "P-001"
    assert group["pallet_description"] == "合成托盘甲"
    assert group["item_count"] == 2
    assert group["listed_quantity_total"] == "15.0000"
    assert group["actual_quantity_total"] is None
    assert group["inventory_quantity_total"] is None
    assert group["difference_quantity_total"] is None
    assert group["actual_storage_location"] is None
    assert group["source_import"]["file_name"] == "合成交货明细-多托.xlsx"
    assert group["source_import"]["file_sha256"] == hashlib.sha256(content).hexdigest()
    assert group["source_import"]["sheet_name"] == "交货明细"
    assert group["source_import"]["header_row_no"] == 2
    assert group["source_import"]["accepted_row_count"] == 5
    assert group["source_import"]["item_count"] == 3
    assert group["source_import"]["skipped_no_pallet_count"] == 0
    assert len(detail["items"]) == 2
    item = detail["items"][0]
    assert item["source_row_no"] == 3
    assert item["drawing_no"] == "66LME301EM"
    assert item["item_name"] == "合成物资甲"
    assert item["unit"] == "件"
    assert item["weight_kg"] == "12.5000"
    assert item["listed_quantity"] == "10.0000"
    assert item["actual_quantity"] is None
    assert item["difference_quantity"] is None
    assert item["outbound_quantity"] == "0.0000"
    assert item["inventory_quantity"] is None
    assert item["delivery_note_no"] == "DN-SYN-001"
    assert item["po_no"] == "PO-SYN-001"
    assert item["po_line_no"] == "10"
    assert item["change_order_no"] == "CO-SYN-001"
    assert item["supplier"] == "合成供应商甲"
    assert item["receipt_date"] == "2026-12-24"
    assert item["storage_location"] == "A-01"
    assert item["remark"] == "合成备注甲"
    assert item["raw_data"]["工程号（船号）"] == "H1407铁168"
    assert item["raw_data"]["到货数量"] == 10
    assert item["raw_data"]["重量(kg)"] == 12.5
    assert item["raw_data"]["图号"] == "66LME301EM"
    second = detail["items"][1]
    assert second["source_row_no"] == 4
    assert second["item_name"] == "合成物资乙"
    assert second["listed_quantity"] == "5.0000"
    assert second["actual_quantity"] is None
    assert second["difference_quantity"] is None
    assert second["inventory_quantity"] is None


def test_all_no_pallet_file_keeps_pools_without_groups(client, auth_headers):
    content = _xlsx(
        [
            _row(
                **{
                    "托盘号": "/",
                    "物资名称": "无托物资甲",
                    "到货数量": 3,
                    "存放位置": None,
                }
            ),
            _row(
                **{
                    "托盘号": None,
                    "物资名称": "无托物资乙",
                    "到货数量": 2,
                    "存放位置": None,
                }
            ),
        ]
    )
    response = _upload(client, auth_headers, content)
    assert response.status_code == 201, response.get_json()
    payload = response.get_json()
    assert payload["pallet_group_count"] == 0
    assert payload["item_count"] == 0
    assert payload["accepted_row_count"] == 2
    assert payload["pool_count"] == 2
    assert payload["pool_line_count"] == 2
    assert payload["skipped_no_pallet"] == {"count": 0, "rows": []}
    assert _count("shipyard_prewarehouse_imports") == 1
    assert _count("shipyard_prewarehouse_pallet_groups") == 0
    assert _count("shipyard_prewarehouse_items") == 0
    assert _count("shipyard_prewarehouse_pools") == 2
    assert _count("shipyard_prewarehouse_pool_lines") == 2
    saved = _sql_one(
        "SELECT source_file_bytes FROM shipyard_prewarehouse_imports WHERE import_id = %s",
        (payload["import_id"],),
    )
    assert bytes(saved[0]) == content
    listed = client.get(
        GROUPS_URL,
        query_string={"warehouse_id": 1},
        headers=auth_headers,
    ).get_json()
    assert listed["total"] == 0
    assert listed["pallet_groups"] == []


def test_duplicate_file_hash_is_an_explicit_conflict_without_new_rows(
    client, auth_headers
):
    content = _xlsx([_row()])
    first = _upload(client, auth_headers, content)
    assert first.status_code == 201, first.get_json()
    import_id = first.get_json()["import_id"]
    second = _upload(
        client,
        auth_headers,
        content,
        filename="换个文件名但字节相同.xlsx",
    )
    assert second.status_code == 409, second.get_json()
    body = second.get_json()
    assert body["error"] == "duplicate_prewarehouse_import"
    assert body["import_id"] == import_id
    assert _count("shipyard_prewarehouse_imports") == 1
    assert _count("shipyard_prewarehouse_pallet_groups") == 1
    assert _count("shipyard_prewarehouse_items") == 1
    assert _count("audit_log WHERE action_type = 'SHIPYARD_PREWAREHOUSE_IMPORTED'") == 1


def test_duplicate_row_rejects_whole_batch(client, auth_headers):
    content = _xlsx(
        [
            _row(),
            _row(**{"托盘号": "P-OTHER", "物资名称": "另一托物资", "存放位置": "C-03"}),
            _row(),
        ]
    )
    response = _upload(client, auth_headers, content)
    assert response.status_code == 422, response.get_json()
    body = response.get_json()
    assert body["error"] == "prewarehouse_import_rejected"
    duplicates = [
        item
        for item in body["diagnostics"]
        if item["code"] == "DUPLICATE_ROW"
    ]
    assert len(duplicates) == 1
    assert duplicates[0]["row_no"] == 4
    assert duplicates[0]["duplicate_of"] == 2
    assert body["skipped_no_pallet"] == {"count": 0, "rows": []}
    assert _count("shipyard_prewarehouse_imports") == 0
    assert _count("shipyard_prewarehouse_pallet_groups") == 0
    assert _count("shipyard_prewarehouse_items") == 0
    assert _count("audit_log WHERE action_type = 'SHIPYARD_PREWAREHOUSE_IMPORTED'") == 0


def test_missing_key_fields_have_diagnostics_and_no_partial_import(
    client, auth_headers
):
    content = _xlsx(
        [
            _row(**{"托盘号": "P-101", "工程号（船号）": None}),
            _row(**{"托盘号": "P-102", "物资名称": None}),
            _row(**{"托盘号": "P-103", "到货数量": None}),
            _row(**{"托盘号": "P-104"}),
        ]
    )
    response = _upload(client, auth_headers, content)
    assert response.status_code == 422, response.get_json()
    body = response.get_json()
    assert body["error"] == "prewarehouse_import_rejected"
    codes = {item["code"] for item in body["diagnostics"]}
    assert {"MISSING_SHIP_NO", "MISSING_ITEM_NAME", "MISSING_LISTED_QUANTITY"} <= codes
    assert {item["row_no"] for item in body["diagnostics"]} == {2, 3, 4}
    assert _count("shipyard_prewarehouse_imports") == 0
    assert _count("shipyard_prewarehouse_pallet_groups") == 0
    assert _count("shipyard_prewarehouse_items") == 0


def test_multiple_business_sheets_require_explicit_selection(client, auth_headers):
    content = _xlsx(
        [_row(**{"托盘号": "P-101", "物资名称": "表一物资"})],
        title="合成表一",
        extra_sheets={
            "合成表二": [
                _row(
                    **{
                        "托盘号": "P-202",
                        "托盘描述": "合成托盘二",
                        "物资名称": "表二物资",
                        "存放位置": "B-02",
                    }
                )
            ],
            "合成隐藏表": [
                _row(**{"托盘号": "P-HIDDEN", "物资名称": "隐藏表物资"})
            ],
        },
        hidden=("合成隐藏表",),
    )
    rejected = _upload(client, auth_headers, content)
    assert rejected.status_code == 422, rejected.get_json()
    body = rejected.get_json()
    assert body["error"] == "prewarehouse_sheet_selection_required"
    assert body["candidate_sheets"] == ["合成表一", "合成表二"]
    assert _count("shipyard_prewarehouse_imports") == 0
    assert _count("shipyard_prewarehouse_pallet_groups") == 0

    missing = _upload(client, auth_headers, content, sheet_name="不存在")
    assert missing.status_code == 422, missing.get_json()
    assert missing.get_json()["error"] == "prewarehouse_sheet_not_found"
    assert _count("shipyard_prewarehouse_imports") == 0

    selected = _upload(
        client,
        auth_headers,
        content,
        sheet_name="合成表二",
    )
    assert selected.status_code == 201, selected.get_json()
    selected_body = selected.get_json()
    assert selected_body["sheet_name"] == "合成表二"
    assert selected_body["pallet_group_count"] == 1
    assert selected_body["item_count"] == 1
    listed = client.get(
        GROUPS_URL,
        query_string={"warehouse_id": 1},
        headers=auth_headers,
    ).get_json()
    assert listed["total"] == 1
    assert listed["pallet_groups"][0]["pallet_no"] == "P-202"
    assert listed["pallet_groups"][0]["ship_no"] == "H1407铁168"


def test_existing_pallet_conflict_rolls_back_whole_second_file(client, auth_headers):
    first_content = _xlsx(
        [
            _row(**{"托盘号": "P-301", "托盘描述": "合成托盘三一", "物资名称": "物资三一"}),
            _row(**{"托盘号": "P-302", "托盘描述": "合成托盘三二", "物资名称": "物资三二"}),
        ]
    )
    first = _upload(client, auth_headers, first_content)
    assert first.status_code == 201, first.get_json()
    first_group = _sql_one(
        """
        SELECT group_id
          FROM shipyard_prewarehouse_pallet_groups
         WHERE warehouse_id = 1 AND ship_no = 'H1407铁168' AND pallet_no = 'P-301'
        """
    )[0]
    second_content = _xlsx(
        [
            _row(
                **{
                    "托盘号": "P-301",
                    "托盘描述": "合成托盘三一",
                    "物资名称": "物资三一改",
                    "到货数量": 99,
                }
            ),
            _row(**{"托盘号": "P-303", "托盘描述": "合成托盘三三", "物资名称": "物资三三"}),
        ]
    )
    second = _upload(client, auth_headers, second_content)
    assert second.status_code == 409, second.get_json()
    body = second.get_json()
    assert body["error"] == "prewarehouse_pallet_conflict"
    assert any(
        item["code"] == "PALLET_ALREADY_EXISTS"
        and item["group_id"] == str(first_group)
        and item["pallet_no"] == "P-301"
        for item in body["diagnostics"]
    )
    assert _count("shipyard_prewarehouse_imports") == 1
    assert _count("shipyard_prewarehouse_pallet_groups") == 2
    assert _count("shipyard_prewarehouse_items") == 2
    assert _sql_one(
        """
        SELECT COUNT(*)
          FROM shipyard_prewarehouse_pallet_groups
         WHERE pallet_no = 'P-303'
        """
    )[0] == 0


def test_inventory_generated_column_and_totals_use_actual_not_listed(
    client, auth_headers
):
    content = _xlsx([_row(**{"到货数量": 10, "托盘号": "P-401", "物资名称": "物资四一"})])
    imported = _upload(client, auth_headers, content)
    assert imported.status_code == 201, imported.get_json()
    import_id = imported.get_json()["import_id"]
    _sql_exec(
        """
        UPDATE shipyard_prewarehouse_items
           SET actual_quantity = 7, outbound_quantity = 2
         WHERE import_id = %s
        """,
        (import_id,),
    )
    values = _sql_one(
        """
        SELECT actual_quantity::text, outbound_quantity::text,
               inventory_quantity::text
          FROM shipyard_prewarehouse_items
         WHERE import_id = %s
        """,
        (import_id,),
    )
    assert values == ("7.0000", "2.0000", "5.0000")
    listed = client.get(
        GROUPS_URL,
        query_string={"warehouse_id": 1},
        headers=auth_headers,
    ).get_json()
    group = listed["pallet_groups"][0]
    assert group["listed_quantity_total"] == "10.0000"
    assert group["actual_quantity_total"] == "7.0000"
    assert group["inventory_quantity_total"] == "5.0000"

    _sql_exec(
        """
        UPDATE shipyard_prewarehouse_items
           SET actual_quantity = NULL
         WHERE import_id = %s
        """,
        (import_id,),
    )
    cleared = _sql_one(
        """
        SELECT inventory_quantity
          FROM shipyard_prewarehouse_items
         WHERE import_id = %s
        """,
        (import_id,),
    )
    assert cleared[0] is None
    listed = client.get(
        GROUPS_URL,
        query_string={"warehouse_id": 1},
        headers=auth_headers,
    ).get_json()
    group = listed["pallet_groups"][0]
    assert group["listed_quantity_total"] == "10.0000"
    assert group["actual_quantity_total"] is None
    assert group["inventory_quantity_total"] is None


def test_prewarehouse_reuses_login_role_permission_and_warehouse_scope(
    client, auth_headers, app
):
    content = _xlsx([_row(**{"托盘号": "P-501", "物资名称": "权限物资"})])
    admin_import = _upload(client, auth_headers, content)
    assert admin_import.status_code == 201, admin_import.get_json()
    group_id = client.get(
        GROUPS_URL,
        query_string={"warehouse_id": 1},
        headers=auth_headers,
    ).get_json()["pallet_groups"][0]["group_id"]

    foreign_headers = _create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["inbound"],
        warehouse_ids=[2],
    )
    foreign_import = _upload(client, foreign_headers, content)
    assert foreign_import.status_code == 403, foreign_import.get_json()
    foreign_list = client.get(
        GROUPS_URL,
        query_string={"warehouse_id": 1},
        headers=foreign_headers,
    )
    assert foreign_list.status_code == 403
    foreign_detail = client.get(f"{GROUPS_URL}/{group_id}", headers=foreign_headers)
    assert foreign_detail.status_code == 403

    receiver_headers = _create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    receiver_import = _upload(client, receiver_headers, content)
    assert receiver_import.status_code == 403, receiver_import.get_json()
    assert receiver_import.get_json()["error"] == "role_forbidden"

    anonymous = app.test_client().get(GROUPS_URL, query_string={"warehouse_id": 1})
    assert anonymous.status_code == 401
    assert _count("shipyard_prewarehouse_imports") == 1
    assert _count("shipyard_prewarehouse_pallet_groups") == 1
    assert _count("shipyard_prewarehouse_items") == 1


@pytest.mark.parametrize(
    ("query_string", "expected_status"),
    [
        ({"warehouse_id": "not-an-int"}, 400),
        ({"warehouse_id": 1, "limit": 0}, 400),
        ({"warehouse_id": 1, "limit": 201}, 400),
        ({"warehouse_id": 1, "offset": -1}, 400),
    ],
)
def test_list_query_validation(client, auth_headers, query_string, expected_status):
    response = client.get(GROUPS_URL, query_string=query_string, headers=auth_headers)
    assert response.status_code == expected_status


def test_unknown_pallet_group_returns_typed_not_found(client, auth_headers):
    response = client.get(f"{GROUPS_URL}/{uuid.uuid4()}", headers=auth_headers)
    assert response.status_code == 404
    assert response.get_json()["error"] == "prewarehouse_pallet_not_found"


def test_bad_request_shape_is_rejected_without_import(client, auth_headers):
    plain = client.post(IMPORT_URL, json={"warehouse_id": 1}, headers=auth_headers)
    assert plain.status_code == 415
    missing_file = client.post(
        IMPORT_URL,
        data={"warehouse_id": "1"},
        headers=auth_headers,
        content_type="multipart/form-data",
    )
    assert missing_file.status_code == 400
    wrong_ext = _upload(client, auth_headers, b"not an xlsx", filename="合成明细.xls")
    assert wrong_ext.status_code == 415
    invalid_xlsx = _upload(client, auth_headers, b"not an xlsx")
    assert invalid_xlsx.status_code == 422
    assert invalid_xlsx.get_json()["error"] == "prewarehouse_import_rejected"
    assert invalid_xlsx.get_json()["diagnostics"][0]["code"] == "XLSX_INVALID_ARCHIVE"
    assert _count("shipyard_prewarehouse_imports") == 0

"""B131: prewarehouse import correctness, totals and detail access regressions."""

from __future__ import annotations

import json
import os
import re
import uuid
from decimal import Decimal
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile

import psycopg2
import pytest
from openpyxl import Workbook

from db_test_context import get_raw_connection
from services.shipyard.prewarehouse_parser import (
    MAX_RAW_BATCH_JSON_BYTES,
    MAX_RAW_ROW_JSON_BYTES,
    MAX_SCAN_ROWS,
    MAX_TEMPLATE_COLUMNS,
    PrewarehouseParseError,
    parse_prewarehouse_workbook,
)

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
BASE_HEADERS = ["工程号（船号）", "托盘号", "物资名称", "到货数量"]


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


def _replace_sheet_xml(content: bytes, transform):
    result = BytesIO()
    with ZipFile(BytesIO(content)) as source, ZipFile(result, "w") as target:
        for info in source.infolist():
            data = source.read(info.filename)
            if info.filename == "xl/worksheets/sheet1.xml":
                data = transform(data)
            target.writestr(info, data)
    return result.getvalue()


def _tamper_dimension(content: bytes, ref: str) -> bytes:
    replacement = f'<dimension ref="{ref}"/>'.encode("utf-8")

    def transform(data: bytes) -> bytes:
        changed, count = re.subn(
            rb"<dimension\b[^>]*/>",
            replacement,
            data,
            count=1,
        )
        assert count == 1
        return changed

    return _replace_sheet_xml(content, transform)


def _corrupt_first_merge_ref(content: bytes) -> bytes:
    def transform(data: bytes) -> bytes:
        changed, count = re.subn(
            rb'<mergeCell\b[^>]*ref="[^"]+"[^>]*/>',
            b'<mergeCell ref="NOT_A_RANGE"/>',
            data,
            count=1,
        )
        assert count == 1
        return changed

    return _replace_sheet_xml(content, transform)


def _xlsx(
    rows,
    *,
    headers=None,
    merges=(),
    dimension=None,
    tail_cell=None,
    title="交货明细",
):
    workbook = Workbook()
    worksheet = workbook.active
    worksheet.title = title
    worksheet.append(list(headers or BASE_HEADERS))
    for row in rows:
        worksheet.append(row)
    for merged_range in merges:
        worksheet.merge_cells(merged_range)
    if tail_cell is not None:
        row_no, column_no, value = tail_cell
        worksheet.cell(row=row_no, column=column_no, value=value)
    stream = BytesIO()
    workbook.save(stream)
    workbook.close()
    content = stream.getvalue()
    return _tamper_dimension(content, dimension) if dimension else content


def _upload(
    client,
    headers,
    content,
    *,
    filename="B131合成交货明细.xlsx",
    warehouse_id=1,
):
    return client.post(
        IMPORT_URL,
        data={
            "warehouse_id": str(warehouse_id),
            "file": (BytesIO(content), filename),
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


def _count(table):
    return _sql_one(f"SELECT COUNT(*) FROM {table}")[0]  # noqa: S608


def _login(client, username, password):
    response = client.post(
        "/api/auth/login",
        json={"username": username, "password": password},
    )
    assert response.status_code == 200, response.get_json()
    return {"Authorization": f"Bearer {response.get_json()['token']}"}


def _create_manager(client, admin_headers, *, warehouse_ids):
    username = f"prewarehouse-b131-{uuid.uuid4().hex[:8]}"
    password = f"B131-{uuid.uuid4().hex[:8]}-Zz1!"
    created = client.post(
        "/api/admin/users",
        json={
            "username": username,
            "password": password,
            "full_name": "B131 warehouse manager",
            "role": "SHIPYARD_MANAGER",
            "warehouse_ids": warehouse_ids,
        },
        headers=admin_headers,
    )
    assert created.status_code == 201, created.get_json()
    user_id = created.get_json()["user_id"]
    permissions = client.put(
        f"/api/admin/users/{user_id}/permissions",
        json={"page_keys": ["inbound"]},
        headers=admin_headers,
    )
    assert permissions.status_code == 200, permissions.get_json()
    return _login(client, username, password)


def _error(response):
    return response.get_json()


def test_merged_ship_and_pallet_are_inherited_without_losing_the_second_item(
    client, auth_headers
):
    content = _xlsx(
        [
            ["H-MERGE-131", "P-MERGE-131", "合并物资甲", 10],
            [None, None, "合并物资乙", 5],
        ],
        merges=("A2:A3", "B2:B3"),
    )
    parsed = parse_prewarehouse_workbook(content)
    assert parsed.skipped_no_pallet == ()
    assert len(parsed.pallets) == 1
    pallet = parsed.pallets[0]
    assert (pallet.ship_no, pallet.pallet_no) == ("H-MERGE-131", "P-MERGE-131")
    assert [(item.source_row_no, item.item_name) for item in pallet.items] == [
        (2, "合并物资甲"),
        (3, "合并物资乙"),
    ]
    assert [item.listed_quantity for item in pallet.items] == [
        Decimal("10"),
        Decimal("5"),
    ]

    response = _upload(client, auth_headers, content)
    assert response.status_code == 201, response.get_json()
    payload = response.get_json()
    assert payload["pallet_group_count"] == 1
    assert payload["item_count"] == 2
    assert payload["skipped_no_pallet"] == {"count": 0, "rows": []}
    stored = _sql_all(
        """
        SELECT i.source_row_no, i.item_name, g.ship_no, g.pallet_no
          FROM shipyard_prewarehouse_items i
          JOIN shipyard_prewarehouse_pallet_groups g ON g.group_id = i.group_id
         WHERE i.import_id = %s
         ORDER BY i.source_row_no
        """,
        (payload["import_id"],),
    )
    assert stored == [
        (2, "合并物资甲", "H-MERGE-131", "P-MERGE-131"),
        (3, "合并物资乙", "H-MERGE-131", "P-MERGE-131"),
    ]
    listed = client.get(
        GROUPS_URL,
        query_string={"warehouse_id": 1},
        headers=auth_headers,
    ).get_json()["pallet_groups"][0]
    assert listed["listed_quantity_total"] == "15.0000"
    detail = client.get(
        f"{GROUPS_URL}/{listed['group_id']}",
        headers=auth_headers,
    ).get_json()
    assert [item["source_row_no"] for item in detail["items"]] == [2, 3]
    assert detail["items"][1]["raw_data"]["工程号（船号）"] == "H-MERGE-131"
    assert detail["items"][1]["raw_data"]["托盘号"] == "P-MERGE-131"


def test_unsafe_merged_range_rejects_whole_file(client, auth_headers):
    content = _xlsx(
        [
            ["H-BAD-MERGE", "P-BAD-MERGE", "合并物资", 3],
            [None, None, "不应被猜测的行", 1],
        ],
        merges=("A2:A3",),
    )
    content = _corrupt_first_merge_ref(content)
    with pytest.raises(PrewarehouseParseError) as caught:
        parse_prewarehouse_workbook(content)
    assert caught.value.code == "prewarehouse_import_rejected"
    diagnostic = caught.value.details["diagnostics"][0]
    assert diagnostic["code"] == "INVALID_MERGED_CELL_RANGE"
    assert diagnostic["range"] == "NOT_A_RANGE"

    response = _upload(client, auth_headers, content)
    assert response.status_code == 422, _error(response)
    assert response.get_json()["diagnostics"][0]["code"] == "INVALID_MERGED_CELL_RANGE"
    assert _count("shipyard_prewarehouse_imports") == 0


@pytest.mark.parametrize("dimension", ["A1:D2", "A1:XFD1048576"])
def test_dimension_metadata_neither_truncates_nor_fabricates_rows(
    client, auth_headers, dimension
):
    content = _xlsx(
        [
            ["H-DIM-131", "P-DIM-131", "尺寸物资甲", 1],
            ["H-DIM-131", "P-DIM-131", "尺寸物资乙", 2],
            ["H-DIM-131", "P-DIM-131", "尺寸物资丙", 3],
        ],
        dimension=dimension,
    )
    parsed = parse_prewarehouse_workbook(content)
    assert [item.source_row_no for item in parsed.pallets[0].items] == [2, 3, 4]
    assert [item.item_name for item in parsed.pallets[0].items] == [
        "尺寸物资甲",
        "尺寸物资乙",
        "尺寸物资丙",
    ]
    response = _upload(client, auth_headers, content)
    assert response.status_code == 201, response.get_json()
    assert response.get_json()["item_count"] == 3
    assert _sql_one(
        "SELECT COUNT(*) FROM shipyard_prewarehouse_items WHERE import_id = %s",
        (response.get_json()["import_id"],),
    )[0] == 3


def test_real_row_beyond_limit_is_rejected(client, auth_headers):
    content = _xlsx(
        [["H-ROW-131", "P-ROW-131", "超行物资", 1]],
        tail_cell=(MAX_SCAN_ROWS + 1, 1, "SYNTHETIC-TAIL"),
    )
    with pytest.raises(PrewarehouseParseError) as caught:
        parse_prewarehouse_workbook(content)
    assert caught.value.code == "prewarehouse_sheet_too_large"
    diagnostic = caught.value.details["diagnostics"][0]
    assert diagnostic["code"] == "SHEET_TOO_LARGE"
    assert diagnostic["rows"] == MAX_SCAN_ROWS + 1
    response = _upload(client, auth_headers, content)
    assert response.status_code == 422, response.get_json()
    assert response.get_json()["error"] == "prewarehouse_sheet_too_large"
    assert _count("shipyard_prewarehouse_imports") == 0


def test_real_column_beyond_limit_is_rejected(client, auth_headers):
    wide_row = ["H-COL-131", "P-COL-131", "超列物资", 1] + [None] * 60 + ["TAIL"]
    assert len(wide_row) == MAX_TEMPLATE_COLUMNS + 1
    content = _xlsx([wide_row])
    with pytest.raises(PrewarehouseParseError) as caught:
        parse_prewarehouse_workbook(content)
    assert caught.value.code == "prewarehouse_sheet_too_large"
    diagnostic = caught.value.details["diagnostics"][0]
    assert diagnostic["code"] == "SHEET_TOO_LARGE"
    assert diagnostic["columns"] == MAX_TEMPLATE_COLUMNS + 1
    response = _upload(client, auth_headers, content)
    assert response.status_code == 422, response.get_json()
    assert response.get_json()["error"] == "prewarehouse_sheet_too_large"
    assert _count("shipyard_prewarehouse_imports") == 0


@pytest.mark.parametrize(
    ("headers", "first_row", "second_row"),
    [
        (
            BASE_HEADERS,
            ["H-DUP-131", "P-DUP-131", "重复物资", 10],
            ["H-DUP-131", "P-DUP-131", "重复物资", "10.0"],
        ),
        (
            BASE_HEADERS + ["重量(kg)"],
            ["H-DUP-131", "P-DUP-131", "重复物资", 1, 12.5],
            ["H-DUP-131", "P-DUP-131", "重复物资", 1, "12.50"],
        ),
    ],
)
def test_duplicate_rows_compare_normalized_numbers(
    client, auth_headers, headers, first_row, second_row
):
    content = _xlsx([first_row, second_row], headers=headers)
    with pytest.raises(PrewarehouseParseError) as caught:
        parse_prewarehouse_workbook(content)
    diagnostic = caught.value.details["diagnostics"][0]
    assert diagnostic["code"] == "DUPLICATE_ROW"
    assert (diagnostic["row_no"], diagnostic["duplicate_of"]) == (3, 2)
    response = _upload(client, auth_headers, content)
    assert response.status_code == 422, response.get_json()
    assert _count("shipyard_prewarehouse_imports") == 0
    assert _count("shipyard_prewarehouse_items") == 0


def test_numerically_distinct_rows_remain_distinct():
    content = _xlsx(
        [
            ["H-NUM-131", "P-NUM-131", "数值物资", 10],
            ["H-NUM-131", "P-NUM-131", "数值物资", "10.0001"],
        ]
    )
    parsed = parse_prewarehouse_workbook(content)
    assert [item.listed_quantity for item in parsed.pallets[0].items] == [
        Decimal("10"),
        Decimal("10.0001"),
    ]


def test_synonym_headers_mapping_to_one_field_are_rejected_with_columns(
    client, auth_headers
):
    content = _xlsx(
        [["H-HEADER-131", "冲突别名列值", "P-HEADER-131", "表头冲突物资", 1]],
        headers=["工程号（船号）", "船号", "托盘号", "物资名称", "到货数量"],
    )
    with pytest.raises(PrewarehouseParseError) as caught:
        parse_prewarehouse_workbook(content)
    assert caught.value.code == "prewarehouse_import_rejected"
    diagnostic = caught.value.details["diagnostics"][0]
    assert diagnostic["code"] == "DUPLICATE_HEADER_FIELD"
    assert diagnostic["field"] == "ship_no"
    assert diagnostic["row_no"] == 1
    assert diagnostic["columns"] == [1, 2]
    assert diagnostic["column_letters"] == ["A", "B"]
    assert diagnostic["labels"] == ["工程号（船号）", "船号"]

    response = _upload(client, auth_headers, content)
    assert response.status_code == 422, response.get_json()
    assert response.get_json()["diagnostics"][0]["code"] == "DUPLICATE_HEADER_FIELD"
    assert _count("shipyard_prewarehouse_imports") == 0


def test_legal_thousands_grouping_is_parsed_without_changing_the_number(
    client, auth_headers
):
    content = _xlsx(
        [["H-THOUSAND-131", "P-THOUSAND-131", "千分位物资", "1,234.5", "2,345.6"]],
        headers=BASE_HEADERS + ["重量(kg)"],
    )
    parsed = parse_prewarehouse_workbook(content)
    item = parsed.pallets[0].items[0]
    assert item.listed_quantity == Decimal("1234.5")
    assert item.weight_kg == Decimal("2345.6")
    response = _upload(client, auth_headers, content)
    assert response.status_code == 201, response.get_json()
    group_id = client.get(
        GROUPS_URL,
        query_string={"warehouse_id": 1},
        headers=auth_headers,
    ).get_json()["pallet_groups"][0]["group_id"]
    detail = client.get(f"{GROUPS_URL}/{group_id}", headers=auth_headers).get_json()
    assert detail["items"][0]["listed_quantity"] == "1234.5000"
    assert detail["items"][0]["weight_kg"] == "2345.6000"


@pytest.mark.parametrize(
    ("field", "invalid_value", "expected_code"),
    [
        ("listed_quantity", "1,2", "INVALID_LISTED_QUANTITY"),
        ("listed_quantity", "12,34", "INVALID_LISTED_QUANTITY"),
        ("listed_quantity", "1,234,56", "INVALID_LISTED_QUANTITY"),
        ("weight_kg", "1,2", "INVALID_WEIGHT"),
    ],
)
def test_illegal_thousands_grouping_rejects_whole_batch(
    client, auth_headers, field, invalid_value, expected_code
):
    quantity = invalid_value if field == "listed_quantity" else 10
    weight = invalid_value if field == "weight_kg" else 12.5
    content = _xlsx(
        [["H-BADNUM-131", "P-BADNUM-131", "非法数值物资", quantity, weight]],
        headers=BASE_HEADERS + ["重量(kg)"],
    )
    with pytest.raises(PrewarehouseParseError) as caught:
        parse_prewarehouse_workbook(content)
    diagnostic = caught.value.details["diagnostics"][0]
    assert diagnostic["code"] == expected_code
    assert diagnostic["field"] == field
    assert diagnostic["value"] == invalid_value
    response = _upload(client, auth_headers, content)
    assert response.status_code == 422, response.get_json()
    assert response.get_json()["diagnostics"][0]["code"] == expected_code
    assert _count("shipyard_prewarehouse_imports") == 0


def test_partial_actual_receipt_suppresses_received_and_inventory_totals(
    client, auth_headers
):
    content = _xlsx(
        [
            ["H-TOTAL-131", "P-TOTAL-131", "合计物资甲", 10],
            ["H-TOTAL-131", "P-TOTAL-131", "合计物资乙", 5],
        ]
    )
    imported = _upload(client, auth_headers, content)
    assert imported.status_code == 201, imported.get_json()
    import_id = imported.get_json()["import_id"]
    group = client.get(
        GROUPS_URL,
        query_string={"warehouse_id": 1},
        headers=auth_headers,
    ).get_json()["pallet_groups"][0]
    group_id = group["group_id"]
    assert group["listed_quantity_total"] == "15.0000"
    assert group["actual_quantity_total"] is None
    assert group["inventory_quantity_total"] is None

    _sql_exec(
        """
        UPDATE shipyard_prewarehouse_items
           SET actual_quantity = 7, outbound_quantity = 2
         WHERE import_id = %s AND item_name = %s
        """,
        (import_id, "合计物资甲"),
    )
    partial_list = client.get(
        GROUPS_URL,
        query_string={"warehouse_id": 1},
        headers=auth_headers,
    ).get_json()["pallet_groups"][0]
    assert partial_list["listed_quantity_total"] == "15.0000"
    assert partial_list["actual_quantity_total"] is None
    assert partial_list["inventory_quantity_total"] is None
    partial_detail = client.get(
        f"{GROUPS_URL}/{group_id}", headers=auth_headers
    ).get_json()["pallet_group"]
    assert partial_detail["actual_quantity_total"] is None
    assert partial_detail["inventory_quantity_total"] is None

    _sql_exec(
        """
        UPDATE shipyard_prewarehouse_items
           SET actual_quantity = 3, outbound_quantity = 1
         WHERE import_id = %s AND item_name = %s
        """,
        (import_id, "合计物资乙"),
    )
    complete = client.get(
        GROUPS_URL,
        query_string={"warehouse_id": 1},
        headers=auth_headers,
    ).get_json()["pallet_groups"][0]
    assert complete["listed_quantity_total"] == "15.0000"
    assert complete["actual_quantity_total"] == "10.0000"
    assert complete["inventory_quantity_total"] == "7.0000"


def test_raw_data_contains_only_mapped_business_columns_but_original_bytes_stay(
    client, auth_headers
):
    headers = BASE_HEADERS + ["联系电话", "证件号码", "未映射字段甲"]
    content = _xlsx(
        [["H-RAW-131", "P-RAW-131", "原始行物资", 4, "SYNTHETIC-CONTACT", "SYNTHETIC-ID", "SYNTHETIC-EXTRA"]],
        headers=headers,
    )
    parsed = parse_prewarehouse_workbook(content)
    raw_data = parsed.pallets[0].items[0].raw_data
    assert raw_data == {
        "工程号（船号）": "H-RAW-131",
        "托盘号": "P-RAW-131",
        "物资名称": "原始行物资",
        "到货数量": 4,
    }
    response = _upload(client, auth_headers, content)
    assert response.status_code == 201, response.get_json()
    payload = response.get_json()
    group_id = client.get(
        GROUPS_URL,
        query_string={"warehouse_id": 1},
        headers=auth_headers,
    ).get_json()["pallet_groups"][0]["group_id"]
    detail = client.get(f"{GROUPS_URL}/{group_id}", headers=auth_headers).get_json()
    assert detail["items"][0]["raw_data"] == raw_data
    serialized = json.dumps(detail, ensure_ascii=False)
    assert "SYNTHETIC-CONTACT" not in serialized
    assert "SYNTHETIC-ID" not in serialized
    assert "SYNTHETIC-EXTRA" not in serialized
    stored_raw = _sql_one(
        "SELECT raw_data::text FROM shipyard_prewarehouse_items WHERE import_id = %s",
        (payload["import_id"],),
    )[0]
    assert "SYNTHETIC-CONTACT" not in stored_raw
    assert "SYNTHETIC-EXTRA" not in stored_raw
    saved_bytes = _sql_one(
        "SELECT source_file_bytes FROM shipyard_prewarehouse_imports WHERE import_id = %s",
        (payload["import_id"],),
    )[0]
    assert bytes(saved_bytes) == content


def test_oversized_single_raw_row_is_rejected_before_database_write(
    client, auth_headers
):
    huge_remark = "超" * (MAX_RAW_ROW_JSON_BYTES // 3 + 100)
    content = _xlsx(
        [["H-RAWMAX-131", "P-RAWMAX-131", "超限物资", 1, huge_remark]],
        headers=BASE_HEADERS + ["备注"],
    )
    with pytest.raises(PrewarehouseParseError) as caught:
        parse_prewarehouse_workbook(content)
    diagnostic = caught.value.details["diagnostics"][0]
    assert diagnostic["code"] == "RAW_ROW_TOO_LARGE"
    assert diagnostic["row_no"] == 2
    assert diagnostic["bytes"] > diagnostic["max_bytes"] == MAX_RAW_ROW_JSON_BYTES
    response = _upload(client, auth_headers, content)
    assert response.status_code == 422, response.get_json()
    assert response.get_json()["diagnostics"][0]["code"] == "RAW_ROW_TOO_LARGE"
    assert _count("shipyard_prewarehouse_imports") == 0
    assert _count("shipyard_prewarehouse_items") == 0


def test_oversized_raw_batch_is_rejected_before_database_write(client, auth_headers):
    headers = BASE_HEADERS + ["备注"]
    fill = "超" * (MAX_RAW_ROW_JSON_BYTES // 6)
    rows = []
    serialized_total = 2
    row_no = 2
    while serialized_total <= MAX_RAW_BATCH_JSON_BYTES:
        index = row_no - 2
        remark = f"{fill}-{index:05d}"
        raw_preview = {
            "工程号（船号）": "H-BATCH-131",
            "托盘号": "P-BATCH-131",
            "物资名称": f"批量物资{index:05d}",
            "到货数量": 1,
            "备注": remark,
        }
        row_bytes = len(
            json.dumps(
                raw_preview,
                ensure_ascii=False,
                separators=(",", ":"),
                sort_keys=True,
            ).encode("utf-8")
        )
        assert row_bytes < MAX_RAW_ROW_JSON_BYTES
        rows.append(
            ["H-BATCH-131", "P-BATCH-131", f"批量物资{index:05d}", 1, remark]
        )
        serialized_total += row_bytes + (1 if len(rows) > 1 else 0)
        row_no += 1
    assert len(rows) < MAX_SCAN_ROWS
    content = _xlsx(rows, headers=headers)
    with pytest.raises(PrewarehouseParseError) as caught:
        parse_prewarehouse_workbook(content)
    diagnostics = [
        item
        for item in caught.value.details["diagnostics"]
        if item["code"] == "RAW_BATCH_TOO_LARGE"
    ]
    assert len(diagnostics) == 1
    assert diagnostics[0]["bytes"] > diagnostics[0]["max_bytes"] == MAX_RAW_BATCH_JSON_BYTES
    assert diagnostics[0]["row_no"] == row_no - 1
    response = _upload(client, auth_headers, content)
    assert response.status_code == 422, response.get_json()
    assert response.get_json()["diagnostics"][0]["code"] == "RAW_BATCH_TOO_LARGE"
    assert _count("shipyard_prewarehouse_imports") == 0
    assert _count("shipyard_prewarehouse_items") == 0


def test_foreign_and_unknown_group_are_indistinguishable_before_detail_load(
    client, auth_headers, monkeypatch
):
    content = _xlsx([["H-AUTH-131", "P-AUTH-131", "鉴权物资", 1]])
    imported = _upload(client, auth_headers, content)
    assert imported.status_code == 201, imported.get_json()
    group_id = client.get(
        GROUPS_URL,
        query_string={"warehouse_id": 1},
        headers=auth_headers,
    ).get_json()["pallet_groups"][0]["group_id"]
    foreign = _create_manager(client, auth_headers, warehouse_ids=[2])

    import routes.shipyard.prewarehouse as prewarehouse_routes

    detail_loaded = []

    def forbidden_detail_load(*args, **kwargs):
        detail_loaded.append(True)
        raise AssertionError("unauthorized request must not load the group detail")

    monkeypatch.setattr(
        prewarehouse_routes,
        "get_prewarehouse_pallet_group",
        forbidden_detail_load,
    )
    foreign_response = client.get(f"{GROUPS_URL}/{group_id}", headers=foreign)
    missing_response = client.get(f"{GROUPS_URL}/{uuid.uuid4()}", headers=foreign)
    assert foreign_response.status_code == 403
    assert missing_response.status_code == 403
    assert foreign_response.get_json() == missing_response.get_json() == {
        "error": "Access denied for this warehouse"
    }
    assert detail_loaded == []


def test_detail_is_still_available_to_manager_with_same_warehouse_access(
    client, auth_headers
):
    content = _xlsx([["H-AUTHOK-131", "P-AUTHOK-131", "同仓鉴权物资", 1]])
    imported = _upload(client, auth_headers, content)
    assert imported.status_code == 201, imported.get_json()
    group_id = client.get(
        GROUPS_URL,
        query_string={"warehouse_id": 1},
        headers=auth_headers,
    ).get_json()["pallet_groups"][0]["group_id"]
    manager = _create_manager(client, auth_headers, warehouse_ids=[1])
    response = client.get(f"{GROUPS_URL}/{group_id}", headers=manager)
    assert response.status_code == 200, response.get_json()
    assert response.get_json()["items"][0]["item_name"] == "同仓鉴权物资"


def test_horizontal_merge_from_unmapped_anchor_is_rejected(client, auth_headers):
    content = _xlsx(
        [["NOT_A_SHIP", None, "P-X", "item-x", 7]],
        headers=["辅助列", "工程号（船号）", "托盘号", "物资名称", "到货数量"],
        merges=("A2:B2",),
    )
    with pytest.raises(PrewarehouseParseError) as caught:
        parse_prewarehouse_workbook(content)
    assert caught.value.code == "prewarehouse_import_rejected"
    diagnostic = caught.value.details["diagnostics"][0]
    assert diagnostic["code"] == "MERGED_RANGE_NOT_SINGLE_BUSINESS_COLUMN"
    assert diagnostic["range"] == "A2:B2"
    assert diagnostic["fields"] == ["ship_no"]
    assert diagnostic["anchor_cell"] == "A2"
    assert diagnostic["anchor_in_business_column"] is False

    response = _upload(client, auth_headers, content)
    assert response.status_code == 422, response.get_json()
    body = response.get_json()
    assert body["error"] == "prewarehouse_import_rejected"
    assert body["diagnostics"][0]["code"] == diagnostic["code"]
    assert _count("shipyard_prewarehouse_imports") == 0
    assert _count("shipyard_prewarehouse_pallet_groups") == 0
    assert _count("shipyard_prewarehouse_items") == 0


def test_horizontal_merge_extending_business_anchor_to_unmapped_column_is_rejected(
    client, auth_headers
):
    content = _xlsx(
        [["H-EXTEND-132", "扩展辅助文本", "P-EXTEND-132", "扩展物资", 7]],
        headers=["工程号（船号）", "辅助列", "托盘号", "物资名称", "到货数量"],
        merges=("A2:B2",),
    )
    with pytest.raises(PrewarehouseParseError) as caught:
        parse_prewarehouse_workbook(content)
    assert caught.value.code == "prewarehouse_import_rejected"
    diagnostic = caught.value.details["diagnostics"][0]
    assert diagnostic["code"] == "MERGED_RANGE_NOT_SINGLE_BUSINESS_COLUMN"
    assert diagnostic["range"] == "A2:B2"
    assert diagnostic["fields"] == ["ship_no"]
    assert diagnostic["anchor_cell"] == "A2"
    assert diagnostic["anchor_in_business_column"] is True

    response = _upload(client, auth_headers, content)
    assert response.status_code == 422, response.get_json()
    assert response.get_json()["diagnostics"][0]["code"] == diagnostic["code"]
    assert _count("shipyard_prewarehouse_imports") == 0
    assert _count("shipyard_prewarehouse_pallet_groups") == 0
    assert _count("shipyard_prewarehouse_items") == 0


def test_single_business_column_vertical_merge_still_passes(client, auth_headers):
    content = _xlsx(
        [
            ["辅助甲", "H-VERTICAL-132", "P-VERTICAL-132", "纵向物资甲", 4],
            [None, None, None, "纵向物资乙", 3],
            [None, None, None, "纵向物资丙", 2],
        ],
        headers=["辅助列", "工程号（船号）", "托盘号", "物资名称", "到货数量"],
        merges=("A2:A4", "B2:B4", "C2:C4"),
    )
    parsed = parse_prewarehouse_workbook(content)
    assert len(parsed.pallets) == 1
    pallet = parsed.pallets[0]
    assert (pallet.ship_no, pallet.pallet_no) == (
        "H-VERTICAL-132",
        "P-VERTICAL-132",
    )
    assert [(item.source_row_no, item.item_name) for item in pallet.items] == [
        (2, "纵向物资甲"),
        (3, "纵向物资乙"),
        (4, "纵向物资丙"),
    ]

    response = _upload(client, auth_headers, content)
    assert response.status_code == 201, response.get_json()
    assert response.get_json()["pallet_group_count"] == 1
    assert response.get_json()["item_count"] == 3

"""B173: structured outbound-demand XLSX preview and confirmed order creation."""

from __future__ import annotations

import hashlib
import os
import threading
import uuid
from datetime import date
from io import BytesIO
from pathlib import Path

import psycopg2
import pytest
from openpyxl import Workbook
from sqlalchemy.orm import sessionmaker

from models import database
from services.shipyard.prewarehouse_outbound_import_service import (
    confirm_prewarehouse_outbound_import,
    create_prewarehouse_outbound_import,
)
from tests.shipyard import test_prewarehouse_drawing_counting as drawing


ROOT = Path(__file__).resolve().parents[3]
MIGRATION_125 = (
    ROOT / "db" / "migrations" / "125_shipyard_prewarehouse_outbound_imports.sql"
)
IMPORTS_URL = "/api/shipyard/prewarehouse/outbound-imports"
IN_STOCK_URL = "/api/shipyard/prewarehouse/in-stock-objects"
OLD_OUTBOUND_URL = "/api/shipyard/prewarehouse/outbound-orders"
DEFAULT_HEADERS = [
    "序号",
    "工程号",
    "托盘号",
    "物资描述",
    "数量",
    "单位",
    "保管员",
    "备注",
]
NEW_OUTBOUND_TABLES = (
    "shipyard_prewarehouse_outbound_orders",
    "shipyard_prewarehouse_outbound_order_lines",
    "shipyard_prewarehouse_outbound_confirmations",
    "shipyard_prewarehouse_outbound_allocations",
    "shipyard_prewarehouse_outbound_label_photos",
)
LEGACY_SNAPSHOT_TABLES = (
    "shipyard_outbound_orders",
    "shipyard_outbound_order_lines",
    "shipyard_outbound_confirmations",
    "shipyard_inbound_lines",
    "shipyard_receipts",
    "shipyard_stock_ledger",
    "shipyard_prewarehouse_drawing_count_sessions",
    "shipyard_prewarehouse_drawing_count_receipts",
)


def _ensure_import_schema():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    try:
        cursor = connection.cursor()
        cursor.execute(MIGRATION_125.read_text(encoding="utf-8"))
        cursor.close()
    finally:
        connection.close()


if MIGRATION_125.exists():
    _ensure_import_schema()


def _row(**overrides):
    row = {
        "序号": 1,
        "工程号": "H-173",
        "托盘号": "P-173",
        "物资描述": "规格甲",
        "数量": 2,
        "单位": "件",
        "保管员": "合成保管员",
        "备注": "合成备注",
    }
    row.update(overrides)
    return row


def _populate_sheet(
    worksheet,
    rows,
    *,
    headers=DEFAULT_HEADERS,
    start_col=1,
    header_row=1,
):
    for offset, label in enumerate(headers):
        worksheet.cell(header_row, start_col + offset, label)
    for row_offset, row in enumerate(rows, start=1):
        if isinstance(row, dict):
            values = [
                row.get(
                    label,
                    row.get("物资规格")
                    if label == "物资描述"
                    else row.get("物资描述")
                    if label == "物资规格"
                    else None,
                )
                for label in headers
            ]
        else:
            values = list(row)
        for col_offset, value in enumerate(values):
            worksheet.cell(
                header_row + row_offset,
                start_col + col_offset,
                value,
            )


def _xlsx(
    rows,
    *,
    headers=DEFAULT_HEADERS,
    sheet_title="出库导入",
    source_document_no="OUT-173-001",
    source_date=date(2026, 12, 23),
    meta=True,
    start_col=1,
    header_row=3,
    tail_rows=(),
    merge_title=False,
):
    workbook = Workbook()
    worksheet = workbook.active
    worksheet.title = sheet_title
    metadata_row = 2 if merge_title else 1
    if meta:
        worksheet.cell(metadata_row, start_col + 1, "发放日期")
        worksheet.cell(metadata_row, start_col + 3, "启东前置仓发货单")
        worksheet.cell(metadata_row, start_col + 7, "单号")
        worksheet.cell(metadata_row + 1, start_col + 1, source_date)
        worksheet.cell(
            metadata_row + 1, start_col + 7, source_document_no
        )
    if merge_title:
        worksheet.cell(1, 1, "合成出库需求模板")
        worksheet.merge_cells(
            start_row=1,
            start_column=1,
            end_row=1,
            end_column=start_col + len(headers) + 1,
        )
    _populate_sheet(
        worksheet,
        rows,
        headers=headers,
        start_col=start_col,
        header_row=header_row,
    )
    for offset, row in enumerate(tail_rows, start=1):
        for col_offset, value in enumerate(row):
            worksheet.cell(
                header_row + len(rows) + offset,
                start_col + col_offset,
                value,
            )
    stream = BytesIO()
    workbook.save(stream)
    workbook.close()
    return stream.getvalue()


def _upload(
    client,
    headers,
    content,
    *,
    name="B173-synthetic-outbound.xlsx",
    warehouse_id=1,
):
    return client.post(
        IMPORTS_URL,
        data={
            "warehouse_id": str(warehouse_id),
            "file": (BytesIO(content), name),
        },
        headers=headers,
        content_type="multipart/form-data",
    )


def _upload_ok(client, headers, content=None, **kwargs):
    if content is None:
        content = _xlsx([_row()])
    response = _upload(client, headers, content, **kwargs)
    assert response.status_code == 201, response.get_json()
    return response.get_json()


def _detail(client, headers, import_id):
    return client.get(f"{IMPORTS_URL}/{import_id}", headers=headers)


def _confirm(client, headers, import_id):
    return client.post(f"{IMPORTS_URL}/{import_id}/confirm", headers=headers)


def _confirm_ok(client, headers, import_id, *, expected_status=201):
    response = _confirm(client, headers, import_id)
    assert response.status_code == expected_status, response.get_json()
    return response.get_json()


def _download(client, headers, import_id):
    return client.get(f"{IMPORTS_URL}/{import_id}/file", headers=headers)


def _count(table, where=""):
    return drawing._sql_one(f"SELECT COUNT(*) FROM {table} {where}")[0]


def _import_counts():
    return {
        "imports": _count("shipyard_prewarehouse_outbound_imports"),
        "rows": _count("shipyard_prewarehouse_outbound_import_rows"),
    }


def _outbound_counts():
    return {table: _count(table) for table in NEW_OUTBOUND_TABLES}


def _legacy_counts():
    return {table: _count(table) for table in LEGACY_SNAPSHOT_TABLES}


def _audit_count(action_type):
    return _count("audit_log", "WHERE action_type = " + "'" + action_type + "'")


def _in_stock(client, headers):
    response = client.get(
        IN_STOCK_URL,
        query_string={"warehouse_id": 1, "limit": 200},
        headers=headers,
    )
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _errors_by_row(body):
    grouped = {}
    for error in body["row_errors"]:
        grouped.setdefault(error["row_no"], []).append(error)
    return grouped


def _add_sheet(workbook, title, rows, *, headers=DEFAULT_HEADERS):
    worksheet = workbook.create_sheet(title)
    _populate_sheet(worksheet, rows, headers=headers)
    return worksheet


def _workbook_bytes(workbook):
    stream = BytesIO()
    workbook.save(stream)
    workbook.close()
    return stream.getvalue()


def test_upload_preview_trims_preserves_raw_bytes_and_touches_no_outbound_domain(
    client, auth_headers
):
    rows = [
        {
            "序号": 1,
            "工程号": "  H-173  ",
            "托盘号": " P040-7001 ",
            "物资描述": " 规格甲 ",
            "数量": "2.5",
            "单位": " 件 ",
            "保管员": " 合成保管员 ",
            "备注": " 合成备注 ",
        },
        {
            "序号": "二",
            "工程号": "H-174",
            "托盘号": " / ",
            "物资描述": "   ",
            "数量": 3.125,
            "单位": None,
            "保管员": None,
            "备注": None,
        },
    ]
    content = _xlsx(
        rows,
        source_document_no="  OUT-173-001  ",
        source_date=date(2026, 12, 23),
    )
    before_imports = _import_counts()
    before_outbound = _outbound_counts()
    before_legacy = _legacy_counts()
    before_stock = _in_stock(client, auth_headers)
    before_orders = client.get(
        OLD_OUTBOUND_URL, query_string={"warehouse_id": 1}, headers=auth_headers
    ).get_json()

    response = _upload(client, auth_headers, content, name="../合成出库需求.xlsx")
    assert response.status_code == 201, response.get_json()
    body = response.get_json()
    assert body["warehouse_id"] == 1
    assert body["import_id"] == str(uuid.UUID(body["import_id"]))
    assert body["status"] == "PARSED"
    assert body["source_document_no"] == "OUT-173-001"
    assert body["source_date_raw"] == "2026-12-23"
    assert body["sheet_name"] == "出库导入"
    assert body["row_count"] == 2
    assert body["error_count"] == 0
    assert body["row_errors"] == []
    assert body["can_confirm"] is True
    assert body["created_order_id"] is None
    assert body["confirmed_by"] is None and body["confirmed_at"] is None
    assert body["file_name"] == "合成出库需求.xlsx"
    assert body["file_size"] == len(content)
    assert body["file_sha256"] == hashlib.sha256(content).hexdigest()
    assert body["uploaded_by"] == "admin"
    assert body["uploaded_at"] is not None
    assert len(body["rows"]) == 2

    first, second = body["rows"]
    assert first["source_row_no"] == 4
    assert first["sequence_no"] == "1"
    assert first["ship_no"] == "H-173"
    assert first["pallet_no"] == "P040-7001"
    assert first["material_spec"] == "规格甲"
    assert first["requested_quantity"] == "2.5000"
    assert first["unit"] == "件"
    assert first["keeper"] == "合成保管员"
    assert first["remark"] == "合成备注"
    assert first["errors"] == []
    assert first["created_order_line_id"] is None
    assert first["raw_row"]["工程号"] == "  H-173  "
    assert first["raw_row"]["数量"] == "2.5"
    assert first["raw_row"]["备注"] == " 合成备注 "
    assert second["source_row_no"] == 5
    assert second["sequence_no"] == "二"
    assert second["pallet_no"] == "/"
    assert second["material_spec"] is None
    assert second["requested_quantity"] == "3.1250"
    assert second["unit"] is None and second["keeper"] is None
    assert second["remark"] is None
    assert second["raw_row"]["托盘号"] == " / "
    assert second["raw_row"]["单位"] is None

    assert _import_counts() == {"imports": before_imports["imports"] + 1, "rows": before_imports["rows"] + 2}
    assert _outbound_counts() == before_outbound
    assert _legacy_counts() == before_legacy
    assert _in_stock(client, auth_headers) == before_stock
    assert client.get(
        OLD_OUTBOUND_URL, query_string={"warehouse_id": 1}, headers=auth_headers
    ).get_json() == before_orders

    import_id = body["import_id"]
    detail = _detail(client, auth_headers, import_id)
    assert detail.status_code == 200, detail.get_json()
    assert detail.get_json() == body

    listed = client.get(
        IMPORTS_URL,
        query_string={"warehouse_id": 1, "status": "PARSED"},
        headers=auth_headers,
    )
    assert listed.status_code == 200, listed.get_json()
    listing = listed.get_json()
    assert listing["total"] == 1
    assert listing["limit"] == 50 and listing["offset"] == 0
    assert listing["imports"] == [
        {key: value for key, value in body.items() if key not in ("rows", "row_errors")}
    ]

    downloaded = _download(client, auth_headers, import_id)
    assert downloaded.status_code == 200
    assert downloaded.data == content
    assert downloaded.mimetype.endswith("spreadsheetml.sheet")
    assert downloaded.headers["Content-Disposition"].startswith("attachment")
    assert "no-cache" in downloaded.headers["Cache-Control"]
    assert "max-age=0" in downloaded.headers["Cache-Control"]


def test_header_metadata_are_located_by_label_with_merged_title_and_blank_columns(
    client, auth_headers
):
    content = _xlsx(
        [_row(工程号=" H-MOVED ", 数量="7.2500")],
        start_col=2,
        header_row=5,
        source_document_no="OUT-MOVED-01",
        source_date="2026/12/24",
        merge_title=True,
    )
    body = _upload_ok(client, auth_headers, content)
    assert body["sheet_name"] == "出库导入"
    assert body["source_document_no"] == "OUT-MOVED-01"
    assert body["source_date_raw"] == "2026/12/24"
    assert body["rows"][0]["source_row_no"] == 6
    assert body["rows"][0]["ship_no"] == "H-MOVED"
    assert body["rows"][0]["requested_quantity"] == "7.2500"
    assert body["can_confirm"] is True


def test_sheet_missing_or_ambiguous_is_rejected_without_storing_file(
    client, auth_headers
):
    before = _import_counts()
    workbook = Workbook()
    _populate_sheet(workbook.active, [_row()], headers=DEFAULT_HEADERS)
    _add_sheet(workbook, "第二张可识别表", [_row(工程号="H-OTHER")])
    ambiguous = _upload(client, auth_headers, _workbook_bytes(workbook))
    assert ambiguous.status_code == 422
    error = ambiguous.get_json()
    assert error["error"] == "prewarehouse_outbound_import_invalid"
    assert set(error["candidate_sheets"]) == {"Sheet", "第二张可识别表"}
    assert _import_counts() == before

    workbook = Workbook()
    worksheet = workbook.active
    worksheet.title = "没有表头"
    worksheet["A1"] = "只是一张签字页"
    worksheet["B2"] = "合成签字"
    no_header = _upload(client, auth_headers, _workbook_bytes(workbook))
    assert no_header.status_code == 422
    assert no_header.get_json()["error"] == "prewarehouse_outbound_import_invalid"
    assert _import_counts() == before

    workbook = Workbook()
    worksheet = workbook.active
    worksheet.title = "隐藏表不参与"
    _populate_sheet(worksheet, [_row()], headers=DEFAULT_HEADERS)
    worksheet.sheet_state = "hidden"
    workbook.create_sheet("可见空表")["A1"] = "合成空页"
    hidden_only = _upload(client, auth_headers, _workbook_bytes(workbook))
    assert hidden_only.status_code == 422
    assert _import_counts() == before


def test_multiple_valid_header_rows_are_rejected_without_persisting(
    client, auth_headers
):
    before_imports = _import_counts()
    before_outbound = _outbound_counts()
    short_headers = ["工程号", "物资描述", "数量"]
    full_headers = [
        "序号",
        "工程号",
        "托盘号",
        "物资规格",
        "物资描述",
        "数量",
        "单位",
        "保管员",
        "备注",
    ]

    workbook = Workbook()
    worksheet = workbook.active
    worksheet.title = "一表前列少后列多"
    _populate_sheet(
        worksheet,
        [_row(工程号="H-EARLY-TABLE", 物资描述="前表规格")],
        headers=short_headers,
        header_row=1,
    )
    _populate_sheet(
        worksheet,
        [_row(工程号="H-LATER-TABLE", 物资描述="后表规格")],
        headers=full_headers,
        header_row=4,
    )

    response = _upload(client, auth_headers, _workbook_bytes(workbook))
    assert response.status_code == 422, response.get_json()
    error = response.get_json()
    assert error["error"] == "prewarehouse_outbound_import_invalid"
    assert error["reason"] == "AMBIGUOUS_HEADERS"
    assert error["sheet_name"] == "一表前列少后列多"
    assert error["header_rows"] == [1, 4]
    assert _import_counts() == before_imports
    assert _outbound_counts() == before_outbound


def test_repeated_page_headers_are_rejected_even_with_the_same_mapping(
    client, auth_headers
):
    before_imports = _import_counts()
    before_outbound = _outbound_counts()
    headers = ["序号", "工程号", "物资描述", "数量"]
    workbook = Workbook()
    worksheet = workbook.active
    worksheet.title = "重复页表头"
    _populate_sheet(
        worksheet,
        [_row(序号="1", 工程号="H-PAGE-ONE", 物资描述="第一页规格")],
        headers=headers,
        header_row=1,
    )
    _populate_sheet(
        worksheet,
        [_row(序号="2", 工程号="H-PAGE-TWO", 物资描述="第二页规格")],
        headers=headers,
        header_row=4,
    )

    response = _upload(client, auth_headers, _workbook_bytes(workbook))
    assert response.status_code == 422, response.get_json()
    error = response.get_json()
    assert error["reason"] == "AMBIGUOUS_HEADERS"
    assert error["header_rows"] == [1, 4]
    assert _import_counts() == before_imports
    assert _outbound_counts() == before_outbound


def test_material_spec_preferred_over_description_and_conflicts_are_row_errors(
    client, auth_headers
):
    headers = ["序号", "工程号", "托盘号", "物资规格", "物资描述", "数量"]
    rows = [
        ["1", "H-1", "P-1", "规格甲", "规格甲", 1],
        ["2", "H-1", "P-1", "规格甲", "规格乙", 2],
        ["3", "H-1", "P-1", "规格丙", None, 3],
        ["4", "H-1", "P-1", None, "描述丁", 4],
    ]
    body = _upload_ok(
        client,
        auth_headers,
        _xlsx(rows, headers=headers, source_document_no=""),
    )
    assert body["source_document_no"] is None
    assert body["source_date_raw"] == "2026-12-23"
    assert body["row_count"] == 4
    assert body["can_confirm"] is False
    assert [row["material_spec"] for row in body["rows"]] == [
        "规格甲",
        "规格甲",
        "规格丙",
        "描述丁",
    ]
    assert body["rows"][0]["errors"] == []
    assert body["rows"][1]["errors"][0]["field"] == "material_spec"
    assert body["rows"][1]["errors"][0]["code"] == "MATERIAL_SPEC_CONFLICT"
    assert body["rows"][2]["errors"] == []
    assert body["rows"][3]["errors"] == []
    assert body["error_count"] == len(body["row_errors"]) == 1
    assert _confirm(client, auth_headers, body["import_id"]).status_code == 409
    assert _outbound_counts()["shipyard_prewarehouse_outbound_orders"] == 0

    description_only = _xlsx(
        [["1", "H-2", "P-2", "描述规格", 5]],
        headers=["序号", "工程号", "托盘号", "物资描述", "数量"],
        source_document_no="OUT-DESC-ONLY",
    )
    second = _upload_ok(client, auth_headers, description_only)
    assert second["rows"][0]["material_spec"] == "描述规格"
    assert second["can_confirm"] is True

    missing_spec_header = _xlsx(
        [["1", "H-3", "P-3", 5]],
        headers=["序号", "工程号", "托盘号", "数量"],
    )
    rejected = _upload(client, auth_headers, missing_spec_header)
    assert rejected.status_code == 422
    assert rejected.get_json()["error"] == "prewarehouse_outbound_import_invalid"
    assert rejected.get_json()["reason"] == "HEADER_NOT_FOUND"

    duplicate_spec_headers = _xlsx(
        [["1", "H-4", "P-4", "规格甲", "规格甲", 5]],
        headers=["序号", "工程号", "托盘号", "物资规格", "物资规格", "数量"],
    )
    rejected = _upload(client, auth_headers, duplicate_spec_headers)
    assert rejected.status_code == 422
    assert rejected.get_json()["error"] == "prewarehouse_outbound_import_invalid"
    assert rejected.get_json()["reason"] == "HEADER_CONFLICT"


def test_bad_rows_report_every_field_and_never_partially_create_an_order(
    client, auth_headers
):
    rows = [
        _row(序号=1, 工程号=None, 数量=1),
        _row(序号=2, 工程号="H-2", 数量=None),
        _row(序号=3, 工程号="H-3", 数量="not-a-number"),
        _row(序号=4, 工程号="H-4", 数量=True),
        _row(序号=5, 工程号="H-5", 数量=float("nan")),
        _row(序号=6, 工程号="H-6", 数量=0),
        _row(序号=7, 工程号="H-7", 数量=-1),
        _row(序号=8, 工程号="H-8", 数量="1.23456"),
        _row(序号=9, 工程号="H-9", 数量="100000000000000"),
        _row(序号=10, 工程号="H-10", 数量=float("inf")),
        _row(序号=11, 工程号="H-11", 数量="1", 托盘号="P" * 129),
        _row(序号=12, 工程号="H-12", 数量="1", 物资描述="规" * 501),
        _row(序号=13, 工程号="H-13", 数量="1", 单位="件" * 65),
        _row(序号=14, 工程号="H\n14", 数量="1"),
        _row(序号=15, 工程号="H-15", 数量="1"),
    ]
    rows[1]["物资描述"] = "规格有效"
    rows[-1]["工程号"] = "H-15-OK"
    oops_length = "H" * 256
    rows[10]["工程号"] = "H-11"
    rows.append(_row(序号=16, 工程号=oops_length, 数量="1"))

    body = _upload_ok(client, auth_headers, _xlsx(rows))
    assert body["status"] == "PARSED"
    assert body["row_count"] == len(rows)
    assert body["can_confirm"] is False
    assert body["error_count"] == len(body["row_errors"])
    grouped = _errors_by_row(body)
    expected_fields = {
        4: {"ship_no"},
        5: {"requested_quantity"},
        6: {"requested_quantity"},
        7: {"requested_quantity"},
        8: {"requested_quantity"},
        9: {"requested_quantity"},
        10: {"requested_quantity"},
        11: {"requested_quantity"},
        12: {"requested_quantity"},
        13: {"requested_quantity"},
        14: {"pallet_no"},
        15: {"material_spec"},
        16: {"unit"},
        17: {"ship_no"},
        18: set(),
        19: {"ship_no"},
    }
    assert set(grouped) == {
        row_no for row_no, fields in expected_fields.items() if fields
    }
    for row_no, fields in expected_fields.items():
        actual = {error["field"] for error in grouped.get(row_no, [])}
        assert actual == fields, (row_no, grouped.get(row_no))
        for error in grouped.get(row_no, []):
            assert error["message"]
            assert error["code"]
            assert error["column"]

    overlong = body["rows"][-1]
    assert len(overlong["ship_no"]) == 256
    assert overlong["ship_no"] == oops_length
    assert body["rows"][10]["pallet_no"] == "P" * 129
    assert len(body["rows"][11]["material_spec"]) == 501
    assert len(body["rows"][12]["unit"]) == 65
    assert body["rows"][13]["ship_no"] == "H\n14"
    assert body["rows"][14]["errors"] == []

    for _ in range(2):
        response = _confirm(client, auth_headers, body["import_id"])
        assert response.status_code == 409
        assert response.get_json()["error"] == "prewarehouse_outbound_import_conflict"
    assert _outbound_counts()["shipyard_prewarehouse_outbound_orders"] == 0
    detail = _detail(client, auth_headers, body["import_id"]).get_json()
    assert detail["status"] == "PARSED"
    assert all(row["created_order_line_id"] is None for row in detail["rows"])


def test_numeric_boundaries_and_footer_only_sheet(client, auth_headers):
    rows = [
        ["1", "H-1", "P-1", "规一", "99999999999999.9999"],
        ["2", "H-2", "P-2", "规二", 1.2300],
        ["3", "H-3", "P-3", "规三", "1.23000"],
        ["4", "H-4", "P-4", "规四", "0.0001"],
        ["5", "H-5", "P-5", "规五", 7],
    ]
    headers = ["序号", "工程号", "托盘号", "物资描述", "数量"]
    body = _upload_ok(client, auth_headers, _xlsx(rows, headers=headers))
    assert body["can_confirm"] is True
    assert [row["requested_quantity"] for row in body["rows"]] == [
        "99999999999999.9999",
        "1.2300",
        "1.2300",
        "0.0001",
        "7.0000",
    ]
    assert all(row["raw_row"] is not None for row in body["rows"])

    footer_rows = [
        [None, None, None, None, None, "单位", "签名", "仅页脚字段没有关键数据"],
        ["", "", "", "", "", "", "", "                 前置仓信息员：合成签名"],
        [],
    ]
    empty = _upload_ok(
        client,
        auth_headers,
        _xlsx([], headers=DEFAULT_HEADERS, tail_rows=footer_rows),
    )
    assert empty["rows"] == []
    assert empty["row_errors"] == []
    assert empty["row_count"] == 0 and empty["error_count"] == 0
    assert empty["can_confirm"] is False
    denied = _confirm(client, auth_headers, empty["import_id"])
    assert denied.status_code == 409
    assert denied.get_json()["reason"] == "IMPORT_HAS_NO_ROWS"
    assert _outbound_counts()["shipyard_prewarehouse_outbound_orders"] == 0

    key_only_footer = _upload_ok(
        client,
        auth_headers,
        _xlsx([], tail_rows=[["签名页序号"] + [None] * 7]),
    )
    assert key_only_footer["row_count"] == 1
    assert key_only_footer["can_confirm"] is False
    assert key_only_footer["rows"][0]["errors"][0]["field"] == "ship_no"


def test_confirm_creates_one_pending_order_in_order_and_replays_without_new_writes(
    client, auth_headers
):
    first = _row(序号="20", 工程号=" H-FIRST ", 托盘号=" P-FIRST ", 物资描述=" 规格甲 ", 数量="2.5")
    second = _row(序号="10", 工程号="H-SECOND", 托盘号="/", 物资描述="", 数量="4")
    content = _xlsx(
        [first, second],
        headers=["序号", "工程号", "托盘号", "物资规格", "数量", "单位", "保管员", "备注"],
        source_document_no=" OUT-CONFIRM-173 ",
    )
    uploaded = _upload_ok(client, auth_headers, content)
    import_id = uploaded["import_id"]
    before_outbound = _outbound_counts()
    before_legacy = _legacy_counts()
    before_stock = _in_stock(client, auth_headers)
    before_order_audit = _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_ORDER_CREATED")
    before_confirm_audit = _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_IMPORT_CONFIRMED")

    result = _confirm_ok(client, auth_headers, import_id)
    confirmed = result["import"]
    order = result["order"]
    assert confirmed["status"] == "CONFIRMED"
    assert confirmed["created_order_id"] == order["order_id"]
    assert confirmed["confirmed_by"] == "admin"
    assert confirmed["confirmed_at"] is not None
    assert confirmed["can_confirm"] is False
    assert confirmed["row_count"] == 2 and confirmed["error_count"] == 0
    assert [line["line_id"] for line in order["lines"]] == [
        row["created_order_line_id"] for row in confirmed["rows"]
    ]
    assert [row["created_order_line_id"] for row in confirmed["rows"]] == [
        line["line_id"] for line in order["lines"]
    ]

    assert order["warehouse_id"] == 1
    assert order["source_document_no"] == "OUT-CONFIRM-173"
    assert order["status"] == "PENDING"
    assert order["created_by"] == "admin"
    assert order["confirmations"] == []
    assert order["allocations"] == [] and order["photos"] == []
    assert order["requested_quantity_total"] == "6.5000"
    assert order["fulfilled_quantity_total"] == "0.0000"
    assert order["remaining_quantity_total"] == "6.5000"
    assert [line["line_no"] for line in order["lines"]] == [1, 2]
    assert [(line["ship_no"], line["pallet_no"], line["material_spec"], line["requested_quantity"]) for line in order["lines"]] == [
        ("H-FIRST", "P-FIRST", "规格甲", "2.5000"),
        ("H-SECOND", "/", None, "4.0000"),
    ]
    assert all(line["fulfilled_quantity"] == "0.0000" for line in order["lines"])
    assert all(line["status"] == "PENDING" for line in order["lines"])
    assert all(line["confirmations"] == [] and line["allocations"] == [] for line in order["lines"])
    after_outbound = _outbound_counts()
    assert after_outbound == {
        **before_outbound,
        "shipyard_prewarehouse_outbound_orders": before_outbound["shipyard_prewarehouse_outbound_orders"] + 1,
        "shipyard_prewarehouse_outbound_order_lines": before_outbound["shipyard_prewarehouse_outbound_order_lines"] + 2,
    }
    assert after_outbound["shipyard_prewarehouse_outbound_confirmations"] == before_outbound["shipyard_prewarehouse_outbound_confirmations"]
    assert after_outbound["shipyard_prewarehouse_outbound_allocations"] == before_outbound["shipyard_prewarehouse_outbound_allocations"]
    assert _legacy_counts() == before_legacy
    assert _in_stock(client, auth_headers) == before_stock
    assert _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_ORDER_CREATED") == before_order_audit + 1
    assert _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_IMPORT_CONFIRMED") == before_confirm_audit + 1
    created_audit = drawing._sql_one(
        """
        SELECT details FROM audit_log
         WHERE action_type = 'SHIPYARD_PREWAREHOUSE_OUTBOUND_ORDER_CREATED'
           AND details::jsonb ->> 'order_id' = %s
        """,
        (order["order_id"],),
    )
    assert created_audit is not None
    assert created_audit[0]["order_id"] == order["order_id"]
    assert created_audit[0]["import_id"] == import_id

    before_replay_counts = (_import_counts(), _outbound_counts(), _legacy_counts(), _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_ORDER_CREATED"), _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_IMPORT_CONFIRMED"))
    replay = _confirm_ok(client, auth_headers, import_id, expected_status=200)
    assert replay == result
    assert (_import_counts(), _outbound_counts(), _legacy_counts(), _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_ORDER_CREATED"), _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_IMPORT_CONFIRMED")) == before_replay_counts
    assert client.get(
        OLD_OUTBOUND_URL + "/" + order["order_id"], headers=auth_headers
    ).get_json() == order

    duplicate = _upload(client, auth_headers, content)
    assert duplicate.status_code == 409
    conflict = duplicate.get_json()
    assert conflict["error"] == "prewarehouse_outbound_import_conflict"
    assert conflict["reason"] == "FILE_ALREADY_CONFIRMED"
    assert conflict["import_id"] == import_id
    assert conflict["created_order_id"] == order["order_id"]
    assert _import_counts() == before_replay_counts[0]


def test_same_file_is_idempotent_while_parsed_and_different_bytes_are_new(
    client, auth_headers
):
    first_content = _xlsx([_row()])
    first = _upload_ok(client, auth_headers, first_content, name="first.xlsx")
    before_audits = _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_IMPORT_CREATED")
    again = _upload(client, auth_headers, first_content, name="renamed.xlsx")
    assert again.status_code == 200, again.get_json()
    assert again.get_json() == first
    assert _import_counts() == {"imports": 1, "rows": 1}
    assert _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_IMPORT_CREATED") == before_audits
    detail = _detail(client, auth_headers, first["import_id"]).get_json()
    assert detail["file_name"] == "first.xlsx"
    assert detail["rows"] == first["rows"]

    second_content = _xlsx([_row(工程号="H-SECOND-FILE")])
    second = _upload_ok(client, auth_headers, second_content, name="second.xlsx")
    assert second["import_id"] != first["import_id"]
    assert second["rows"][0]["ship_no"] == "H-SECOND-FILE"
    assert _import_counts() == {"imports": 2, "rows": 2}


def test_confirmation_failure_rolls_back_order_lines_links_audits_and_keeps_parsed(
    client, auth_headers, monkeypatch
):
    import services.shipyard.prewarehouse_outbound_import_service as service

    content = _xlsx([_row(), _row(工程号="H-SECOND")])
    uploaded = _upload_ok(client, auth_headers, content)
    import_id = uploaded["import_id"]
    before_outbound = _outbound_counts()
    before_audit = _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_ORDER_CREATED")
    before_confirm_audit = _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_IMPORT_CONFIRMED")

    def fail_audit(*args, **kwargs):
        raise RuntimeError("B173 synthetic audit failure")

    monkeypatch.setattr(service, "write_audit_log", fail_audit)
    with pytest.raises(RuntimeError, match="B173 synthetic audit failure"):
        _confirm(client, auth_headers, import_id)
    assert _outbound_counts() == before_outbound
    assert _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_ORDER_CREATED") == before_audit
    assert _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_IMPORT_CONFIRMED") == before_confirm_audit
    detail = _detail(client, auth_headers, import_id).get_json()
    assert detail["status"] == "PARSED"
    assert detail["created_order_id"] is None
    assert detail["confirmed_by"] is None and detail["confirmed_at"] is None
    assert all(row["created_order_line_id"] is None for row in detail["rows"])
    assert _import_counts() == {"imports": 1, "rows": 2}

    monkeypatch.undo()
    replay = _confirm_ok(client, auth_headers, import_id)
    assert replay["import"]["status"] == "CONFIRMED"
    assert _outbound_counts()["shipyard_prewarehouse_outbound_orders"] == before_outbound["shipyard_prewarehouse_outbound_orders"] + 1
    assert _outbound_counts()["shipyard_prewarehouse_outbound_order_lines"] == before_outbound["shipyard_prewarehouse_outbound_order_lines"] + 2


def test_upload_request_format_size_and_formula_error_rejections(
    client, auth_headers
):
    not_multipart = client.post(
        IMPORTS_URL,
        json={"warehouse_id": 1},
        headers=auth_headers,
    )
    assert not_multipart.status_code == 415
    assert not_multipart.get_json()["error"] == "unsupported_media_type"

    no_file = client.post(
        IMPORTS_URL,
        data={"warehouse_id": "1"},
        headers=auth_headers,
        content_type="multipart/form-data",
    )
    assert no_file.status_code == 400
    assert no_file.get_json()["error"] == "file_required"

    for bad_id in ("", "abc", "0", "-1"):
        response = client.post(
            IMPORTS_URL,
            data={
                "warehouse_id": bad_id,
                "file": (BytesIO(b"x"), "bad.xls"),
            },
            headers=auth_headers,
            content_type="multipart/form-data",
        )
        assert response.status_code == 400, (bad_id, response.get_json())
        assert response.get_json()["error"] == "prewarehouse_outbound_request_invalid"

    invalid_extension = _upload(
        client, auth_headers, b"not xlsx", name="outbound.xls"
    )
    assert invalid_extension.status_code == 422
    assert invalid_extension.get_json()["error"] == "prewarehouse_outbound_import_invalid"
    assert invalid_extension.get_json()["reason"] == "UNSUPPORTED_FILE_TYPE"

    empty = _upload(client, auth_headers, b"")
    assert empty.status_code == 422
    assert empty.get_json()["reason"] == "EMPTY_FILE"

    corrupt = _upload(client, auth_headers, b"not a zip workbook")
    assert corrupt.status_code == 422
    assert corrupt.get_json()["error"] == "prewarehouse_outbound_import_invalid"
    assert corrupt.get_json()["reason"] in (
        "XLSX_INVALID_ARCHIVE",
        "INVALID_XLSX",
    )

    oversized = _upload(
        client,
        auth_headers,
        b"x" * (10 * 1024 * 1024 + 1),
    )
    assert oversized.status_code == 413

    nonexistent = _upload(
        client,
        auth_headers,
        _xlsx([_row()]),
        warehouse_id=2147483647,
    )
    assert nonexistent.status_code == 422
    assert nonexistent.get_json()["error"] == "prewarehouse_outbound_import_invalid"
    assert nonexistent.get_json()["reason"] == "WAREHOUSE_NOT_FOUND"

    workbook = Workbook()
    worksheet = workbook.active
    worksheet.title = "公式错误"
    _populate_sheet(
        worksheet,
        [_row(工程号="H-FORMULA-1"), _row(工程号="H-FORMULA-2")],
        headers=DEFAULT_HEADERS,
    )
    worksheet.cell(1, 9).value = "图号"
    worksheet.cell(2, 9).value = "D-FORM-1"
    worksheet.cell(3, 9).value = "#REF!"
    worksheet.cell(2, 5).value = "#DIV/0!"
    worksheet.cell(3, 8).value = "#N/A"
    formula_body = _upload_ok(client, auth_headers, _workbook_bytes(workbook))
    assert formula_body["source_document_no"] is None
    assert formula_body["source_date_raw"] is None
    assert formula_body["can_confirm"] is False
    assert formula_body["rows"][0]["errors"][0]["code"] == "FORMULA_ERROR"
    assert formula_body["rows"][0]["errors"][0]["field"] == "requested_quantity"
    assert formula_body["rows"][1]["errors"][0]["code"] == "FORMULA_ERROR"
    assert formula_body["rows"][1]["errors"][0]["field"] == "remark"
    assert {error["field"] for error in formula_body["rows"][1]["errors"]} == {
        "remark",
        "图号",
    }
    assert formula_body["rows"][0]["raw_row"]["数量"] == "#DIV/0!"
    assert formula_body["rows"][1]["raw_row"]["备注"] == "#N/A"
    assert formula_body["rows"][0]["raw_row"]["图号"] == "D-FORM-1"
    assert formula_body["rows"][1]["raw_row"]["图号"] == "#REF!"
    assert _confirm(client, auth_headers, formula_body["import_id"]).status_code == 409


def test_inline_metadata_merged_data_cells_and_empty_optional_cells(
    client, auth_headers
):
    workbook = Workbook()
    worksheet = workbook.active
    worksheet.title = "合并合成表"
    worksheet["A1"] = "单号：OUT-INLINE-173"
    worksheet["D1"] = "发放日期: 2026/12/26"
    headers = ["序号", "工程号", "托盘号", "物资描述", "数量", "单位", "保管员"]
    for column, label in enumerate(headers, start=1):
        worksheet.cell(3, column, label)
    worksheet.merge_cells("G3:H3")
    data = [
        [1, "H-MERGE", "P-MERGE", "合并规格", 2, None, None],
        [2, None, None, None, 3, None, None],
    ]
    for row_offset, values in enumerate(data, start=4):
        for column, value in enumerate(values, start=1):
            worksheet.cell(row_offset, column, value)
    worksheet.merge_cells("B4:B5")
    worksheet.merge_cells("C4:C5")
    worksheet.merge_cells("D4:D5")
    body = _upload_ok(client, auth_headers, _workbook_bytes(workbook))
    assert body["source_document_no"] == "OUT-INLINE-173"
    assert body["source_date_raw"] == "2026/12/26"
    assert body["can_confirm"] is True
    assert [row["ship_no"] for row in body["rows"]] == ["H-MERGE", "H-MERGE"]
    assert [row["pallet_no"] for row in body["rows"]] == ["P-MERGE", "P-MERGE"]
    assert [row["material_spec"] for row in body["rows"]] == ["合并规格", "合并规格"]
    assert [row["requested_quantity"] for row in body["rows"]] == ["2.0000", "3.0000"]
    assert body["rows"][1]["raw_row"]["工程号"] == "H-MERGE"
    assert body["rows"][1]["raw_row"]["单位"] is None


def test_adjacent_metadata_wins_over_a_wide_merged_banner_below(
    client, auth_headers
):
    workbook = Workbook()
    worksheet = workbook.active
    worksheet.title = "合成标题干扰"
    worksheet["A1"] = "单号"
    worksheet["B1"] = "OUT-REAL-173"
    worksheet["D1"] = "发放日期"
    worksheet["E1"] = "2026-12-27"
    worksheet["A2"] = "启东前置仓发货单"
    worksheet.merge_cells("A2:H2")
    _populate_sheet(
        worksheet,
        [_row(工程号="H-REAL-METADATA")],
        headers=DEFAULT_HEADERS,
        header_row=3,
    )
    body = _upload_ok(client, auth_headers, _workbook_bytes(workbook))
    assert body["source_document_no"] == "OUT-REAL-173"
    assert body["source_date_raw"] == "2026-12-27"
    assert body["rows"][0]["ship_no"] == "H-REAL-METADATA"

    workbook = Workbook()
    worksheet = workbook.active
    worksheet.title = "合成标题非单号"
    worksheet["A1"] = "单号"
    worksheet["A2"] = "启东前置仓发货单"
    worksheet.merge_cells("A2:H2")
    _populate_sheet(
        worksheet,
        [_row(工程号="H-NO-DOCUMENT")],
        headers=DEFAULT_HEADERS,
        header_row=3,
    )
    second = _upload_ok(client, auth_headers, _workbook_bytes(workbook))
    assert second["source_document_no"] is None
    assert second["rows"][0]["ship_no"] == "H-NO-DOCUMENT"

    workbook = Workbook()
    worksheet = workbook.active
    worksheet.title = "合成右侧标题干扰"
    worksheet["B1"] = "单号"
    worksheet["C1"] = "启东前置仓发货单"
    worksheet["B2"] = "OUT-BELOW-173"
    _populate_sheet(
        worksheet,
        [_row(工程号="H-BELOW-WINS")],
        headers=DEFAULT_HEADERS,
        header_row=3,
    )
    third = _upload_ok(client, auth_headers, _workbook_bytes(workbook))
    assert third["source_document_no"] == "OUT-BELOW-173"
    assert third["rows"][0]["ship_no"] == "H-BELOW-WINS"

    workbook = Workbook()
    worksheet = workbook.active
    worksheet.title = "合并值在右侧"
    worksheet["A1"] = "单号"
    worksheet["B1"] = "OUT-RIGHT-MERGED-173"
    worksheet.merge_cells("B1:D1")
    _populate_sheet(
        worksheet,
        [_row(工程号="H-RIGHT-MERGED")],
        headers=DEFAULT_HEADERS,
        header_row=3,
    )
    fourth = _upload_ok(client, auth_headers, _workbook_bytes(workbook))
    assert fourth["source_document_no"] == "OUT-RIGHT-MERGED-173"
    assert fourth["rows"][0]["ship_no"] == "H-RIGHT-MERGED"


def test_metadata_right_neighbour_wins_before_far_below_values(
    client, auth_headers
):
    workbook = Workbook()
    worksheet = workbook.active
    worksheet.title = "同行右侧优先"
    worksheet["A1"] = "单号"
    worksheet["B1"] = "OUT-NEAR-174"
    worksheet["A2"] = "OUT-FAR-BELOW-174"
    worksheet["D1"] = "发放日期"
    worksheet["E1"] = date(2026, 12, 27)
    _populate_sheet(
        worksheet,
        [_row(工程号="H-METADATA-NEAR")],
        headers=DEFAULT_HEADERS,
        header_row=4,
    )

    body = _upload_ok(client, auth_headers, _workbook_bytes(workbook))
    assert body["source_document_no"] == "OUT-NEAR-174"
    assert body["source_date_raw"] == "2026-12-27"
    assert body["rows"][0]["ship_no"] == "H-METADATA-NEAR"


def test_metadata_does_not_cross_a_label_into_the_next_fields_values(
    client, auth_headers
):
    workbook = Workbook()
    worksheet = workbook.active
    worksheet.title = "标签阻断远端值"
    worksheet["A1"] = "单号"
    worksheet["A2"] = "发放日期"
    worksheet["A3"] = date(2026, 12, 27)
    _populate_sheet(
        worksheet,
        [_row(工程号="H-METADATA-BARRIER")],
        headers=DEFAULT_HEADERS,
        header_row=5,
    )

    body = _upload_ok(client, auth_headers, _workbook_bytes(workbook))
    assert body["source_document_no"] is None
    assert body["source_date_raw"] == "2026-12-27"
    assert body["rows"][0]["ship_no"] == "H-METADATA-BARRIER"


def test_metadata_right_neighbour_rejects_caption_text_then_uses_below(
    client, auth_headers
):
    workbook = Workbook()
    worksheet = workbook.active
    worksheet.title = "右侧表头词不是单号"
    worksheet["A1"] = "单号"
    worksheet["B1"] = "备注"
    worksheet["A2"] = "OUT-REAL-BELOW-174"
    worksheet["D1"] = "发放日期"
    worksheet["E1"] = "备注"
    worksheet["D2"] = date(2026, 12, 27)
    _populate_sheet(
        worksheet,
        [_row(工程号="H-METADATA-CAPTION")],
        headers=DEFAULT_HEADERS,
        header_row=4,
    )

    body = _upload_ok(client, auth_headers, _workbook_bytes(workbook))
    assert body["source_document_no"] == "OUT-REAL-BELOW-174"
    assert body["source_date_raw"] == "2026-12-27"
    assert body["rows"][0]["ship_no"] == "H-METADATA-CAPTION"

    workbook = Workbook()
    worksheet = workbook.active
    worksheet.title = "右侧未知日期抬头"
    worksheet["A1"] = "单号"
    worksheet["B1"] = "发货日期"
    worksheet["A2"] = "OUT-BELOW-REAL-174"
    _populate_sheet(
        worksheet,
        [_row(工程号="H-METADATA-DATE-CAPTION")],
        headers=DEFAULT_HEADERS,
        header_row=4,
    )

    second = _upload_ok(client, auth_headers, _workbook_bytes(workbook))
    assert second["source_document_no"] == "OUT-BELOW-REAL-174"
    assert second["source_date_raw"] is None
    assert second["rows"][0]["ship_no"] == "H-METADATA-DATE-CAPTION"


def test_metadata_blank_row_does_not_scan_down_to_unrelated_text(
    client, auth_headers
):
    workbook = Workbook()
    worksheet = workbook.active
    worksheet.title = "空行不跨界取值"
    worksheet["A1"] = "单号"
    worksheet["A3"] = "合成备注"
    worksheet["D1"] = "发放日期: 2026/12/27"
    _populate_sheet(
        worksheet,
        [_row(工程号="H-METADATA-BLANK-ROW")],
        headers=DEFAULT_HEADERS,
        header_row=5,
    )

    body = _upload_ok(client, auth_headers, _workbook_bytes(workbook))
    assert body["source_document_no"] is None
    assert body["source_date_raw"] == "2026/12/27"
    assert body["rows"][0]["ship_no"] == "H-METADATA-BLANK-ROW"


def test_wide_merged_signature_blocks_are_not_mistaken_for_business_rows(
    client, auth_headers
):
    workbook = Workbook()
    worksheet = workbook.active
    worksheet.title = "合成签字区"
    worksheet["B1"] = "发放日期"
    worksheet["B2"] = date(2026, 12, 23)
    worksheet["H1"] = "单号"
    worksheet["H2"] = "OUT-SIGNATURE-173"
    _populate_sheet(
        worksheet,
        [_row(工程号="H-SIGNATURE-ONE")],
        headers=DEFAULT_HEADERS,
        start_col=2,
        header_row=3,
    )
    worksheet["B6"] = "合成前置仓信息员：签名甲    合成保管员：签名乙"
    worksheet.merge_cells("B6:I9")
    worksheet["B10"] = "合成日期：2026-12-23"
    worksheet.merge_cells("B10:I11")
    body = _upload_ok(client, auth_headers, _workbook_bytes(workbook))
    assert body["sheet_name"] == "合成签字区"
    assert body["source_document_no"] == "OUT-SIGNATURE-173"
    assert body["source_date_raw"] == "2026-12-23"
    assert body["row_count"] == 1
    assert body["error_count"] == 0
    assert body["rows"][0]["source_row_no"] == 4
    assert body["rows"][0]["ship_no"] == "H-SIGNATURE-ONE"
    assert body["can_confirm"] is True


def test_parser_resource_budgets_reject_before_persisting(
    client, auth_headers, monkeypatch
):
    import services.shipyard.prewarehouse_outbound_import_parser as parser

    before = _import_counts()
    monkeypatch.setattr(parser, "MAX_RAW_BATCH_JSON_BYTES", 100)
    too_much_raw = _upload(
        client,
        auth_headers,
        _xlsx([_row(工程号="H-RAW-BUDGET")]),
    )
    assert too_much_raw.status_code == 422
    assert too_much_raw.get_json()["reason"] == "RAW_BATCH_TOO_LARGE"
    assert _import_counts() == before

    monkeypatch.setattr(parser, "MAX_RAW_BATCH_JSON_BYTES", 16 * 1024 * 1024)
    monkeypatch.setattr(parser, "MAX_MERGED_RANGES", 1)
    workbook = Workbook()
    worksheet = workbook.active
    worksheet.title = "合并区域预算"
    worksheet["A1"] = "合成标题"
    worksheet.merge_cells("A1:C1")
    _populate_sheet(
        worksheet,
        [_row(工程号="H-MERGE-BUDGET")],
        headers=DEFAULT_HEADERS,
        header_row=3,
    )
    worksheet["A2"] = "合成说明"
    worksheet.merge_cells("A2:B2")
    too_many_merges = _upload(
        client, auth_headers, _workbook_bytes(workbook)
    )
    assert too_many_merges.status_code == 422
    assert too_many_merges.get_json()["reason"] == "SHEET_TOO_LARGE"
    assert _import_counts() == before

    monkeypatch.setattr(parser, "MAX_MERGED_RANGES", 2000)
    monkeypatch.setattr(parser, "MAX_SCAN_ROWS", 3)
    too_many_rows = _upload(
        client,
        auth_headers,
        _xlsx([_row(工程号="H-ROW-BUDGET")]),
    )
    assert too_many_rows.status_code == 422
    assert too_many_rows.get_json()["reason"] == "SHEET_TOO_LARGE"
    assert too_many_rows.get_json()["max_rows"] == 3
    assert _import_counts() == before


def test_many_rows_keep_excel_order_and_all_lines_on_one_confirmation(
    client, auth_headers
):
    count = 150
    rows = [
        [
            str(count - index),
            f"H-BULK-{index:03d}",
            f"P-BULK-{index:03d}",
            f"规格-{index:03d}",
            str((index % 17) + 1),
        ]
        for index in range(count)
    ]
    content = _xlsx(
        rows,
        headers=["序号", "工程号", "托盘号", "物资描述", "数量"],
        source_document_no="OUT-BULK-173",
    )
    uploaded = _upload_ok(client, auth_headers, content)
    assert uploaded["row_count"] == count
    assert uploaded["error_count"] == 0
    assert uploaded["rows"][0]["sequence_no"] == "150"
    assert uploaded["rows"][-1]["sequence_no"] == "1"
    assert uploaded["can_confirm"] is True
    result = _confirm_ok(client, auth_headers, uploaded["import_id"])
    order = result["order"]
    assert order["status"] == "PENDING"
    assert len(order["lines"]) == count
    assert [line["line_no"] for line in order["lines"]] == list(
        range(1, count + 1)
    )
    assert [line["ship_no"] for line in order["lines"]] == [
        f"H-BULK-{index:03d}" for index in range(count)
    ]
    assert [line["line_id"] for line in order["lines"]] == [
        row["created_order_line_id"] for row in result["import"]["rows"]
    ]
    assert _outbound_counts()["shipyard_prewarehouse_outbound_order_lines"] == count
    assert _outbound_counts()["shipyard_prewarehouse_outbound_allocations"] == 0
    assert _outbound_counts()["shipyard_prewarehouse_outbound_confirmations"] == 0


@pytest.mark.parametrize(
    ("count", "spec"),
    [
        (20, "合成物资规格甲"),
        (30, "中文规格"),
    ],
)
def test_medium_confirmations_use_small_audit_details_and_replay_idempotently(
    client, auth_headers, count, spec
):
    rows = [
        _row(
            序号=str(index + 1),
            工程号="H-174",
            托盘号="P-174",
            物资描述=spec,
            数量=str((index % 17) + 1),
        )
        for index in range(count)
    ]
    content = _xlsx(
        rows,
        headers=["序号", "工程号", "托盘号", "物资描述", "数量"],
        source_document_no="OUT-MID-174",
    )
    uploaded = _upload_ok(client, auth_headers, content)
    assert uploaded["row_count"] == count
    assert uploaded["error_count"] == 0
    assert uploaded["can_confirm"] is True

    before_order_audits = _audit_count(
        "SHIPYARD_PREWAREHOUSE_OUTBOUND_ORDER_CREATED"
    )
    before_confirm_audits = _audit_count(
        "SHIPYARD_PREWAREHOUSE_OUTBOUND_IMPORT_CONFIRMED"
    )
    result = _confirm_ok(client, auth_headers, uploaded["import_id"])
    order = result["order"]
    lines = order["lines"]
    assert order["status"] == "PENDING"
    assert len(lines) == count
    assert [line["line_no"] for line in lines] == list(range(1, count + 1))
    assert [line["line_id"] for line in lines] == [
        row["created_order_line_id"] for row in result["import"]["rows"]
    ]
    assert _audit_count(
        "SHIPYARD_PREWAREHOUSE_OUTBOUND_ORDER_CREATED"
    ) == before_order_audits + 1
    assert _audit_count(
        "SHIPYARD_PREWAREHOUSE_OUTBOUND_IMPORT_CONFIRMED"
    ) == before_confirm_audits + 1

    audit_row = drawing._sql_one(
        """
        SELECT details FROM audit_log
         WHERE action_type = 'SHIPYARD_PREWAREHOUSE_OUTBOUND_ORDER_CREATED'
           AND details::jsonb ->> 'order_id' = %s
        """,
        (order["order_id"],),
    )
    assert audit_row is not None
    details = audit_row[0]
    expected_sha256 = hashlib.sha256(
        "\n".join(line["line_id"] for line in lines).encode("ascii")
    ).hexdigest()
    assert set(details) == {
        "order_id",
        "warehouse_id",
        "source_document_no",
        "status",
        "created_by",
        "line_count",
        "line_ids_sha256",
        "source",
        "import_id",
    }
    assert "lines" not in details
    assert details["line_count"] == count
    assert details["line_ids_sha256"] == expected_sha256
    assert details["order_id"] == order["order_id"]
    assert details["import_id"] == uploaded["import_id"]
    assert details["source_document_no"] == "OUT-MID-174"
    assert details["created_by"] == "admin"
    assert details["status"] == "PENDING"
    assert details["source"] == "outbound_import"

    before_replay = (
        _import_counts(),
        _outbound_counts(),
        _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_ORDER_CREATED"),
        _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_IMPORT_CONFIRMED"),
    )
    replay = _confirm_ok(
        client, auth_headers, uploaded["import_id"], expected_status=200
    )
    assert replay == result
    assert (
        _import_counts(),
        _outbound_counts(),
        _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_ORDER_CREATED"),
        _audit_count("SHIPYARD_PREWAREHOUSE_OUTBOUND_IMPORT_CONFIRMED"),
    ) == before_replay


def test_permissions_roles_page_warehouse_and_unknown_import_semantics(
    client, auth_headers, app
):
    original_content = _xlsx(
        [_row(工程号="H-ACL-ORIGINAL")],
        source_document_no="OUT-ACL-1",
    )
    original = _upload_ok(
        client,
        auth_headers,
        original_content,
    )
    import_id = original["import_id"]
    outbound = drawing._create_role_user(
        client,
        auth_headers,
        role="OUTBOUND",
        page_keys=["shipyard-outbound"],
        warehouse_ids=[1],
    )
    manager = drawing._create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["shipyard-outbound"],
        warehouse_ids=[1],
    )
    viewer = drawing._create_role_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=["shipyard-outbound"],
        warehouse_ids=[1],
    )
    receiver = drawing._create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=["shipyard-outbound"],
        warehouse_ids=[1],
    )
    no_page = drawing._create_role_user(
        client,
        auth_headers,
        role="OUTBOUND",
        page_keys=[],
        warehouse_ids=[1],
    )
    wrong_page = drawing._create_role_user(
        client,
        auth_headers,
        role="OUTBOUND",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    scoped_other = drawing._create_role_user(
        client,
        auth_headers,
        role="OUTBOUND",
        page_keys=["shipyard-outbound"],
        warehouse_ids=[2],
    )

    for reader in (outbound, manager, viewer, receiver):
        listed = client.get(
            IMPORTS_URL,
            query_string={"warehouse_id": 1},
            headers=reader,
        )
        assert listed.status_code == 200, listed.get_json()
        assert _detail(client, reader, import_id).status_code == 200
        downloaded = _download(client, reader, import_id)
        assert downloaded.status_code == 200
        assert downloaded.data == original_content

    for denied_writer in (viewer, receiver):
        denied_upload = _upload(
            client,
            denied_writer,
            _xlsx([_row(工程号="H-ACL-DENIED")]),
        )
        assert denied_upload.status_code == 403
        assert denied_upload.get_json()["error"] == "role_forbidden"
        denied_confirm = _confirm(client, denied_writer, import_id)
        assert denied_confirm.status_code == 403
        assert denied_confirm.get_json()["error"] == "role_forbidden"

    outbound_upload = _upload_ok(
        client,
        outbound,
        _xlsx([_row(工程号="H-ACL-OUTBOUND")]),
        name="outbound-role.xlsx",
    )
    assert outbound_upload["uploaded_by"] != "admin"
    confirmed = _confirm_ok(client, manager, outbound_upload["import_id"])
    assert confirmed["import"]["confirmed_by"] != "admin"
    assert confirmed["order"]["created_by"] == confirmed["import"]["confirmed_by"]

    for blocked in (no_page, wrong_page):
        blocked_responses = (
            client.get(
                IMPORTS_URL,
                query_string={"warehouse_id": 1},
                headers=blocked,
            ),
            _detail(client, blocked, import_id),
            _download(client, blocked, import_id),
            _upload(client, blocked, _xlsx([_row(工程号="H-ACL-PAGE")])),
            _confirm(client, blocked, import_id),
        )
        for response in blocked_responses:
            assert response.status_code == 403, response.get_json()
            assert response.get_json() == {
                "error": "Permission denied",
                "page_key": "shipyard-outbound",
            }

    denied_body = {"error": "Access denied for this warehouse"}
    for response in (
        client.get(
            IMPORTS_URL,
            query_string={"warehouse_id": 1},
            headers=scoped_other,
        ),
        _detail(client, scoped_other, import_id),
        _detail(client, scoped_other, str(uuid.uuid4())),
        _download(client, scoped_other, import_id),
        _upload(
            client,
            scoped_other,
            _xlsx([_row(工程号="H-ACL-SCOPED")]),
            warehouse_id=1,
        ),
        _confirm(client, scoped_other, import_id),
    ):
        assert response.status_code == 403, response.get_json()
        assert response.get_json() == denied_body
    other_list = client.get(
        IMPORTS_URL, query_string={"warehouse_id": 2}, headers=scoped_other
    )
    assert other_list.status_code == 200
    assert other_list.get_json()["total"] == 0

    missing = str(uuid.uuid4())
    for response in (
        _detail(client, auth_headers, missing),
        _download(client, auth_headers, missing),
        _confirm(client, auth_headers, missing),
    ):
        assert response.status_code == 404
        assert response.get_json()["error"] == "prewarehouse_outbound_import_not_found"

    for query in (
        {},
        {"warehouse_id": "abc"},
        {"warehouse_id": 0},
        {"warehouse_id": 1, "limit": 0},
        {"warehouse_id": 1, "limit": 201},
        {"warehouse_id": 1, "limit": "abc"},
        {"warehouse_id": 1, "offset": -1},
        {"warehouse_id": 1, "offset": "abc"},
        {"warehouse_id": 1, "status": "DRAFT"},
    ):
        response = client.get(
            IMPORTS_URL, query_string=query, headers=auth_headers
        )
        assert response.status_code == 400, (query, response.get_json())
        assert response.get_json()["error"] == "prewarehouse_outbound_request_invalid"

    anonymous = app.test_client()
    assert anonymous.get(
        IMPORTS_URL, query_string={"warehouse_id": 1}
    ).status_code == 401
    assert anonymous.get(f"{IMPORTS_URL}/{import_id}").status_code == 401
    assert anonymous.get(f"{IMPORTS_URL}/{import_id}/file").status_code == 401
    assert anonymous.post(f"{IMPORTS_URL}/{import_id}/confirm").status_code == 401
    assert anonymous.post(IMPORTS_URL, json={"warehouse_id": 1}).status_code == 401


def test_list_status_filter_and_pagination_are_warehouse_scoped(
    client, auth_headers
):
    first = _upload_ok(
        client, auth_headers, _xlsx([_row(工程号="H-PAGE-1")])
    )
    second = _upload_ok(
        client, auth_headers, _xlsx([_row(工程号="H-PAGE-2")])
    )
    third = _upload_ok(
        client, auth_headers, _xlsx([_row(工程号="H-PAGE-3")])
    )
    _confirm_ok(client, auth_headers, second["import_id"])
    parsed_page = client.get(
        IMPORTS_URL,
        query_string={"warehouse_id": 1, "status": "PARSED", "limit": 1, "offset": 1},
        headers=auth_headers,
    )
    assert parsed_page.status_code == 200, parsed_page.get_json()
    parsed_body = parsed_page.get_json()
    assert parsed_body["total"] == 2
    assert parsed_body["limit"] == 1 and parsed_body["offset"] == 1
    assert len(parsed_body["imports"]) == 1
    assert parsed_body["imports"][0]["import_id"] in {
        first["import_id"],
        third["import_id"],
    }
    assert parsed_body["imports"][0]["status"] == "PARSED"
    assert "rows" not in parsed_body["imports"][0]
    confirmed_page = client.get(
        IMPORTS_URL,
        query_string={"warehouse_id": 1, "status": "CONFIRMED"},
        headers=auth_headers,
    ).get_json()
    assert confirmed_page["total"] == 1
    assert [item["import_id"] for item in confirmed_page["imports"]] == [
        second["import_id"]
    ]
    assert confirmed_page["imports"][0]["created_order_id"] is not None
    assert confirmed_page["imports"][0]["can_confirm"] is False
    all_three = client.get(
        IMPORTS_URL,
        query_string={"warehouse_id": 1},
        headers=auth_headers,
    ).get_json()
    assert all_three["total"] == 3
    assert {item["import_id"] for item in all_three["imports"]} == {
        first["import_id"],
        second["import_id"],
        third["import_id"],
    }


def test_concurrent_confirmation_returns_one_order_and_one_created_winner():
    token = uuid.uuid4().hex
    content = _xlsx(
        [_row(工程号=f"H-CONCURRENT-{token}"), _row(工程号=f"H-CONCURRENT-B-{token}", 数量="3")],
        source_document_no=f"OUT-CONCURRENT-{token}",
    )
    writer = sessionmaker(bind=database.engine, expire_on_commit=False)()
    import_id = None
    order_id = None
    try:
        created, was_created = create_prewarehouse_outbound_import(
            writer,
            warehouse_id=1,
            file_name="B173-concurrent.xlsx",
            content=content,
            uploaded_by="B173-concurrent-setup",
        )
        writer.close()
        assert was_created is True
        import_id = created["import_id"]
        barrier = threading.Barrier(2)
        results = []
        errors = []
        lock = threading.Lock()

        def worker(index):
            session = sessionmaker(
                bind=database.engine, expire_on_commit=False
            )()
            try:
                barrier.wait(timeout=10)
                payload, made_order = confirm_prewarehouse_outbound_import(
                    session,
                    import_id=import_id,
                    confirmed_by=f"B173-concurrent-{token}-{index}",
                )
                with lock:
                    results.append((payload, made_order))
            except Exception as exc:  # pragma: no cover - asserted below
                with lock:
                    errors.append(exc)
            finally:
                session.close()

        threads = [
            threading.Thread(target=worker, args=(index,))
            for index in range(2)
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=25)
        assert all(not thread.is_alive() for thread in threads)
        assert errors == []
        assert len(results) == 2
        order_id = results[0][0]["order"]["order_id"]
        assert sorted(made for _payload, made in results) == [False, True]
        assert results[0][0] == results[1][0]
        assert results[0][0]["import"]["status"] == "CONFIRMED"
        assert results[0][0]["import"]["created_order_id"] == order_id
        assert _count(
            "shipyard_prewarehouse_outbound_imports",
            f"WHERE import_id = '{import_id}'",
        ) == 1
        assert _count(
            "shipyard_prewarehouse_outbound_import_rows",
            f"WHERE import_id = '{import_id}'",
        ) == 2
        assert _count(
            "shipyard_prewarehouse_outbound_orders",
            f"WHERE order_id = '{order_id}'",
        ) == 1
        assert _count(
            "shipyard_prewarehouse_outbound_order_lines",
            f"WHERE order_id = '{order_id}'",
        ) == 2
    finally:
        if writer is not None:
            try:
                writer.close()
            except Exception:
                pass
        cleanup = psycopg2.connect(os.environ["DATABASE_URL"])
        cleanup.autocommit = True
        try:
            with cleanup.cursor() as cursor:
                if import_id is not None:
                    cursor.execute(
                        "DELETE FROM shipyard_prewarehouse_outbound_imports "
                        "WHERE import_id = %s",
                        (import_id,),
                    )
                if order_id is not None:
                    cursor.execute(
                        "DELETE FROM shipyard_prewarehouse_outbound_order_lines "
                        "WHERE order_id = %s",
                        (order_id,),
                    )
                    cursor.execute(
                        "DELETE FROM shipyard_prewarehouse_outbound_orders "
                        "WHERE order_id = %s",
                        (order_id,),
                    )
        finally:
            cleanup.close()

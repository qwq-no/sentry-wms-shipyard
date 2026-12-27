"""B177: paper outbound-dispatch OCR drafts, review and confirmed PENDING orders."""

from __future__ import annotations

import base64
import hashlib
import json
import os
import threading
import uuid
from io import BytesIO
from pathlib import Path

import psycopg2
import pytest
import requests
from PIL import Image
from sqlalchemy.orm import sessionmaker

from models import database
from services.shipyard import prewarehouse_outbound_ocr_service as outbound_ocr_service
from services.shipyard import prewarehouse_outbound_ocr_table as table_ocr
from services.shipyard.errors import (
    OcrProviderError,
    OcrUnavailableError,
    PreWarehouseOutboundOcrDraftConflictError,
)
from services.shipyard.prewarehouse_outbound_ocr_parser import (
    InvalidTableOcrResultError,
    normalize_table_ocr_result,
)
from services.shipyard.prewarehouse_outbound_ocr_service import (
    confirm_prewarehouse_outbound_ocr_draft,
    create_prewarehouse_outbound_ocr_draft,
    recognize_prewarehouse_outbound_ocr_draft,
    update_prewarehouse_outbound_ocr_draft,
)
from tests.shipyard import test_prewarehouse_drawing_counting as drawing
from tests.shipyard.helpers import BROKEN_PNG_BYTES, PNG_BYTES


ROOT = Path(__file__).resolve().parents[3]
MIGRATION_126 = (
    ROOT
    / "db"
    / "migrations"
    / "126_shipyard_prewarehouse_outbound_ocr_drafts.sql"
)
DRAFTS_URL = "/api/shipyard/prewarehouse/outbound-ocr-drafts"
IN_STOCK_URL = "/api/shipyard/prewarehouse/in-stock-objects"
ORDER_AUDIT = "SHIPYARD_PREWAREHOUSE_OUTBOUND_ORDER_CREATED"
DRAFT_CREATED_AUDIT = "SHIPYARD_PREWAREHOUSE_OUTBOUND_OCR_DRAFT_CREATED"
DRAFT_UPDATED_AUDIT = "SHIPYARD_PREWAREHOUSE_OUTBOUND_OCR_DRAFT_UPDATED"
RECOGNIZED_AUDIT = "SHIPYARD_PREWAREHOUSE_OUTBOUND_OCR_RECOGNIZED"
DRAFT_CONFIRMED_AUDIT = "SHIPYARD_PREWAREHOUSE_OUTBOUND_OCR_DRAFT_CONFIRMED"

OUTBOUND_TABLES = (
    "shipyard_prewarehouse_outbound_orders",
    "shipyard_prewarehouse_outbound_order_lines",
    "shipyard_prewarehouse_outbound_confirmations",
    "shipyard_prewarehouse_outbound_allocations",
    "shipyard_prewarehouse_outbound_label_photos",
)
LEGACY_TABLES = (
    "shipyard_outbound_orders",
    "shipyard_outbound_order_lines",
    "shipyard_outbound_confirmations",
    "shipyard_inbound_lines",
    "shipyard_receipts",
    "shipyard_stock_ledger",
    "shipyard_prewarehouse_drawing_count_sessions",
    "shipyard_prewarehouse_drawing_count_receipts",
)


def _ensure_ocr_schema():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    try:
        cursor = connection.cursor()
        cursor.execute(MIGRATION_126.read_text(encoding="utf-8"))
        cursor.close()
    finally:
        connection.close()


_ensure_ocr_schema()


def _png(color=(200, 30, 30)):
    stream = BytesIO()
    Image.new("RGB", (4, 4), color).save(stream, format="PNG")
    return stream.getvalue()


ORIGINAL_PNG = _png((220, 40, 40))
OCR_PNG = _png((30, 150, 220))


def _count(table, where=""):
    return drawing._sql_one(f"SELECT COUNT(*) FROM {table} {where}")[0]


def _table_counts(tables):
    return {table: _count(table) for table in tables}


def _outbound_counts():
    return _table_counts(OUTBOUND_TABLES)


def _legacy_counts():
    return _table_counts(LEGACY_TABLES)


def _audit_count(action_type):
    return _count("audit_log", f"WHERE action_type = '{action_type}'")


def _upload(
    client,
    headers,
    *,
    original=ORIGINAL_PNG,
    ocr=OCR_PNG,
    warehouse_id=1,
    original_name="B177-original.png",
    ocr_name="B177-masked.png",
    original_field="original_file",
    ocr_field="ocr_file",
):
    data = {"warehouse_id": str(warehouse_id)}
    if original is not None:
        data[original_field] = (BytesIO(original), original_name)
    if ocr is not None:
        data[ocr_field] = (BytesIO(ocr), ocr_name)
    return client.post(
        DRAFTS_URL,
        data=data,
        headers=headers,
        content_type="multipart/form-data",
    )


def _upload_ok(client, headers, **kwargs):
    response = _upload(client, headers, **kwargs)
    assert response.status_code == 201, response.get_json()
    return response.get_json()


def _detail(client, headers, draft_id, **query):
    return client.get(
        f"{DRAFTS_URL}/{draft_id}", query_string=query, headers=headers
    )


def _detail_ok(client, headers, draft_id, **query):
    response = _detail(client, headers, draft_id, **query)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _put(client, headers, draft_id, payload):
    return client.put(
        f"{DRAFTS_URL}/{draft_id}", json=payload, headers=headers
    )


def _put_ok(client, headers, draft_id, payload):
    response = _put(client, headers, draft_id, payload)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _recognize(client, headers, draft_id, **kwargs):
    return client.post(
        f"{DRAFTS_URL}/{draft_id}/recognize", headers=headers, **kwargs
    )


def _recognize_ok(client, headers, draft_id):
    response = _recognize(client, headers, draft_id)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _confirm(client, headers, draft_id):
    return client.post(
        f"{DRAFTS_URL}/{draft_id}/confirm", headers=headers
    )


def _confirm_ok(client, headers, draft_id, *, expected_status=201):
    response = _confirm(client, headers, draft_id)
    assert response.status_code == expected_status, response.get_json()
    return response.get_json()


def _file(client, headers, draft_id, kind):
    return client.get(f"{DRAFTS_URL}/{draft_id}/{kind}", headers=headers)


def _row(**overrides):
    row = {
        "ship_no": "H-177",
        "pallet_no": "P-177",
        "material_spec": "规格甲",
        "requested_quantity": "2",
        "unit": "件",
        "remark": "人工校对备注",
    }
    row.update(overrides)
    return row


def _valid_update(rows=None, **overrides):
    payload = {
        "source_document_no": "B177-DOC-001",
        "source_date_raw": "2026-12-27",
        "rows": [_row()] if rows is None else rows,
    }
    payload.update(overrides)
    return payload


def _cell(row, col, text, *, row_end=None, col_end=None):
    return {
        "row_start": row,
        "row_end": row + 1 if row_end is None else row_end,
        "col_start": col,
        "col_end": col + 1 if col_end is None else col_end,
        "words": text,
    }


def _table(rows, *, extra_cells=()):
    cells = list(extra_cells)
    for row_index, row in enumerate(rows):
        for col_index, value in enumerate(row):
            if value is not None:
                cells.append(_cell(row_index, col_index, value))
    return {"body": cells, "header": [], "footer": []}


def _result(*tables):
    return {
        "log_id": "synthetic-177-no-network",
        "table_num": len(tables),
        "tables_result": list(tables),
    }


def _simple_result(
    headers=("工程号", "托盘号", "物资规格", "数量", "单位", "备注"),
    data_rows=(
        ("H-177", "P-177", "规格甲", "2", "件", "第一行"),
        ("H-177", None, "规格乙", "3.5", "件", None),
    ),
):
    return _result(_table([list(headers), *[list(row) for row in data_rows]]))


def _fake_ocr(monkeypatch, handler):
    calls = []

    def fake(content):
        calls.append(bytes(content))
        if callable(handler):
            return handler(content)
        return handler

    monkeypatch.setattr(table_ocr, "recognize_table_image", fake)
    return calls


def _ready_draft(client, headers, monkeypatch, *, raw_result=None):
    draft = _upload_ok(client, headers)
    calls = _fake_ocr(
        monkeypatch,
        _simple_result() if raw_result is None else raw_result,
    )
    recognized = _recognize_ok(client, headers, draft["draft_id"])
    return recognized, calls


def _confirmed_draft(client, headers, monkeypatch, *, rows=None):
    draft, _calls = _ready_draft(client, headers, monkeypatch)
    saved = _put_ok(
        client,
        headers,
        draft["draft_id"],
        _valid_update(rows=rows),
    )
    return _confirm_ok(client, headers, draft["draft_id"]), saved


def test_upload_keeps_both_images_separate_without_creating_an_order(
    client, auth_headers
):
    before_outbound = _outbound_counts()
    before_legacy = _legacy_counts()
    before_recognition = _audit_count(RECOGNIZED_AUDIT)

    created = _upload_ok(
        client,
        auth_headers,
        original_name="  纸质-原件.png ",
        ocr_name="  脱敏副本.png ",
    )
    draft_id = created["draft_id"]
    assert created["status"] == "DRAFT"
    assert created["ocr_status"] == "NOT_RUN"
    assert created["row_count"] == 0
    assert created["error_count"] == 0
    assert created["can_confirm"] is False
    assert created["has_ocr_file"] is True
    assert created["original_file"]["file_name"] == "纸质-原件.png"
    assert created["ocr_file"]["file_name"] == "脱敏副本.png"
    assert created["original_file"]["size"] == len(ORIGINAL_PNG)
    assert created["ocr_file"]["size"] == len(OCR_PNG)
    assert created["original_file"]["sha256"] == hashlib.sha256(
        ORIGINAL_PNG
    ).hexdigest()
    assert created["ocr_file"]["sha256"] == hashlib.sha256(OCR_PNG).hexdigest()
    assert created["original_file"]["content_type"] == "image/png"
    assert created["ocr_file"]["content_type"] == "image/png"
    assert created["original_file"]["uploaded_by"] == "admin"
    assert created["ocr_file"]["uploaded_by"] == "admin"
    assert created["reviewed_by"] is None and created["reviewed_at"] is None
    assert created["rows"] == []
    assert created["recognition_attempts"] == []

    detail_text = json.dumps(created, ensure_ascii=False)
    assert "file_bytes" not in detail_text
    assert base64.b64encode(ORIGINAL_PNG).decode("ascii") not in detail_text
    assert base64.b64encode(OCR_PNG).decode("ascii") not in detail_text

    original = _file(client, auth_headers, draft_id, "original")
    ocr_copy = _file(client, auth_headers, draft_id, "ocr-file")
    assert original.status_code == 200 and ocr_copy.status_code == 200
    assert original.data == ORIGINAL_PNG
    assert ocr_copy.data == OCR_PNG
    assert original.data != ocr_copy.data
    assert original.mimetype == "image/png"
    assert ocr_copy.mimetype == "image/png"
    assert original.headers["Cache-Control"].startswith("no-cache")

    row = drawing._sql_one(
        "SELECT original_file_bytes, ocr_file_bytes, original_file_size, "
        "ocr_file_size, original_file_sha256, ocr_file_sha256 "
        "FROM shipyard_prewarehouse_outbound_ocr_drafts "
        "WHERE draft_id = %s",
        (draft_id,),
    )
    assert bytes(row[0]) == ORIGINAL_PNG
    assert bytes(row[1]) == OCR_PNG
    assert row[2] == len(ORIGINAL_PNG) and row[3] == len(OCR_PNG)
    assert row[4] == created["original_file"]["sha256"]
    assert row[5] == created["ocr_file"]["sha256"]

    listed = client.get(
        DRAFTS_URL,
        query_string={"warehouse_id": 1},
        headers=auth_headers,
    )
    assert listed.status_code == 200, listed.get_json()
    assert listed.get_json()["total"] == 1
    assert listed.get_json()["drafts"][0]["draft_id"] == draft_id
    assert _outbound_counts() == before_outbound
    assert _legacy_counts() == before_legacy
    assert _audit_count(RECOGNIZED_AUDIT) == before_recognition
    assert _audit_count(DRAFT_CREATED_AUDIT) == 1
    audit_detail = drawing._sql_one(
        "SELECT details::text FROM audit_log "
        "WHERE action_type = %s ORDER BY log_id DESC LIMIT 1",
        (DRAFT_CREATED_AUDIT,),
    )[0]
    assert "file_bytes" not in audit_detail
    assert base64.b64encode(ORIGINAL_PNG).decode("ascii") not in audit_detail


def test_upload_without_ocr_copy_is_manual_only_and_request_errors_do_not_store(
    client, auth_headers
):
    before = _count("shipyard_prewarehouse_outbound_ocr_drafts")
    no_original = _upload(client, auth_headers, original=None)
    assert no_original.status_code == 400
    assert no_original.get_json() == {
        "error": "file_required",
        "field": "original_file",
    }
    wrong_field = _upload(
        client,
        auth_headers,
        original=None,
        ocr=None,
        original_field="original",
    )
    assert wrong_field.status_code == 400

    for original, ocr in (
        (BROKEN_PNG_BYTES, None),
        (b"not an image", None),
        (ORIGINAL_PNG, BROKEN_PNG_BYTES),
        (ORIGINAL_PNG, b"not an image"),
    ):
        response = _upload(client, auth_headers, original=original, ocr=ocr)
        assert response.status_code == 415, response.get_json()
        assert response.get_json()["error"] == "unsupported_file_type"

    too_large = _upload(
        client,
        auth_headers,
        original=b"x" * (10 * 1024 * 1024 + 1),
        ocr=None,
    )
    assert too_large.status_code == 413
    assert too_large.get_json()["field"] == "original_file"
    too_large_ocr = _upload(
        client,
        auth_headers,
        original=ORIGINAL_PNG,
        ocr=b"x" * (10 * 1024 * 1024 + 1),
    )
    assert too_large_ocr.status_code == 413
    assert too_large_ocr.get_json()["field"] == "ocr_file"

    not_multipart = client.post(
        DRAFTS_URL, json={"warehouse_id": 1}, headers=auth_headers
    )
    assert not_multipart.status_code == 415
    assert not_multipart.get_json()["error"] == "unsupported_media_type"
    bad_warehouse = client.post(
        DRAFTS_URL,
        data={"warehouse_id": "abc", "original_file": (BytesIO(ORIGINAL_PNG), "a.png")},
        headers=auth_headers,
        content_type="multipart/form-data",
    )
    assert bad_warehouse.status_code == 400
    assert _count("shipyard_prewarehouse_outbound_ocr_drafts") == before

    manual = _upload_ok(client, auth_headers, ocr=None)
    assert manual["has_ocr_file"] is False
    assert manual["ocr_file"] is None
    missing_copy = _file(client, auth_headers, manual["draft_id"], "ocr-file")
    assert missing_copy.status_code == 404
    assert (
        missing_copy.get_json()["error"]
        == "prewarehouse_outbound_ocr_draft_not_found"
    )
    assert _file(client, auth_headers, manual["draft_id"], "original").data == ORIGINAL_PNG


def test_no_ocr_copy_cannot_recognize_but_manual_save_can_create_pending_order(
    client, auth_headers, monkeypatch
):
    calls = _fake_ocr(monkeypatch, _simple_result())
    before_outbound = _outbound_counts()
    before_legacy = _legacy_counts()
    before_stock = client.get(
        IN_STOCK_URL,
        query_string={"warehouse_id": 1, "limit": 200},
        headers=auth_headers,
    ).get_json()
    draft = _upload_ok(client, auth_headers, ocr=None)
    draft_id = draft["draft_id"]

    rejected = _recognize(client, auth_headers, draft_id)
    assert rejected.status_code == 409, rejected.get_json()
    assert rejected.get_json()["reason"] == "OCR_FILE_REQUIRED"
    assert calls == []
    detail = _detail_ok(client, auth_headers, draft_id)
    assert detail["ocr_status"] == "NOT_RUN"
    assert detail["recognition_attempts"] == []
    assert _count("shipyard_prewarehouse_outbound_ocr_attempts") == 0

    confirmed_too_early = _confirm(client, auth_headers, draft_id)
    assert confirmed_too_early.status_code == 409
    assert confirmed_too_early.get_json()["reason"] == "OCR_DRAFT_NOT_REVIEWED"

    saved = _put_ok(
        client,
        auth_headers,
        draft_id,
        _valid_update(
            rows=[
                _row(
                    ship_no="  H-MANUAL-1  ",
                    pallet_no="  P-M-1 ",
                    material_spec="  规格 二  ",
                    requested_quantity=" 2 ",
                    unit=" 件 ",
                    remark="  手工备注  ",
                ),
                _row(
                    ship_no="H-MANUAL-2",
                    pallet_no=None,
                    material_spec=None,
                    requested_quantity="3.5",
                    unit=None,
                    remark=None,
                ),
            ],
            source_document_no="  OCR-DOC-177  ",
            source_date_raw="  2026-12-27  ",
        ),
    )
    assert saved["status"] == "DRAFT"
    assert saved["ocr_status"] == "NOT_RUN"
    assert saved["error_count"] == 0 and saved["row_count"] == 2
    assert saved["can_confirm"] is True
    assert saved["source_document_no"] == "OCR-DOC-177"
    assert saved["source_date_raw"] == "2026-12-27"
    assert saved["reviewed_by"] == "admin" and saved["reviewed_at"]
    assert saved["rows"][0]["ship_no"] == "H-MANUAL-1"
    assert saved["rows"][0]["requested_quantity"] == "2.0000"
    assert saved["rows"][0]["ocr_suggestion"] is None
    assert saved["rows"][1]["pallet_no"] is None

    result = _confirm_ok(client, auth_headers, draft_id)
    assert set(result) == {"draft", "order"}
    assert result["draft"]["status"] == "CONFIRMED"
    assert result["draft"]["created_order_id"] == result["order"]["order_id"]
    assert result["draft"]["confirmed_by"] == "admin"
    assert result["draft"]["confirmed_at"]
    assert result["draft"]["can_confirm"] is False
    order = result["order"]
    assert order["warehouse_id"] == 1
    assert order["source_document_no"] == "OCR-DOC-177"
    assert order["status"] == "PENDING"
    assert order["created_by"] == "admin"
    assert order["requested_quantity_total"] == "5.5000"
    assert order["fulfilled_quantity_total"] == "0.0000"
    assert order["remaining_quantity_total"] == "5.5000"
    assert [line["line_no"] for line in order["lines"]] == [1, 2]
    assert [line["ship_no"] for line in order["lines"]] == [
        "H-MANUAL-1",
        "H-MANUAL-2",
    ]
    assert order["lines"][0]["requested_quantity"] == "2.0000"
    assert order["lines"][0]["status"] == "PENDING"
    assert order["lines"][0]["fulfilled_quantity"] == "0.0000"
    assert order["lines"][1]["pallet_no"] is None
    assert order["lines"][1]["material_spec"] is None
    assert order["confirmations"] == []
    assert order["allocations"] == []
    assert order["photos"] == []
    assert [
        row["created_order_line_id"] for row in result["draft"]["rows"]
    ] == [line["line_id"] for line in order["lines"]]
    after_outbound = _outbound_counts()
    assert after_outbound["shipyard_prewarehouse_outbound_orders"] == (
        before_outbound["shipyard_prewarehouse_outbound_orders"] + 1
    )
    assert after_outbound["shipyard_prewarehouse_outbound_order_lines"] == (
        before_outbound["shipyard_prewarehouse_outbound_order_lines"] + 2
    )
    for table in OUTBOUND_TABLES[2:]:
        assert after_outbound[table] == before_outbound[table]
    assert _legacy_counts() == before_legacy
    after_stock = client.get(
        IN_STOCK_URL,
        query_string={"warehouse_id": 1, "limit": 200},
        headers=auth_headers,
    ).get_json()
    assert after_stock == before_stock

    order_audits = drawing._sql_all(
        "SELECT details::text FROM audit_log WHERE action_type = %s "
        "AND details->>'order_id' = %s",
        (ORDER_AUDIT, order["order_id"]),
    )
    assert len(order_audits) == 1
    audit = json.loads(order_audits[0][0])
    assert audit["source"] == "outbound_ocr_draft"
    assert audit["ocr_draft_id"] == draft_id
    assert audit["line_count"] == 2
    assert len(audit["line_ids_sha256"]) == 64
    assert "lines" not in audit
    assert _audit_count(DRAFT_CONFIRMED_AUDIT) == 1
    assert _audit_count(DRAFT_UPDATED_AUDIT) == 1

    replay = _confirm_ok(client, auth_headers, draft_id, expected_status=200)
    assert replay == result
    assert _count(
        "shipyard_prewarehouse_outbound_orders",
        f"WHERE order_id = '{order['order_id']}'",
    ) == 1
    assert _audit_count(DRAFT_CONFIRMED_AUDIT) == 1

    assert _put(client, auth_headers, draft_id, _valid_update()).status_code == 409
    blocked_recognize = _recognize(client, auth_headers, draft_id)
    assert blocked_recognize.status_code == 409
    assert blocked_recognize.get_json()["reason"] == "OCR_DRAFT_CONFIRMED"
    assert calls == []


def test_unavailable_ocr_keeps_draft_files_and_manual_recovery_can_confirm(
    client, auth_headers, monkeypatch
):
    def unavailable(_content):
        raise OcrUnavailableError(
            "表格 OCR 未配置",
            {"reason": "OCR_PROVIDER_NOT_CONFIGURED"},
        )

    calls = _fake_ocr(monkeypatch, unavailable)
    draft = _upload_ok(client, auth_headers)
    draft_id = draft["draft_id"]
    before_orders = _count("shipyard_prewarehouse_outbound_orders")

    response = _recognize(client, auth_headers, draft_id)
    assert response.status_code == 503, response.get_json()
    error = response.get_json()
    assert error["error"] == "prewarehouse_outbound_ocr_unavailable"
    assert error["reason"] == "OCR_PROVIDER_NOT_CONFIGURED"
    assert error["ocr_status"] == "UNAVAILABLE"
    assert error["draft_id"] == draft_id
    assert error["attempt_id"]
    assert calls == [OCR_PNG]

    detail = _detail_ok(client, auth_headers, draft_id, include_raw="true")
    assert detail["status"] == "DRAFT"
    assert detail["ocr_status"] == "UNAVAILABLE"
    assert detail["ocr_error"]["code"] == "OCR_PROVIDER_NOT_CONFIGURED"
    assert detail["ocr_error"]["status"] == "UNAVAILABLE"
    assert detail["row_count"] == 0 and detail["error_count"] == 0
    assert detail["rows"] == [] and detail["errors"] == []
    assert detail["ocr_tables"] == [] and detail["ocr_cells"] == []
    assert detail["ocr_raw_result"] is None
    assert detail["latest_attempt"]["status"] == "UNAVAILABLE"
    assert detail["latest_attempt"]["raw_result"] is None
    assert detail["latest_attempt"]["tables"] is None
    assert detail["latest_attempt"]["cells"] is None
    assert len(detail["recognition_attempts"]) == 1
    assert detail["ocr_file"]["sha256"] == hashlib.sha256(OCR_PNG).hexdigest()
    assert detail["original_file"]["sha256"] == hashlib.sha256(ORIGINAL_PNG).hexdigest()
    assert _file(client, auth_headers, draft_id, "original").data == ORIGINAL_PNG
    assert _file(client, auth_headers, draft_id, "ocr-file").data == OCR_PNG
    assert _count("shipyard_prewarehouse_outbound_orders") == before_orders
    assert _audit_count(RECOGNIZED_AUDIT) == 0

    saved = _put_ok(client, auth_headers, draft_id, _valid_update())
    assert saved["ocr_status"] == "UNAVAILABLE"
    assert saved["error_count"] == 0 and saved["can_confirm"] is True
    assert saved["rows"][0]["ocr_suggestion"] is None
    confirmed = _confirm_ok(client, auth_headers, draft_id)
    assert confirmed["order"]["status"] == "PENDING"
    assert confirmed["draft"]["status"] == "CONFIRMED"
    assert len(_detail_ok(client, auth_headers, draft_id)["recognition_attempts"]) == 1
    assert calls == [OCR_PNG]


def test_failed_ocr_records_attempts_sanitizes_error_and_explicit_retry_succeeds_once(
    client, auth_headers, monkeypatch
):
    secret_text = "Bearer MUST_NOT_LEAK_OR_STORE"
    success_raw = _simple_result()
    outcomes = [
        RuntimeError(secret_text),
        {"tables_result": "not-a-table-array"},
        success_raw,
    ]
    calls = []

    def handler(_content):
        outcome = outcomes[len(calls) - 1]
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    def fake(content):
        calls.append(bytes(content))
        return handler(content)

    monkeypatch.setattr(table_ocr, "recognize_table_image", fake)
    draft = _upload_ok(client, auth_headers)
    draft_id = draft["draft_id"]

    first = _recognize(client, auth_headers, draft_id)
    assert first.status_code == 422, first.get_json()
    body = first.get_json()
    assert body["error"] == "prewarehouse_outbound_ocr_failed"
    assert body["reason"] == "OCR_PROVIDER_FAILED"
    assert body["ocr_status"] == "FAILED"
    assert secret_text not in first.get_data(as_text=True)
    first_detail = _detail_ok(client, auth_headers, draft_id, include_raw="true")
    assert first_detail["ocr_status"] == "FAILED"
    assert first_detail["ocr_error"]["code"] == "OCR_PROVIDER_FAILED"
    assert secret_text not in json.dumps(first_detail, ensure_ascii=False)
    assert first_detail["recognition_attempts"][0]["error_message"] == (
        "表格识别失败，请稍后再次点击识别"
    )
    assert first_detail["recognition_attempts"][0]["raw_result"] is None
    assert first_detail["rows"] == [] and first_detail["ocr_tables"] == []
    assert _file(client, auth_headers, draft_id, "original").data == ORIGINAL_PNG
    assert _file(client, auth_headers, draft_id, "ocr-file").data == OCR_PNG
    assert _count("shipyard_prewarehouse_outbound_ocr_attempts") == 1

    second = _recognize(client, auth_headers, draft_id)
    assert second.status_code == 422, second.get_json()
    assert second.get_json()["reason"] == "INVALID_OCR_RESULT"
    second_detail = _detail_ok(client, auth_headers, draft_id)
    assert [item["status"] for item in second_detail["recognition_attempts"]] == [
        "FAILED",
        "FAILED",
    ]
    assert [item["attempt_no"] for item in second_detail["recognition_attempts"]] == [1, 2]
    assert second_detail["recognition_attempts"][1]["error_code"] == "INVALID_OCR_RESULT"
    assert len(calls) == 2
    assert _count("shipyard_prewarehouse_outbound_orders") == 0

    third = _recognize_ok(client, auth_headers, draft_id)
    assert third["ocr_status"] == "OCR_DONE"
    assert third["error_count"] == 0 and third["row_count"] == 2
    assert third["can_confirm"] is False
    assert third["ocr_error"] is None
    assert [item["status"] for item in third["recognition_attempts"]] == [
        "FAILED",
        "FAILED",
        "OCR_DONE",
    ]
    assert [item["attempt_no"] for item in third["recognition_attempts"]] == [1, 2, 3]
    assert third["recognition_attempts"][2]["error_code"] is None
    assert len(calls) == 3
    assert _audit_count(RECOGNIZED_AUDIT) == 1
    assert _count("shipyard_prewarehouse_outbound_ocr_attempts") == 3

    fourth = _recognize(client, auth_headers, draft_id)
    assert fourth.status_code == 409
    assert fourth.get_json()["reason"] == "OCR_ALREADY_COMPLETED"
    assert len(calls) == 3
    assert len(_detail_ok(client, auth_headers, draft_id)["recognition_attempts"]) == 3
    assert _count("shipyard_prewarehouse_outbound_ocr_attempts") == 3
    assert _count("shipyard_prewarehouse_outbound_orders") == 0


def test_review_lock_after_unavailable_ocr_preserves_saved_manual_draft_and_confirmation(
    client, auth_headers, monkeypatch
):
    calls = []

    def fake(content):
        calls.append(bytes(content))
        if len(calls) == 1:
            raise OcrUnavailableError(
                "表格 OCR 未配置",
                {"reason": "OCR_PROVIDER_NOT_CONFIGURED"},
            )
        return _simple_result()

    monkeypatch.setattr(table_ocr, "recognize_table_image", fake)
    draft = _upload_ok(client, auth_headers)
    draft_id = draft["draft_id"]

    failed = _recognize(client, auth_headers, draft_id)
    assert failed.status_code == 503, failed.get_json()
    assert calls == [OCR_PNG]
    failed_detail = _detail_ok(client, auth_headers, draft_id, include_raw="true")
    assert failed_detail["ocr_status"] == "UNAVAILABLE"
    assert failed_detail["reviewed_at"] is None
    assert len(failed_detail["recognition_attempts"]) == 1

    manual_row = _row(
        ship_no="H-MANUAL-179",
        pallet_no=None,
        material_spec="人工规格179",
        requested_quantity="7.5",
        unit="套",
        remark="人工保存的校对",
    )
    saved = _put_ok(
        client,
        auth_headers,
        draft_id,
        _valid_update(rows=[manual_row], source_document_no="B179-MANUAL-DOC"),
    )
    assert saved["status"] == "DRAFT"
    assert saved["ocr_status"] == "UNAVAILABLE"
    assert saved["reviewed_by"] == "admin" and saved["reviewed_at"]
    assert saved["error_count"] == 0 and saved["can_confirm"] is True
    assert saved["row_count"] == 1
    assert saved["rows"][0]["ocr_suggestion"] is None

    before = _detail_ok(client, auth_headers, draft_id, include_raw="true")
    before_attempts = _count(
        "shipyard_prewarehouse_outbound_ocr_attempts",
        f"WHERE draft_id = '{draft_id}'",
    )
    before_orders = _count("shipyard_prewarehouse_outbound_orders")
    before_order_audits = _audit_count(ORDER_AUDIT)
    before_recognized_audits = _audit_count(RECOGNIZED_AUDIT)
    before_updated_audits = _audit_count(DRAFT_UPDATED_AUDIT)

    blocked = _recognize(client, auth_headers, draft_id)
    assert blocked.status_code == 409, blocked.get_json()
    body = blocked.get_json()
    assert body["reason"] == "OCR_REVIEW_LOCKED"
    assert body["draft_id"] == draft_id

    assert calls == [OCR_PNG]
    after = _detail_ok(client, auth_headers, draft_id, include_raw="true")
    assert after == before
    assert after["reviewed_at"] and after["reviewed_by"] == "admin"
    assert after["rows"][0]["ship_no"] == "H-MANUAL-179"
    assert after["rows"][0]["requested_quantity"] == "7.5000"
    assert after["rows"][0]["remark"] == "人工保存的校对"
    assert _file(client, auth_headers, draft_id, "original").data == ORIGINAL_PNG
    assert _file(client, auth_headers, draft_id, "ocr-file").data == OCR_PNG
    assert _count(
        "shipyard_prewarehouse_outbound_ocr_attempts",
        f"WHERE draft_id = '{draft_id}'",
    ) == before_attempts
    assert _count("shipyard_prewarehouse_outbound_orders") == before_orders
    assert _audit_count(ORDER_AUDIT) == before_order_audits
    assert _audit_count(RECOGNIZED_AUDIT) == before_recognized_audits
    assert _audit_count(DRAFT_UPDATED_AUDIT) == before_updated_audits

    confirmed = _confirm_ok(client, auth_headers, draft_id)
    assert confirmed["order"]["status"] == "PENDING"
    assert confirmed["order"]["source_document_no"] == "B179-MANUAL-DOC"
    assert confirmed["order"]["lines"][0]["ship_no"] == "H-MANUAL-179"
    assert confirmed["order"]["lines"][0]["material_spec"] == "人工规格179"
    assert confirmed["order"]["lines"][0]["requested_quantity"] == "7.5000"
    assert confirmed["draft"]["status"] == "CONFIRMED"
    assert calls == [OCR_PNG]
    assert _count(
        "shipyard_prewarehouse_outbound_ocr_attempts",
        f"WHERE draft_id = '{draft_id}'",
    ) == before_attempts
    assert _audit_count(RECOGNIZED_AUDIT) == before_recognized_audits


def test_review_lock_after_failed_ocr_preserves_invalid_manual_draft_and_allows_fix(
    client, auth_headers, monkeypatch
):
    calls = []

    def fake(content):
        calls.append(bytes(content))
        if len(calls) == 1:
            raise RuntimeError("provider unavailable for this attempt")
        return _simple_result()

    monkeypatch.setattr(table_ocr, "recognize_table_image", fake)
    draft = _upload_ok(client, auth_headers)
    draft_id = draft["draft_id"]

    failed = _recognize(client, auth_headers, draft_id)
    assert failed.status_code == 422, failed.get_json()
    assert failed.get_json()["reason"] == "OCR_PROVIDER_FAILED"
    assert calls == [OCR_PNG]

    saved = _put_ok(
        client,
        auth_headers,
        draft_id,
        _valid_update(rows=[_row(ship_no=None, requested_quantity="bad")]),
    )
    assert saved["status"] == "DRAFT"
    assert saved["ocr_status"] == "FAILED"
    assert saved["reviewed_at"] and saved["reviewed_by"] == "admin"
    assert saved["error_count"] > 0
    assert saved["can_confirm"] is False
    assert saved["rows"][0]["ship_no"] is None
    assert saved["rows"][0]["requested_quantity"] == "bad"

    before = _detail_ok(client, auth_headers, draft_id, include_raw="true")
    before_attempts = _count(
        "shipyard_prewarehouse_outbound_ocr_attempts",
        f"WHERE draft_id = '{draft_id}'",
    )
    before_recognized_audits = _audit_count(RECOGNIZED_AUDIT)
    before_orders = _count("shipyard_prewarehouse_outbound_orders")

    blocked = _recognize(client, auth_headers, draft_id)
    assert blocked.status_code == 409, blocked.get_json()
    assert blocked.get_json()["reason"] == "OCR_REVIEW_LOCKED"
    assert calls == [OCR_PNG]
    assert _detail_ok(client, auth_headers, draft_id, include_raw="true") == before
    assert _count(
        "shipyard_prewarehouse_outbound_ocr_attempts",
        f"WHERE draft_id = '{draft_id}'",
    ) == before_attempts
    assert _audit_count(RECOGNIZED_AUDIT) == before_recognized_audits
    assert _count("shipyard_prewarehouse_outbound_orders") == before_orders
    assert _confirm(client, auth_headers, draft_id).status_code == 409

    fixed = _put_ok(client, auth_headers, draft_id, _valid_update())
    assert fixed["error_count"] == 0 and fixed["can_confirm"] is True
    assert fixed["ocr_status"] == "FAILED"
    assert fixed["rows"][0]["ocr_suggestion"] is None
    confirmed = _confirm_ok(client, auth_headers, draft_id)
    assert confirmed["order"]["status"] == "PENDING"
    assert confirmed["draft"]["status"] == "CONFIRMED"
    assert calls == [OCR_PNG]
    assert _count(
        "shipyard_prewarehouse_outbound_ocr_attempts",
        f"WHERE draft_id = '{draft_id}'",
    ) == before_attempts
    assert _audit_count(RECOGNIZED_AUDIT) == before_recognized_audits


def test_rejected_put_without_saved_review_does_not_lock_retry(
    client, auth_headers, monkeypatch
):
    calls = []

    def fake(content):
        calls.append(bytes(content))
        if len(calls) == 1:
            raise OcrUnavailableError(
                "表格 OCR 未配置",
                {"reason": "OCR_PROVIDER_NOT_CONFIGURED"},
            )
        return _simple_result()

    monkeypatch.setattr(table_ocr, "recognize_table_image", fake)
    draft = _upload_ok(client, auth_headers)
    draft_id = draft["draft_id"]
    assert _recognize(client, auth_headers, draft_id).status_code == 503
    before = _detail_ok(client, auth_headers, draft_id, include_raw="true")
    assert before["reviewed_at"] is None

    rejected = _put(client, auth_headers, draft_id, {"rows": "not-an-array"})
    assert rejected.status_code == 422, rejected.get_json()
    assert _detail_ok(client, auth_headers, draft_id, include_raw="true") == before

    retried = _recognize_ok(client, auth_headers, draft_id)
    assert retried["ocr_status"] == "OCR_DONE"
    assert retried["reviewed_at"] is None
    assert retried["error_count"] == 0 and retried["row_count"] == 2
    assert calls == [OCR_PNG, OCR_PNG]
    assert [item["status"] for item in retried["recognition_attempts"]] == [
        "UNAVAILABLE",
        "OCR_DONE",
    ]
    assert _count(
        "shipyard_prewarehouse_outbound_ocr_attempts",
        f"WHERE draft_id = '{draft_id}'",
    ) == 2


def test_ocr_done_after_manual_review_keeps_existing_conflict_and_values(
    client, auth_headers, monkeypatch
):
    recognized, calls = _ready_draft(client, auth_headers, monkeypatch)
    draft_id = recognized["draft_id"]
    saved = _put_ok(
        client,
        auth_headers,
        draft_id,
        _valid_update(rows=[_row(ship_no="H-DONE-179", remark="已校对成功识别")]),
    )
    assert saved["ocr_status"] == "OCR_DONE"
    assert saved["reviewed_at"] and saved["can_confirm"] is True
    before = _detail_ok(client, auth_headers, draft_id, include_raw="true")

    blocked = _recognize(client, auth_headers, draft_id)
    assert blocked.status_code == 409, blocked.get_json()
    assert blocked.get_json()["reason"] == "OCR_ALREADY_COMPLETED"
    assert calls == [OCR_PNG]
    after = _detail_ok(client, auth_headers, draft_id, include_raw="true")
    assert after == before
    assert after["rows"][0]["ship_no"] == "H-DONE-179"
    assert after["rows"][0]["remark"] == "已校对成功识别"
    assert _count(
        "shipyard_prewarehouse_outbound_ocr_attempts",
        f"WHERE draft_id = '{draft_id}'",
    ) == 1
    confirmed = _confirm_ok(client, auth_headers, draft_id)
    assert confirmed["order"]["lines"][0]["ship_no"] == "H-DONE-179"
    assert calls == [OCR_PNG]


def test_saved_manual_only_review_is_locked_before_missing_file_conflict(
    client, auth_headers, monkeypatch
):
    calls = _fake_ocr(monkeypatch, _simple_result())
    draft = _upload_ok(client, auth_headers, ocr=None)
    draft_id = draft["draft_id"]
    assert _recognize(client, auth_headers, draft_id).get_json()["reason"] == (
        "OCR_FILE_REQUIRED"
    )
    saved = _put_ok(client, auth_headers, draft_id, _valid_update())
    assert saved["status"] == "DRAFT" and saved["ocr_status"] == "NOT_RUN"
    assert saved["reviewed_at"] and saved["can_confirm"] is True
    before = _detail_ok(client, auth_headers, draft_id)

    blocked = _recognize(client, auth_headers, draft_id)
    assert blocked.status_code == 409, blocked.get_json()
    assert blocked.get_json()["reason"] == "OCR_REVIEW_LOCKED"
    assert _detail_ok(client, auth_headers, draft_id) == before
    assert calls == []
    assert _count(
        "shipyard_prewarehouse_outbound_ocr_attempts",
        f"WHERE draft_id = '{draft_id}'",
    ) == 0


def test_inflight_ocr_keeps_row_lock_so_concurrent_put_runs_after_ocr_and_stays_manual(
    monkeypatch,
):
    token = uuid.uuid4().hex
    draft_id = None
    writer = sessionmaker(bind=database.engine, expire_on_commit=False)()
    entered = threading.Event()
    release = threading.Event()
    update_started = threading.Event()
    update_done = threading.Event()
    results = {}
    errors = []
    ocr_thread = None
    update_thread = None

    def blocking_ocr(_content):
        entered.set()
        assert release.wait(timeout=15)
        return _simple_result()

    monkeypatch.setattr(table_ocr, "recognize_table_image", blocking_ocr)
    try:
        created = create_prewarehouse_outbound_ocr_draft(
            writer,
            warehouse_id=1,
            original_file_name="B179-lock-original.png",
            original_content_type="image/png",
            original_content=ORIGINAL_PNG,
            uploaded_by=f"B179-lock-upload-{token}",
            ocr_file_name="B179-lock-masked.png",
            ocr_content_type="image/png",
            ocr_content=OCR_PNG,
        )
        draft_id = created["draft_id"]
        writer.close()
        writer = None

        def recognize_worker():
            session = sessionmaker(
                bind=database.engine, expire_on_commit=False
            )()
            try:
                results["recognized"] = (
                    recognize_prewarehouse_outbound_ocr_draft(
                        session,
                        draft_id=draft_id,
                        recognized_by=f"B179-lock-ocr-{token}",
                    )
                )
            except Exception as exc:  # pragma: no cover - asserted below
                errors.append(exc)
            finally:
                session.close()

        def update_worker():
            session = sessionmaker(
                bind=database.engine, expire_on_commit=False
            )()
            try:
                assert entered.wait(timeout=10)
                update_started.set()
                results["updated"] = update_prewarehouse_outbound_ocr_draft(
                    session,
                    draft_id=draft_id,
                    payload=_valid_update(
                        rows=[
                            _row(
                                ship_no=f"H-LOCK-{token}",
                                requested_quantity="7",
                                remark="已保存的人工值",
                            )
                        ]
                    ),
                    updated_by=f"B179-lock-review-{token}",
                )
            except Exception as exc:  # pragma: no cover - asserted below
                errors.append(exc)
            finally:
                update_done.set()
                session.close()

        ocr_thread = threading.Thread(target=recognize_worker)
        update_thread = threading.Thread(target=update_worker)
        ocr_thread.start()
        assert entered.wait(timeout=10)
        update_thread.start()
        assert update_started.wait(timeout=10)
        assert not update_done.wait(timeout=1.0)
        release.set()
        ocr_thread.join(timeout=25)
        update_thread.join(timeout=25)
        assert not ocr_thread.is_alive() and not update_thread.is_alive()
        assert errors == []
        assert results["recognized"]["ocr_status"] == "OCR_DONE"
        assert results["recognized"]["reviewed_at"] is None
        assert results["updated"]["ocr_status"] == "OCR_DONE"
        assert results["updated"]["reviewed_by"] == f"B179-lock-review-{token}"
        assert results["updated"]["reviewed_at"]
        assert results["updated"]["rows"][0]["ship_no"] == f"H-LOCK-{token}"
        assert results["updated"]["rows"][0]["remark"] == "已保存的人工值"
        assert results["updated"]["rows"][0]["requested_quantity"] == "7.0000"
        assert results["updated"]["rows"][0]["ocr_suggestion"] is not None
        final = drawing._sql_one(
            "SELECT ocr_status, reviewed_at IS NOT NULL, row_count, error_count "
            "FROM shipyard_prewarehouse_outbound_ocr_drafts WHERE draft_id = %s",
            (draft_id,),
        )
        assert final == ("OCR_DONE", True, 1, 0)
    finally:
        release.set()
        for thread in (ocr_thread, update_thread):
            if thread is not None:
                thread.join(timeout=25)
        if writer is not None:
            try:
                writer.close()
            except Exception:
                pass
        cleanup = psycopg2.connect(os.environ["DATABASE_URL"])
        cleanup.autocommit = True
        try:
            if draft_id is not None:
                with cleanup.cursor() as cursor:
                    cursor.execute(
                        "DELETE FROM shipyard_prewarehouse_outbound_ocr_drafts "
                        "WHERE draft_id = %s",
                        (draft_id,),
                    )
        finally:
            cleanup.close()


def test_recognize_waiting_on_inflight_manual_put_reads_committed_review_and_skips_provider(
    monkeypatch,
):
    token = uuid.uuid4().hex
    draft_id = None
    writer = sessionmaker(bind=database.engine, expire_on_commit=False)()
    audit_entered = threading.Event()
    release_update = threading.Event()
    recognize_started = threading.Event()
    recognize_done = threading.Event()
    results = {}
    errors = {}
    calls = []
    update_thread = None
    recognize_thread = None
    recognized_audits_before = _audit_count(RECOGNIZED_AUDIT)

    def fake_ocr(content):
        calls.append(bytes(content))
        return _simple_result()

    monkeypatch.setattr(table_ocr, "recognize_table_image", fake_ocr)
    real_write_audit_log = outbound_ocr_service.write_audit_log

    def gated_write_audit_log(db, **kwargs):
        if (
            kwargs.get("action_type") == DRAFT_UPDATED_AUDIT
            and not audit_entered.is_set()
        ):
            audit_entered.set()
            assert release_update.wait(timeout=15)
        return real_write_audit_log(db, **kwargs)

    try:
        created = create_prewarehouse_outbound_ocr_draft(
            writer,
            warehouse_id=1,
            original_file_name="B179-put-lock-original.png",
            original_content_type="image/png",
            original_content=ORIGINAL_PNG,
            uploaded_by=f"B179-put-lock-upload-{token}",
            ocr_file_name="B179-put-lock-masked.png",
            ocr_content_type="image/png",
            ocr_content=OCR_PNG,
        )
        draft_id = created["draft_id"]
        writer.close()
        writer = None
        monkeypatch.setattr(
            outbound_ocr_service, "write_audit_log", gated_write_audit_log
        )

        def update_worker():
            session = sessionmaker(
                bind=database.engine, expire_on_commit=False
            )()
            try:
                results["updated"] = update_prewarehouse_outbound_ocr_draft(
                    session,
                    draft_id=draft_id,
                    payload=_valid_update(
                        rows=[
                            _row(
                                ship_no=f"H-PUT-LOCK-{token}",
                                requested_quantity="8",
                                remark="PUT 持有行锁时已保存",
                            )
                        ]
                    ),
                    updated_by=f"B179-put-lock-review-{token}",
                )
            except Exception as exc:  # pragma: no cover - asserted below
                errors["update"] = exc
            finally:
                session.close()

        def recognize_worker():
            session = sessionmaker(
                bind=database.engine, expire_on_commit=False
            )()
            try:
                recognizer = f"B179-put-lock-ocr-{token}"
                recognize_started.set()
                results["recognized"] = (
                    recognize_prewarehouse_outbound_ocr_draft(
                        session,
                        draft_id=draft_id,
                        recognized_by=recognizer,
                    )
                )
            except PreWarehouseOutboundOcrDraftConflictError as exc:
                errors["recognized"] = exc
            except Exception as exc:  # pragma: no cover - asserted below
                errors["unexpected_recognized"] = exc
            finally:
                recognize_done.set()
                session.close()

        update_thread = threading.Thread(target=update_worker)
        recognize_thread = threading.Thread(target=recognize_worker)
        update_thread.start()
        assert audit_entered.wait(timeout=10)
        recognize_thread.start()
        assert recognize_started.wait(timeout=10)
        assert not recognize_done.wait(timeout=1.0)
        release_update.set()
        update_thread.join(timeout=25)
        recognize_thread.join(timeout=25)
        assert not update_thread.is_alive() and not recognize_thread.is_alive()
        assert set(errors) == {"recognized"}, errors
        conflict = errors["recognized"]
        assert conflict.details["reason"] == "OCR_REVIEW_LOCKED"
        assert conflict.details["draft_id"] == draft_id
        assert conflict.details["reviewed_by"] == f"B179-put-lock-review-{token}"
        assert conflict.details["reviewed_at"]
        assert "recognized" not in results
        assert calls == []
        assert results["updated"]["ocr_status"] == "NOT_RUN"
        assert results["updated"]["reviewed_by"] == f"B179-put-lock-review-{token}"
        assert results["updated"]["reviewed_at"]
        assert results["updated"]["rows"][0]["ship_no"] == f"H-PUT-LOCK-{token}"
        assert results["updated"]["rows"][0]["remark"] == "PUT 持有行锁时已保存"
        assert results["updated"]["rows"][0]["requested_quantity"] == "8.0000"
        assert results["updated"]["rows"][0]["ocr_suggestion"] is None
        final = drawing._sql_one(
            "SELECT ocr_status, reviewed_at IS NOT NULL, row_count, error_count "
            "FROM shipyard_prewarehouse_outbound_ocr_drafts WHERE draft_id = %s",
            (draft_id,),
        )
        assert final == ("NOT_RUN", True, 1, 0)
        assert _count(
            "shipyard_prewarehouse_outbound_ocr_attempts",
            f"WHERE draft_id = '{draft_id}'",
        ) == 0
        assert _count(
            "shipyard_prewarehouse_outbound_ocr_draft_rows",
            f"WHERE draft_id = '{draft_id}'",
        ) == 1
        assert _audit_count(RECOGNIZED_AUDIT) == recognized_audits_before
    finally:
        release_update.set()
        for thread in (update_thread, recognize_thread):
            if thread is not None:
                thread.join(timeout=25)
        if writer is not None:
            try:
                writer.close()
            except Exception:
                pass
        cleanup = psycopg2.connect(os.environ["DATABASE_URL"])
        cleanup.autocommit = True
        try:
            if draft_id is not None:
                with cleanup.cursor() as cursor:
                    cursor.execute(
                        "DELETE FROM shipyard_prewarehouse_outbound_ocr_drafts "
                        "WHERE draft_id = %s",
                        (draft_id,),
                    )
        finally:
            cleanup.close()


def test_success_normalizes_cells_preserves_raw_json_and_builds_suggestions(
    client, auth_headers, monkeypatch
):
    banner_cols = [None, None, None, None, None, None]
    header = [" 工程号\n", " 托盘号 ", "物资\n规格", "数量\n", " 单位 ", "备注"]
    row1 = [" H-177\n", " P-177 ", " 规格甲\n", "2\n", " 件 ", " 第一行 "]
    row2 = ["H-177", None, "规格乙", "3.5", "件", None]
    raw_result = _result(
        _table(
            [banner_cols, header, row1, row2],
            extra_cells=[_cell(0, 0, "纸质派工单标题", col_end=6)],
        )
    )
    calls = _fake_ocr(monkeypatch, raw_result)
    draft = _upload_ok(client, auth_headers)
    draft_id = draft["draft_id"]
    before_order_audit = _audit_count(ORDER_AUDIT)
    recognized = _recognize_ok(client, auth_headers, draft_id)

    assert calls == [OCR_PNG]
    assert calls[0] != ORIGINAL_PNG
    assert recognized["status"] == "DRAFT"
    assert recognized["ocr_status"] == "OCR_DONE"
    assert recognized["can_confirm"] is False
    assert recognized["reviewed_by"] is None and recognized["reviewed_at"] is None
    assert recognized["row_count"] == 2 and recognized["error_count"] == 0
    assert recognized["draft_errors"] == [] and recognized["row_errors"] == []
    assert recognized["rows"][0]["row_no"] == 1
    assert recognized["rows"][1]["row_no"] == 2
    assert recognized["rows"][0]["ship_no"] == "H-177"
    assert recognized["rows"][0]["pallet_no"] == "P-177"
    assert recognized["rows"][0]["material_spec"] == "规格甲"
    assert recognized["rows"][0]["requested_quantity"] == "2.0000"
    assert recognized["rows"][0]["unit"] == "件"
    assert recognized["rows"][0]["remark"] == "第一行"
    assert recognized["rows"][0]["ocr_suggestion"] == {
        "ship_no": "H-177",
        "pallet_no": "P-177",
        "material_spec": "规格甲",
        "requested_quantity": "2",
        "unit": "件",
        "remark": "第一行",
    }
    assert recognized["rows"][1]["ship_no"] == "H-177"
    assert recognized["rows"][1]["pallet_no"] is None
    assert recognized["rows"][1]["material_spec"] == "规格乙"
    assert recognized["rows"][1]["requested_quantity"] == "3.5000"
    assert recognized["rows"][1]["unit"] == "件"
    assert recognized["rows"][1]["remark"] is None
    assert recognized["rows"][1]["ocr_suggestion"]["requested_quantity"] == "3.5"
    assert recognized["rows"][1]["ocr_suggestion"]["pallet_no"] is None

    assert len(recognized["ocr_tables"]) == 1
    head_cells = recognized["ocr_tables"][0]["cells"]
    assert len(head_cells) == 17
    assert head_cells[0] == {
        "row_start": 0,
        "row_end": 1,
        "col_start": 0,
        "col_end": 6,
        "text": "纸质派工单标题",
    }
    assert {
        "row_start": 1,
        "row_end": 2,
        "col_start": 0,
        "col_end": 1,
        "text": "工程号",
    } in head_cells
    assert all("text" in cell for cell in recognized["ocr_cells"])
    assert {cell["table_no"] for cell in recognized["ocr_cells"]} == {1}
    assert "ocr_raw_result" not in recognized
    assert "raw_result" not in recognized["recognition_attempts"][0]

    with_raw = _detail_ok(client, auth_headers, draft_id, include_raw="true")
    assert with_raw["ocr_raw_result"] == raw_result
    assert with_raw["recognition_attempts"][0]["raw_result"] == raw_result
    assert with_raw["recognition_attempts"][0]["status"] == "OCR_DONE"
    assert with_raw["recognition_attempts"][0]["tables"] == recognized["ocr_tables"]
    assert with_raw["recognition_attempts"][0]["cells"] == recognized["ocr_cells"]

    stored = drawing._sql_one(
        "SELECT raw_result_json, tables_json, cells_json, status, provider "
        "FROM shipyard_prewarehouse_outbound_ocr_attempts "
        "WHERE draft_id = %s",
        (draft_id,),
    )
    assert json.loads(stored[0]) == raw_result
    assert json.loads(stored[1]) == recognized["ocr_tables"]
    assert json.loads(stored[2]) == recognized["ocr_cells"]
    assert stored[3] == "OCR_DONE"
    assert stored[4] == "baidu"

    recognized_audit = drawing._sql_one(
        "SELECT details::text FROM audit_log WHERE action_type = %s "
        "AND details->>'draft_id' = %s",
        (RECOGNIZED_AUDIT, draft_id),
    )[0]
    for forbidden in ("H-177", "规格甲", "第一行", "纸质派工单标题"):
        assert forbidden not in recognized_audit
    assert "raw_result" not in recognized_audit
    assert _audit_count(ORDER_AUDIT) == before_order_audit

    direct_confirm = _confirm(client, auth_headers, draft_id)
    assert direct_confirm.status_code == 409
    assert direct_confirm.get_json()["reason"] == "OCR_DRAFT_NOT_REVIEWED"
    assert calls == [OCR_PNG]


def test_put_reports_all_row_errors_replaces_values_and_keeps_ocr_snapshots(
    client, auth_headers, monkeypatch
):
    recognized, calls = _ready_draft(client, auth_headers, monkeypatch)
    draft_id = recognized["draft_id"]
    original_row_ids = [row["row_id"] for row in recognized["rows"]]
    original_suggestions = [
        row["ocr_suggestion"] for row in recognized["rows"]
    ]
    invalid_rows = [
        _row(ship_no=None, requested_quantity="1"),
        _row(requested_quantity=True),
        _row(requested_quantity=float("nan")),
        _row(requested_quantity="1.23456"),
        _row(requested_quantity="100000000000000"),
        _row(requested_quantity="-1"),
        _row(requested_quantity="abc"),
        _row(requested_quantity=None),
        _row(extra_field="must not be accepted"),
        _row(remark="长" * 2001),
    ]
    payload = _valid_update(rows=invalid_rows)
    response = client.open(
        f"{DRAFTS_URL}/{draft_id}",
        method="PUT",
        data=json.dumps(payload, ensure_ascii=False, allow_nan=True),
        content_type="application/json",
        headers=auth_headers,
    )
    assert response.status_code == 200, response.get_json()
    saved = response.get_json()
    assert saved["status"] == "DRAFT"
    assert saved["row_count"] == len(invalid_rows)
    assert saved["error_count"] == sum(
        len(row["errors"]) for row in saved["rows"]
    )
    assert saved["error_count"] > 0
    assert saved["errors"] == saved["row_errors"]
    assert saved["can_confirm"] is False
    assert saved["reviewed_by"] == "admin" and saved["reviewed_at"]
    by_row = {row["row_no"]: row for row in saved["rows"]}

    def codes(row_no):
        return {(error["field"], error["code"]) for error in by_row[row_no]["errors"]}

    assert ("ship_no", "REQUIRED_MISSING") in codes(1)
    assert ("requested_quantity", "INVALID_QUANTITY") in codes(2)
    assert ("requested_quantity", "NOT_FINITE") in codes(3)
    assert ("requested_quantity", "TOO_MANY_DECIMALS") in codes(4)
    assert ("requested_quantity", "TOO_LARGE") in codes(5)
    assert ("requested_quantity", "MUST_BE_POSITIVE") in codes(6)
    assert ("requested_quantity", "INVALID_QUANTITY") in codes(7)
    assert ("requested_quantity", "REQUIRED_MISSING") in codes(8)
    assert ("extra_field", "UNKNOWN_FIELD") in codes(9)
    assert ("remark", "TOO_LONG") in codes(10)
    assert len(by_row[10]["remark"]) == 2001
    for row in saved["rows"]:
        for error in row["errors"]:
            assert {"row_no", "field", "code", "message"} <= set(error)
            assert error["row_no"] == row["row_no"]
            assert error["message"]
    assert _confirm(client, auth_headers, draft_id).status_code == 409
    assert calls == [OCR_PNG]

    before_rejected = _detail_ok(client, auth_headers, draft_id)
    unknown_top = _put(
        client,
        auth_headers,
        draft_id,
        {**_valid_update(), "unexpected": "ignored?"},
    )
    assert unknown_top.status_code == 422
    assert unknown_top.get_json()["error"] == "prewarehouse_outbound_ocr_draft_invalid"
    assert "unexpected" in unknown_top.get_json()["unknown_fields"]
    bad_header = _put(
        client,
        auth_headers,
        draft_id,
        {**_valid_update(), "source_document_no": 177},
    )
    assert bad_header.status_code == 422
    assert bad_header.get_json()["field"] == "source_document_no"
    after_rejected = _detail_ok(client, auth_headers, draft_id)
    assert after_rejected == before_rejected

    valid_rows = [
        _row(
            ship_no="  H-EDITED-1  ",
            pallet_no=" P-EDIT-1 ",
            material_spec="  新规格  ",
            requested_quantity="2.50",
            unit=" 套 ",
            remark="  已人工校对  ",
        ),
        _row(
            ship_no="H-EDITED-2",
            pallet_no=None,
            material_spec="规格乙",
            requested_quantity="3.5",
            unit=None,
            remark=None,
        ),
        _row(
            ship_no="H-NEW-3",
            pallet_no="P-NEW-3",
            material_spec="规格丙",
            requested_quantity="4",
            unit="件",
            remark="人工新增",
        ),
    ]
    saved_ok = _put_ok(
        client,
        auth_headers,
        draft_id,
        _valid_update(
            rows=valid_rows,
            source_document_no="  OCR-DOC-177  ",
            source_date_raw="  2026-12-27  ",
        ),
    )
    assert saved_ok["error_count"] == 0 and saved_ok["row_count"] == 3
    assert saved_ok["can_confirm"] is True
    assert saved_ok["errors"] == [] and saved_ok["draft_errors"] == []
    assert saved_ok["source_document_no"] == "OCR-DOC-177"
    assert saved_ok["source_date_raw"] == "2026-12-27"
    assert saved_ok["ocr_status"] == "OCR_DONE"
    assert [row["row_id"] for row in saved_ok["rows"][:2]] == original_row_ids
    assert saved_ok["rows"][0]["ship_no"] == "H-EDITED-1"
    assert saved_ok["rows"][0]["pallet_no"] == "P-EDIT-1"
    assert saved_ok["rows"][0]["material_spec"] == "新规格"
    assert saved_ok["rows"][0]["requested_quantity"] == "2.5000"
    assert saved_ok["rows"][0]["unit"] == "套"
    assert saved_ok["rows"][0]["remark"] == "已人工校对"
    assert saved_ok["rows"][1]["requested_quantity"] == "3.5000"
    assert saved_ok["rows"][1]["pallet_no"] is None
    assert saved_ok["rows"][2]["requested_quantity"] == "4.0000"
    assert saved_ok["rows"][0]["ocr_suggestion"] == original_suggestions[0]
    assert saved_ok["rows"][1]["ocr_suggestion"] == original_suggestions[1]
    assert saved_ok["rows"][2]["ocr_suggestion"] is None
    assert calls == [OCR_PNG]

    empty = _put_ok(client, auth_headers, draft_id, _valid_update(rows=[]))
    assert empty["row_count"] == 0 and empty["error_count"] == 1
    assert empty["rows"] == []
    assert empty["draft_errors"][0]["code"] == "ROWS_REQUIRED"
    assert empty["can_confirm"] is False
    assert _confirm(client, auth_headers, draft_id).status_code == 409


@pytest.mark.parametrize(
    ("case", "raw_result", "expected_code", "expected_tables"),
    [
        (
            "missing-column",
            _result(
                _table([["工程号", "数量"], ["H-177", "2"]])
            ),
            "HEADER_NOT_FOUND",
            1,
        ),
        (
            "duplicate-column",
            _result(
                _table(
                    [
                        ["工程号", "物资规格", "数量", "数量"],
                        ["H-177", "规格甲", "2", "2"],
                    ]
                )
            ),
            "HEADER_CONFLICT",
            1,
        ),
        (
            "two-headers",
            _result(
                _table(
                    [
                        ["工程号", "物资规格", "数量"],
                        ["船号", "物资规格", "数量"],
                        ["H-177", "规格甲", "2"],
                    ]
                )
            ),
            "AMBIGUOUS_HEADERS",
            1,
        ),
        (
            "two-tables",
            _result(
                _table(
                    [
                        ["工程号", "物资规格", "数量"],
                        ["H-177", "规格甲", "2"],
                    ]
                ),
                _table(
                    [
                        ["工程号", "物资规格", "数量"],
                        ["H-OTHER", "规格乙", "3"],
                    ]
                ),
            ),
            "AMBIGUOUS_TABLES",
            2,
        ),
    ],
)
def test_ocr_ambiguity_or_missing_header_leaves_blank_draft_for_manual_entry(
    client,
    auth_headers,
    monkeypatch,
    case,
    raw_result,
    expected_code,
    expected_tables,
):
    _fake_ocr(monkeypatch, raw_result)
    draft = _upload_ok(client, auth_headers)
    draft_id = draft["draft_id"]
    recognized = _recognize_ok(client, auth_headers, draft_id)
    assert recognized["ocr_status"] == "OCR_DONE", case
    assert recognized["row_count"] == 0
    assert recognized["rows"] == []
    assert recognized["error_count"] == 1
    assert recognized["draft_errors"][0]["code"] == expected_code
    assert recognized["draft_errors"][0]["message"]
    assert len(recognized["ocr_tables"]) == expected_tables
    assert len(recognized["ocr_cells"]) > 0
    assert recognized["can_confirm"] is False
    assert _confirm(client, auth_headers, draft_id).status_code == 409
    assert _audit_count(RECOGNIZED_AUDIT) >= 1

    recovered = _put_ok(
        client,
        auth_headers,
        draft_id,
        _valid_update(rows=[_row(ship_no=f"H-MANUAL-{case}")]),
    )
    assert recovered["ocr_status"] == "OCR_DONE"
    assert recovered["draft_errors"] == [] and recovered["row_errors"] == []
    assert recovered["error_count"] == 0 and recovered["row_count"] == 1
    assert recovered["can_confirm"] is True
    assert recovered["rows"][0]["ocr_suggestion"] is None
    completed = _confirm_ok(client, auth_headers, draft_id)
    assert completed["order"]["source_document_no"] == "B177-DOC-001"
    assert completed["order"]["lines"][0]["ship_no"] == f"H-MANUAL-{case}"
    assert completed["order"]["status"] == "PENDING"


def test_ocr_extraction_keeps_every_bad_row_and_validates_without_truncation(
    client, auth_headers, monkeypatch
):
    headers = ["工程号", "物资规格", "物资描述", "数量", "单位", "备注"]
    data_rows = [
        ["H-177", "规格甲", "规格乙", "2", "件", "规格冲突"],
        ["", "规格甲", None, "2", "件", None],
        ["H-177", "规格甲", None, "bad", "件", None],
        ["H-177", "规" * 501, None, "2", "件", None],
        [None, None, None, None, None, None],
        ["H-177", "规格甲", None, "1.23456", "件", None],
        [None, None, None, None, "件", "只有辅助列也不能静默丢行"],
        ["H-177", "规格甲", None, "3", "件", "合法行"],
    ]
    raw_result = _result(_table([headers, *data_rows]))
    _fake_ocr(monkeypatch, raw_result)
    draft = _upload_ok(client, auth_headers)
    before_order_audit = _audit_count(ORDER_AUDIT)
    recognized = _recognize_ok(client, auth_headers, draft["draft_id"])

    assert recognized["ocr_status"] == "OCR_DONE"
    assert recognized["row_count"] == 7
    assert recognized["draft_errors"] == []
    assert [row["row_no"] for row in recognized["rows"]] == [1, 2, 3, 4, 5, 6, 7]
    assert recognized["error_count"] == sum(
        len(row["errors"]) for row in recognized["rows"]
    )
    assert recognized["error_count"] == 7
    error_codes = {
        (row["row_no"], error["field"], error["code"])
        for row in recognized["rows"]
        for error in row["errors"]
    }
    assert (1, "material_spec", "MATERIAL_SPEC_CONFLICT") in error_codes
    assert (2, "ship_no", "REQUIRED_MISSING") in error_codes
    assert (3, "requested_quantity", "INVALID_QUANTITY") in error_codes
    assert (4, "material_spec", "TOO_LONG") in error_codes
    assert (5, "requested_quantity", "TOO_MANY_DECIMALS") in error_codes
    assert (6, "ship_no", "REQUIRED_MISSING") in error_codes
    assert (6, "requested_quantity", "REQUIRED_MISSING") in error_codes
    assert recognized["rows"][0]["material_spec"] == "规格甲"
    assert recognized["rows"][1]["ship_no"] is None
    assert recognized["rows"][1]["material_spec"] == "规格甲"
    assert recognized["rows"][2]["requested_quantity"] == "bad"
    assert recognized["rows"][2]["ocr_suggestion"]["requested_quantity"] == "bad"
    assert len(recognized["rows"][3]["material_spec"]) == 501
    assert recognized["rows"][5]["unit"] == "件"
    assert recognized["rows"][5]["remark"] == "只有辅助列也不能静默丢行"
    assert recognized["rows"][6]["errors"] == []
    assert recognized["rows"][6]["ship_no"] == "H-177"
    assert recognized["rows"][6]["requested_quantity"] == "3.0000"
    assert recognized["rows"][6]["remark"] == "合法行"
    assert recognized["can_confirm"] is False
    assert _confirm(client, auth_headers, draft["draft_id"]).status_code == 409
    assert _audit_count(ORDER_AUDIT) == before_order_audit

    raw_detail = _detail_ok(
        client, auth_headers, draft["draft_id"], include_raw="true"
    )
    assert raw_detail["ocr_raw_result"] == raw_result
    assert raw_detail["rows"][3]["ocr_suggestion"]["material_spec"] == "规" * 501


def test_confirm_failure_rolls_back_order_lines_links_and_both_audits(
    client, auth_headers, monkeypatch
):
    import services.shipyard.prewarehouse_outbound_ocr_service as service

    recognized, _calls = _ready_draft(client, auth_headers, monkeypatch)
    draft_id = recognized["draft_id"]
    saved = _put_ok(
        client,
        auth_headers,
        draft_id,
        _valid_update(
            rows=[
                _row(),
                _row(ship_no="H-177-SECOND", requested_quantity="3.25"),
            ]
        ),
    )
    assert saved["can_confirm"] is True
    before_outbound = _outbound_counts()
    before_order_audit = _audit_count(ORDER_AUDIT)
    before_draft_audit = _audit_count(DRAFT_CONFIRMED_AUDIT)

    def fail_audit(*args, **kwargs):
        raise RuntimeError("B177 synthetic audit failure")

    monkeypatch.setattr(service, "write_audit_log", fail_audit)
    with pytest.raises(RuntimeError, match="B177 synthetic audit failure"):
        _confirm(client, auth_headers, draft_id)
    assert _outbound_counts() == before_outbound
    assert _audit_count(ORDER_AUDIT) == before_order_audit
    assert _audit_count(DRAFT_CONFIRMED_AUDIT) == before_draft_audit
    detail = _detail_ok(client, auth_headers, draft_id)
    assert detail["status"] == "DRAFT"
    assert detail["created_order_id"] is None
    assert detail["confirmed_by"] is None and detail["confirmed_at"] is None
    assert all(row["created_order_line_id"] is None for row in detail["rows"])
    assert detail["can_confirm"] is True
    assert detail["reviewed_by"] == "admin"
    assert detail["error_count"] == 0 and detail["row_count"] == 2

    monkeypatch.undo()
    replayed = _confirm_ok(client, auth_headers, draft_id)
    assert replayed["draft"]["status"] == "CONFIRMED"
    assert replayed["order"]["status"] == "PENDING"
    assert _outbound_counts()["shipyard_prewarehouse_outbound_orders"] == (
        before_outbound["shipyard_prewarehouse_outbound_orders"] + 1
    )
    assert _outbound_counts()["shipyard_prewarehouse_outbound_order_lines"] == (
        before_outbound["shipyard_prewarehouse_outbound_order_lines"] + 2
    )


def test_concurrent_confirmation_returns_one_order_and_one_created_winner():
    token = uuid.uuid4().hex
    writer = sessionmaker(bind=database.engine, expire_on_commit=False)()
    draft_id = None
    order_id = None
    try:
        created = create_prewarehouse_outbound_ocr_draft(
            writer,
            warehouse_id=1,
            original_file_name="B177-concurrent-original.png",
            original_content_type="image/png",
            original_content=ORIGINAL_PNG,
            uploaded_by=f"B177-concurrent-{token}",
            ocr_file_name="B177-concurrent-masked.png",
            ocr_content_type="image/png",
            ocr_content=OCR_PNG,
        )
        draft_id = created["draft_id"]
        update_prewarehouse_outbound_ocr_draft(
            writer,
            draft_id=draft_id,
            payload=_valid_update(
                rows=[
                    _row(ship_no=f"H-CONCURRENT-{token}", requested_quantity="1"),
                    _row(
                        ship_no=f"H-CONCURRENT-B-{token}",
                        requested_quantity="3.5",
                    ),
                ],
                source_document_no=f"OCR-CONCURRENT-{token}",
            ),
            updated_by=f"B177-concurrent-review-{token}",
        )
        assert writer is not None
        writer.close()
        writer = None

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
                payload, made_order = confirm_prewarehouse_outbound_ocr_draft(
                    session,
                    draft_id=draft_id,
                    confirmed_by=f"B177-concurrent-confirm-{token}-{index}",
                )
                with lock:
                    results.append((payload, made_order))
            except Exception as exc:  # pragma: no cover - asserted below
                with lock:
                    errors.append(exc)
            finally:
                session.close()

        threads = [
            threading.Thread(target=worker, args=(index,)) for index in range(2)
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
        assert results[0][0]["draft"]["status"] == "CONFIRMED"
        assert results[0][0]["draft"]["created_order_id"] == order_id
        assert len(results[0][0]["draft"]["rows"]) == 2
        assert _count(
            "shipyard_prewarehouse_outbound_ocr_drafts",
            f"WHERE draft_id = '{draft_id}'",
        ) == 1
        assert _count(
            "shipyard_prewarehouse_outbound_ocr_draft_rows",
            f"WHERE draft_id = '{draft_id}'",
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
                if draft_id is not None:
                    cursor.execute(
                        "DELETE FROM shipyard_prewarehouse_outbound_ocr_drafts "
                        "WHERE draft_id = %s",
                        (draft_id,),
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


def test_permissions_warehouse_scope_and_unknown_draft_semantics(
    client, auth_headers, app, monkeypatch
):
    admin_draft = _upload_ok(client, auth_headers)
    draft_id = admin_draft["draft_id"]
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
            DRAFTS_URL,
            query_string={"warehouse_id": 1},
            headers=reader,
        )
        assert listed.status_code == 200, listed.get_json()
        assert _detail(client, reader, draft_id).status_code == 200
        assert _file(client, reader, draft_id, "original").status_code == 200
        assert _file(client, reader, draft_id, "ocr-file").status_code == 200

    for denied_writer in (viewer, receiver):
        responses = (
            _upload(client, denied_writer),
            _put(client, denied_writer, draft_id, _valid_update()),
            _recognize(client, denied_writer, draft_id),
            _confirm(client, denied_writer, draft_id),
        )
        for response in responses:
            assert response.status_code == 403, response.get_json()
            assert response.get_json()["error"] == "role_forbidden"

    calls = _fake_ocr(monkeypatch, _simple_result())
    outbound_draft = _upload_ok(client, outbound)
    assert outbound_draft["uploaded_by"] != "admin"
    assert _recognize_ok(client, outbound, outbound_draft["draft_id"])
    reviewed = _put_ok(
        client, manager, outbound_draft["draft_id"], _valid_update()
    )
    assert reviewed["reviewed_by"] != "admin"
    completed = _confirm_ok(client, manager, outbound_draft["draft_id"])
    assert completed["draft"]["confirmed_by"] != "admin"
    assert completed["order"]["created_by"] == completed["draft"]["confirmed_by"]
    assert calls == [OCR_PNG]

    permission_denied = {
        "error": "Permission denied",
        "page_key": "shipyard-outbound",
    }
    for blocked in (no_page, wrong_page):
        responses = (
            client.get(DRAFTS_URL, query_string={"warehouse_id": 1}, headers=blocked),
            _detail(client, blocked, draft_id),
            _file(client, blocked, draft_id, "original"),
            _file(client, blocked, draft_id, "ocr-file"),
            _upload(client, blocked),
            _put(client, blocked, draft_id, _valid_update()),
            _recognize(client, blocked, draft_id),
            _confirm(client, blocked, draft_id),
        )
        for response in responses:
            assert response.status_code == 403, response.get_json()
            assert response.get_json() == permission_denied

    denied_body = {"error": "Access denied for this warehouse"}
    missing = str(uuid.uuid4())
    for response in (
        client.get(
            DRAFTS_URL, query_string={"warehouse_id": 1}, headers=scoped_other
        ),
        _detail(client, scoped_other, draft_id),
        _detail(client, scoped_other, missing),
        _file(client, scoped_other, draft_id, "original"),
        _file(client, scoped_other, draft_id, "ocr-file"),
        _upload(client, scoped_other),
        _put(client, scoped_other, draft_id, _valid_update()),
        _recognize(client, scoped_other, draft_id),
        _confirm(client, scoped_other, draft_id),
    ):
        assert response.status_code == 403, response.get_json()
        assert response.get_json() == denied_body
    owner_list = client.get(
        DRAFTS_URL, query_string={"warehouse_id": 2}, headers=scoped_other
    )
    assert owner_list.status_code == 200
    assert owner_list.get_json()["total"] == 0

    not_found_error = "prewarehouse_outbound_ocr_draft_not_found"
    for response in (
        _detail(client, auth_headers, missing),
        _file(client, auth_headers, missing, "original"),
        _file(client, auth_headers, missing, "ocr-file"),
        _put(client, auth_headers, missing, _valid_update()),
        _recognize(client, auth_headers, missing),
        _confirm(client, auth_headers, missing),
    ):
        assert response.status_code == 404, response.get_json()
        assert response.get_json()["error"] == not_found_error

    anonymous = app.test_client()
    assert (
        anonymous.get(
            DRAFTS_URL, query_string={"warehouse_id": 1}
        ).status_code
        == 401
    )
    assert anonymous.get(f"{DRAFTS_URL}/{draft_id}").status_code == 401
    assert anonymous.get(f"{DRAFTS_URL}/{draft_id}/original").status_code == 401
    assert anonymous.get(f"{DRAFTS_URL}/{draft_id}/ocr-file").status_code == 401
    assert anonymous.put(f"{DRAFTS_URL}/{draft_id}", json={}).status_code == 401
    assert anonymous.post(f"{DRAFTS_URL}/{draft_id}/recognize").status_code == 401
    assert anonymous.post(f"{DRAFTS_URL}/{draft_id}/confirm").status_code == 401
    assert anonymous.post(DRAFTS_URL).status_code == 401


def test_list_status_filter_and_stable_pagination_are_warehouse_scoped(
    client, auth_headers, monkeypatch
):
    first = _upload_ok(client, auth_headers)
    _ready = _fake_ocr(monkeypatch, _simple_result())
    _recognize_ok(client, auth_headers, first["draft_id"])
    _put_ok(client, auth_headers, first["draft_id"], _valid_update())
    _confirm_ok(client, auth_headers, first["draft_id"])
    second = _upload_ok(client, auth_headers)
    third = _upload_ok(client, auth_headers)

    all_response = client.get(
        DRAFTS_URL, query_string={"warehouse_id": 1}, headers=auth_headers
    )
    assert all_response.status_code == 200
    all_body = all_response.get_json()
    assert all_body["warehouse_id"] == 1
    assert all_body["total"] == 3
    assert all_body["limit"] == 50 and all_body["offset"] == 0
    all_ids = [item["draft_id"] for item in all_body["drafts"]]
    assert set(all_ids) == {
        first["draft_id"],
        second["draft_id"],
        third["draft_id"],
    }
    assert all_ids[:2] == [third["draft_id"], second["draft_id"]]

    drafts_only = client.get(
        DRAFTS_URL,
        query_string={"warehouse_id": 1, "status": "DRAFT"},
        headers=auth_headers,
    ).get_json()
    assert drafts_only["total"] == 2
    assert [item["draft_id"] for item in drafts_only["drafts"]] == [
        third["draft_id"],
        second["draft_id"],
    ]
    confirmed_only = client.get(
        DRAFTS_URL,
        query_string={"warehouse_id": 1, "status": "CONFIRMED"},
        headers=auth_headers,
    ).get_json()
    assert confirmed_only["total"] == 1
    assert confirmed_only["drafts"][0]["draft_id"] == first["draft_id"]
    assert confirmed_only["drafts"][0]["created_order_id"]
    assert confirmed_only["drafts"][0]["status"] == "CONFIRMED"

    page_one = client.get(
        DRAFTS_URL,
        query_string={"warehouse_id": 1, "limit": 1, "offset": 0},
        headers=auth_headers,
    ).get_json()
    page_two = client.get(
        DRAFTS_URL,
        query_string={"warehouse_id": 1, "limit": 1, "offset": 1},
        headers=auth_headers,
    ).get_json()
    page_three = client.get(
        DRAFTS_URL,
        query_string={"warehouse_id": 1, "limit": 1, "offset": 2},
        headers=auth_headers,
    ).get_json()
    assert page_one["total"] == page_two["total"] == page_three["total"] == 3
    assert [item["draft_id"] for item in page_one["drafts"]] == [all_ids[0]]
    assert [item["draft_id"] for item in page_two["drafts"]] == [all_ids[1]]
    assert [item["draft_id"] for item in page_three["drafts"]] == [all_ids[2]]
    assert page_one["limit"] == page_two["limit"] == 1
    assert [page_one["offset"], page_two["offset"], page_three["offset"]] == [
        0,
        1,
        2,
    ]
    beyond = client.get(
        DRAFTS_URL,
        query_string={"warehouse_id": 1, "limit": 1, "offset": 99},
        headers=auth_headers,
    ).get_json()
    assert beyond["drafts"] == [] and beyond["total"] == 3
    other_warehouse = client.get(
        DRAFTS_URL, query_string={"warehouse_id": 2}, headers=auth_headers
    ).get_json()
    assert other_warehouse["total"] == 0
    assert _ready == [OCR_PNG]

    for query in (
        {},
        {"warehouse_id": "abc"},
        {"warehouse_id": 0},
        {"warehouse_id": 1, "limit": 0},
        {"warehouse_id": 1, "limit": 201},
        {"warehouse_id": 1, "limit": "abc"},
        {"warehouse_id": 1, "offset": -1},
        {"warehouse_id": 1, "offset": "abc"},
        {"warehouse_id": 1, "status": "PARSED"},
    ):
        response = client.get(DRAFTS_URL, query_string=query, headers=auth_headers)
        assert response.status_code == 400, (query, response.get_json())
        assert response.get_json()["error"] == "prewarehouse_outbound_request_invalid"


def test_recognize_rejects_body_substitution_inputs_without_calling_provider(
    client, auth_headers, monkeypatch
):
    calls = _fake_ocr(monkeypatch, _simple_result())
    draft = _upload_ok(client, auth_headers)
    draft_id = draft["draft_id"]
    for body in (
        {"image": base64.b64encode(ORIGINAL_PNG).decode("ascii")},
        {"url": "https://example.invalid/original.png"},
        {"api_key": "should-never-be-used"},
    ):
        response = _recognize(client, auth_headers, draft_id, json=body)
        assert response.status_code == 422, response.get_json()
        assert response.get_json()["reason"] == "UNEXPECTED_RECOGNIZE_INPUT"
        assert response.get_json()["field"] == "body"
    assert calls == []
    detail = _detail_ok(client, auth_headers, draft_id)
    assert detail["ocr_status"] == "NOT_RUN"
    assert detail["recognition_attempts"] == []
    assert _count("shipyard_prewarehouse_outbound_ocr_attempts") == 0

    accepted = _recognize(client, auth_headers, draft_id, json={})
    assert accepted.status_code == 200, accepted.get_json()
    assert calls == [OCR_PNG]


class _FakeResponse:
    def __init__(self, status_code=200, payload=None, *, bad_json=False):
        self.status_code = status_code
        self._payload = payload
        self._bad_json = bad_json

    def json(self):
        if self._bad_json:
            raise ValueError("not json")
        return self._payload


def test_baidu_table_adapter_uses_separate_config_sends_only_ocr_bytes_and_never_retries(
    monkeypatch,
):
    env_names = (
        "SHIPYARD_TABLE_OCR_PROVIDER",
        "SHIPYARD_TABLE_OCR_ENABLED",
        "SHIPYARD_TABLE_OCR_API_KEY",
        "SHIPYARD_TABLE_OCR_SECRET_KEY",
        "SHIPYARD_TABLE_OCR_AK",
        "SHIPYARD_TABLE_OCR_SK",
        "SHIPYARD_TABLE_OCR_CLIENT_ID",
        "SHIPYARD_TABLE_OCR_CLIENT_SECRET",
        "SHIPYARD_TABLE_OCR_TIMEOUT_S",
        "SHIPYARD_TABLE_OCR_TOKEN_TIMEOUT_S",
    )
    for name in env_names:
        monkeypatch.delenv(name, raising=False)
    assert table_ocr.table_ocr_unavailable_reason() == "OCR_PROVIDER_NOT_CONFIGURED"
    with pytest.raises(OcrUnavailableError) as missing:
        table_ocr.recognize_table_image(OCR_PNG)
    assert missing.value.details["reason"] == "OCR_PROVIDER_NOT_CONFIGURED"
    monkeypatch.setenv("SHIPYARD_TABLE_OCR_PROVIDER", "disabled")
    assert table_ocr.table_ocr_unavailable_reason() == "OCR_PROVIDER_DISABLED"
    monkeypatch.setenv("SHIPYARD_TABLE_OCR_PROVIDER", "other-vendor")
    assert table_ocr.table_ocr_unavailable_reason() == "OCR_PROVIDER_UNSUPPORTED"
    monkeypatch.setenv("SHIPYARD_TABLE_OCR_PROVIDER", "baidu")
    monkeypatch.setenv("SHIPYARD_TABLE_OCR_ENABLED", "false")
    assert table_ocr.table_ocr_unavailable_reason() == "OCR_PROVIDER_DISABLED"
    monkeypatch.setenv("SHIPYARD_TABLE_OCR_ENABLED", "true")
    monkeypatch.setenv("SHIPYARD_TABLE_OCR_API_KEY", "synthetic-api-key")
    monkeypatch.setenv("SHIPYARD_TABLE_OCR_SECRET_KEY", "synthetic-secret-key")
    assert table_ocr.table_ocr_unavailable_reason() is None

    raw_result = _simple_result()
    calls = []

    def fake_post(url, **kwargs):
        calls.append((url, kwargs))
        if url == table_ocr.BAIDU_TABLE_OCR_TOKEN_URL:
            return _FakeResponse(
                200,
                {"access_token": "synthetic-access-token", "expires_in": 3600},
            )
        assert url == table_ocr.BAIDU_TABLE_OCR_URL
        return _FakeResponse(200, raw_result)

    monkeypatch.setattr(table_ocr.requests, "post", fake_post)
    returned = table_ocr.recognize_table_image(OCR_PNG)
    assert returned == raw_result
    assert len(calls) == 2
    token_url, token_kwargs = calls[0]
    assert token_url == table_ocr.BAIDU_TABLE_OCR_TOKEN_URL
    assert token_kwargs["params"]["grant_type"] == "client_credentials"
    assert token_kwargs["params"]["client_id"] == "synthetic-api-key"
    assert token_kwargs["params"]["client_secret"] == "synthetic-secret-key"
    assert token_kwargs["timeout"] == 10.0
    assert "synthetic-api-key" not in token_url
    ocr_url, ocr_kwargs = calls[1]
    assert ocr_url == table_ocr.BAIDU_TABLE_OCR_URL
    assert ocr_kwargs["params"] == {"access_token": "synthetic-access-token"}
    assert ocr_kwargs["timeout"] == 20.0
    assert set(ocr_kwargs["data"]) == {"image", "cell_contents"}
    assert "url" not in ocr_kwargs["data"]
    assert "pdf_file" not in ocr_kwargs["data"]
    assert ocr_kwargs["data"]["cell_contents"] == "false"
    assert base64.b64decode(ocr_kwargs["data"]["image"]) == OCR_PNG
    assert base64.b64decode(ocr_kwargs["data"]["image"]) != ORIGINAL_PNG
    assert "synthetic-access-token" not in json.dumps(returned)
    assert "synthetic-secret-key" not in json.dumps(returned)

    timeout_calls = []

    def timeout_post(url, **kwargs):
        timeout_calls.append(url)
        if url == table_ocr.BAIDU_TABLE_OCR_TOKEN_URL:
            return _FakeResponse(200, {"access_token": "synthetic-access-token"})
        raise requests.Timeout("synthetic timeout")

    monkeypatch.setattr(table_ocr.requests, "post", timeout_post)
    with pytest.raises(OcrProviderError) as timed_out:
        table_ocr.recognize_table_image(OCR_PNG)
    assert timed_out.value.details["reason"] == "OCR_TIMEOUT"
    assert timeout_calls == [
        table_ocr.BAIDU_TABLE_OCR_TOKEN_URL,
        table_ocr.BAIDU_TABLE_OCR_URL,
    ]

    rejected_calls = []

    def rejected_post(url, **kwargs):
        rejected_calls.append(url)
        if url == table_ocr.BAIDU_TABLE_OCR_TOKEN_URL:
            return _FakeResponse(200, {"access_token": "synthetic-access-token"})
        return _FakeResponse(
            200,
            {"error_code": 17, "error_msg": "synthetic provider rejection"},
        )

    monkeypatch.setattr(table_ocr.requests, "post", rejected_post)
    with pytest.raises(OcrProviderError) as rejected:
        table_ocr.recognize_table_image(OCR_PNG)
    assert rejected.value.details["reason"] == "OCR_PROVIDER_REJECTED"
    assert rejected.value.details["provider_error_code"] == "17"
    assert "synthetic provider rejection" not in rejected.value.message
    assert len(rejected_calls) == 2
    assert "synthetic-access-token" not in json.dumps(rejected.value.details)


@pytest.mark.parametrize(
    "raw_result",
    [
        None,
        [],
        {},
        {"tables_result": "not-a-list"},
        {"tables_result": [{"body": "not-a-list"}]},
        {"tables_result": [{"body": [{"row_start": 0}]}]},
        {
            "tables_result": [
                {
                    "body": [
                        {
                            "row_start": 1,
                            "row_end": 1,
                            "col_start": 0,
                            "col_end": 1,
                            "words": "x",
                        }
                    ]
                }
            ]
        },
        {
            "tables_result": [
                {
                    "body": [
                        {
                            "row_start": True,
                            "row_end": 2,
                            "col_start": 0,
                            "col_end": 1,
                            "words": "x",
                        }
                    ]
                }
            ]
        },
        {"tables_result": [{"body": [_cell(0, 0, 177)]}]},
    ],
)
def test_normalize_rejects_malformed_or_nonfinite_ocr_structure(raw_result):
    with pytest.raises(InvalidTableOcrResultError):
        normalize_table_ocr_result(raw_result)


def test_normalize_empty_tables_is_a_successful_but_blank_extraction(
    client, auth_headers, monkeypatch
):
    _fake_ocr(monkeypatch, {"log_id": "empty", "table_num": 0, "tables_result": []})
    draft = _upload_ok(client, auth_headers)
    recognized = _recognize_ok(client, auth_headers, draft["draft_id"])
    assert recognized["ocr_status"] == "OCR_DONE"
    assert recognized["rows"] == []
    assert recognized["row_count"] == 0 and recognized["error_count"] == 1
    assert recognized["draft_errors"][0]["code"] == "TABLE_NOT_FOUND"
    assert recognized["ocr_tables"] == [] and recognized["ocr_cells"] == []
    raw = _detail_ok(client, auth_headers, draft["draft_id"], include_raw="true")
    assert raw["ocr_raw_result"] == {
        "log_id": "empty",
        "table_num": 0,
        "tables_result": [],
    }

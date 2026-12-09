"""Arrival acceptance sheet endpoints: upload, OCR archive, matching, lookup."""

import uuid
from io import BytesIO

import pytest

from services.shipyard import acceptance_sheet_service
from services.shipyard.errors import OcrProviderError
from services.shipyard.label_ocr import TextOcrResult
from shipyard.helpers import PNG_BYTES, manifest_bytes, upload_manifest

OCR_LINES = [
    "到货验收单",
    "验收单号：YS-2026-0001",
    "送货单号：0929501",
    "供应商：测试船舶配件有限公司",
    "送货人：张三",
    "工程号：H9001",
    "采购员：李四",
    "PO号：SWS202600001",
    "是否加急：否",
    "序号",
    "物料编码",
    "物料名称",
    "规格型号",
    "单位",
    "供货数量",
    "订购数量",
    "合格数量",
    "不合格数量",
    "不合格原因",
    "存放位置",
    "1",
    "MAT-001",
    "舾装件",
    "S-100",
    "件",
    "4",
    "4",
    "4",
    "0",
    "无",
    "A-01",
]

ACCEPTANCE_URL = "/api/shipyard/inbound/acceptance-sheets"


@pytest.fixture(autouse=True)
def _never_call_baidu(monkeypatch):
    """Any test that forgets to patch OCR must fail instead of calling Baidu."""

    def _explode(_content):
        raise AssertionError("acceptance sheet tests must monkeypatch OCR")

    monkeypatch.setattr(
        acceptance_sheet_service,
        "recognize_text_image",
        _explode,
    )


def _patch_ocr(monkeypatch, lines=OCR_LINES):
    monkeypatch.setattr(
        acceptance_sheet_service,
        "recognize_text_image",
        lambda _content: TextOcrResult(
            provider="baidu",
            raw_text="\n".join(lines),
            raw_lines=list(lines),
            confidence=0.96,
        ),
    )


def _patch_ocr_failure(monkeypatch):
    def _fail(_content):
        raise OcrProviderError("OCR 识别失败", {"provider_error": "17"})

    monkeypatch.setattr(
        acceptance_sheet_service,
        "recognize_text_image",
        _fail,
    )


def _upload_acceptance_sheet(
    client,
    headers,
    *,
    content=PNG_BYTES,
    warehouse_id="1",
    manifest_id=None,
    file_name="到货验收单.png",
):
    data = {
        "warehouse_id": str(warehouse_id),
        "file": (BytesIO(content), file_name),
    }
    if manifest_id is not None:
        data["manifest_id"] = manifest_id
    return client.post(
        ACCEPTANCE_URL,
        data=data,
        content_type="multipart/form-data",
        headers=headers,
    )


def _create_manifest(client, headers):
    response = upload_manifest(
        client,
        headers,
        manifest_bytes(),
        manifest_no=f"IN-B16-{uuid.uuid4().hex[:8]}",
    )
    assert response.status_code == 201, response.get_json()
    return response.get_json()["manifest"]


def _login(client, username, password):
    response = client.post(
        "/api/auth/login",
        json={"username": username, "password": password},
    )
    assert response.status_code == 200, response.get_json()
    return {"Authorization": f"Bearer {response.get_json()['token']}"}


def _create_role_user(client, admin_headers, *, role, page_keys, warehouse_ids):
    username = f"acceptance-{uuid.uuid4().hex[:12]}"
    password = "RoleDemo2026!"
    response = client.post(
        "/api/admin/users",
        json={
            "username": username,
            "password": password,
            "full_name": f"{role} acceptance",
            "role": role,
            "warehouse_ids": warehouse_ids,
        },
        headers=admin_headers,
    )
    assert response.status_code == 201, response.get_json()
    user_id = response.get_json()["user_id"]
    permissions = client.put(
        f"/api/admin/users/{user_id}/permissions",
        json={"page_keys": page_keys},
        headers=admin_headers,
    )
    assert permissions.status_code == 200, permissions.get_json()
    return _login(client, username, password)


def test_upload_parses_sheet_and_links_manifest_by_delivery_note(
    client,
    auth_headers,
    monkeypatch,
):
    _patch_ocr(monkeypatch)
    manifest = _create_manifest(client, auth_headers)

    response = _upload_acceptance_sheet(client, auth_headers)

    assert response.status_code == 201, response.get_json()
    payload = response.get_json()
    sheet = payload["sheet"]
    assert sheet["ocr_status"] == "OK"
    assert sheet["delivery_note_no"] == "0929501"
    assert sheet["supplier"] == "测试船舶配件有限公司"
    assert sheet["delivered_by"] == "张三"
    assert sheet["po_no"] == "SWS202600001"
    assert sheet["urgent"] is False
    assert sheet["manifest_id"] == manifest["manifest_id"]
    assert sheet["file_size"] == len(PNG_BYTES)
    assert sheet["content_type"] == "image/png"
    assert "file_bytes" not in sheet
    assert payload["warnings"] == []
    assert payload["matched_manifest"]["manifest_id"] == manifest["manifest_id"]
    assert payload["matched_manifest"]["manifest_no"] == manifest["manifest_no"]
    parsed = sheet["parsed"]
    assert parsed["fields"]["acceptance_no"] == "YS-2026-0001"
    assert parsed["items"][0]["material_code"] == "MAT-001"
    assert parsed["items"][0]["qualified_quantity"] == 4


def test_ocr_failure_still_stores_the_photo(
    client,
    auth_headers,
    monkeypatch,
):
    _patch_ocr_failure(monkeypatch)

    response = _upload_acceptance_sheet(client, auth_headers)

    assert response.status_code == 201, response.get_json()
    payload = response.get_json()
    assert payload["sheet"]["ocr_status"] == "FAILED"
    assert payload["sheet"]["manifest_id"] is None
    assert payload["matched_manifest"] is None
    assert payload["sheet"]["parsed"]["items"] == []
    assert any("OCR 识别失败" in warning for warning in payload["warnings"])

    file_response = client.get(
        f"{ACCEPTANCE_URL}/{payload['sheet']['sheet_id']}/file",
        headers=auth_headers,
    )
    assert file_response.status_code == 200
    assert file_response.data == PNG_BYTES


def test_duplicate_upload_is_rejected(client, auth_headers, monkeypatch):
    _patch_ocr(monkeypatch)
    first = _upload_acceptance_sheet(client, auth_headers)
    assert first.status_code == 201, first.get_json()

    duplicate = _upload_acceptance_sheet(client, auth_headers)

    assert duplicate.status_code == 409
    assert duplicate.get_json()["error"] == "duplicate_acceptance_sheet"
    assert duplicate.get_json()["sheet_id"] == first.get_json()["sheet"]["sheet_id"]


def test_non_image_upload_is_rejected(client, auth_headers):
    response = _upload_acceptance_sheet(client, auth_headers, content=b"not an image")

    assert response.status_code == 415
    assert response.get_json()["error"] == "unsupported_file_type"


def test_upload_requires_a_valid_warehouse_id(client, auth_headers):
    response = client.post(
        ACCEPTANCE_URL,
        data={"file": (BytesIO(PNG_BYTES), "sheet.png")},
        content_type="multipart/form-data",
        headers=auth_headers,
    )

    assert response.status_code == 400
    assert response.get_json()["error"] == "invalid_warehouse_id"


def test_list_detail_and_file_download(client, auth_headers, monkeypatch):
    _patch_ocr(monkeypatch)
    created = _upload_acceptance_sheet(client, auth_headers)
    assert created.status_code == 201, created.get_json()
    sheet_id = created.get_json()["sheet"]["sheet_id"]

    listing = client.get(
        ACCEPTANCE_URL,
        query_string={"warehouse_id": 1, "limit": 10, "offset": 0},
        headers=auth_headers,
    )
    assert listing.status_code == 200, listing.get_json()
    body = listing.get_json()
    assert body["total"] >= 1
    listed = next(item for item in body["sheets"] if item["sheet_id"] == sheet_id)
    assert listed["item_count"] == 1
    assert "parsed" not in listed

    detail = client.get(f"{ACCEPTANCE_URL}/{sheet_id}", headers=auth_headers)
    assert detail.status_code == 200, detail.get_json()
    sheet = detail.get_json()["sheet"]
    assert sheet["sheet_id"] == sheet_id
    assert sheet["parsed"]["fields"]["delivery_note_no"] == "0929501"

    download = client.get(f"{ACCEPTANCE_URL}/{sheet_id}/file", headers=auth_headers)
    assert download.status_code == 200
    assert download.data == PNG_BYTES
    assert download.headers["Content-Type"] == "image/png"

    missing = client.get(
        f"{ACCEPTANCE_URL}/{uuid.uuid4()}",
        headers=auth_headers,
    )
    assert missing.status_code == 404
    assert missing.get_json()["error"] == "acceptance_sheet_not_found"


def test_explicit_manifest_id_skips_delivery_note_matching(
    client,
    auth_headers,
    monkeypatch,
):
    _patch_ocr(monkeypatch, lines=["到货验收单", "供应商：测试船舶配件有限公司"])
    manifest = _create_manifest(client, auth_headers)

    response = _upload_acceptance_sheet(
        client,
        auth_headers,
        manifest_id=manifest["manifest_id"],
    )

    assert response.status_code == 201, response.get_json()
    payload = response.get_json()
    assert payload["sheet"]["delivery_note_no"] is None
    assert payload["sheet"]["manifest_id"] == manifest["manifest_id"]
    assert payload["matched_manifest"]["manifest_id"] == manifest["manifest_id"]


def test_cross_warehouse_lookup_is_not_found(client, auth_headers, monkeypatch):
    _patch_ocr(monkeypatch)
    created = _upload_acceptance_sheet(client, auth_headers, warehouse_id="2")
    assert created.status_code == 201, created.get_json()
    sheet_id = created.get_json()["sheet"]["sheet_id"]

    warehouse_one_receiver = _create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )

    detail = client.get(f"{ACCEPTANCE_URL}/{sheet_id}", headers=warehouse_one_receiver)
    assert detail.status_code == 404
    assert detail.get_json()["error"] == "acceptance_sheet_not_found"

    download = client.get(
        f"{ACCEPTANCE_URL}/{sheet_id}/file",
        headers=warehouse_one_receiver,
    )
    assert download.status_code == 404

    listing = client.get(
        ACCEPTANCE_URL,
        query_string={"warehouse_id": 2},
        headers=warehouse_one_receiver,
    )
    assert listing.status_code == 403

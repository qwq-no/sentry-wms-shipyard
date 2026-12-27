"""B163: whole-label photos bind once to receiving events; OCR stays advisory."""

from __future__ import annotations

import hashlib
import uuid
from io import BytesIO

import pytest
from PIL import Image

from services.shipyard.errors import OcrProviderError, OcrUnavailableError
from services.shipyard.label_ocr import LabelOcrResult
from tests.shipyard import test_prewarehouse_drawing_counting as drawing
from tests.shipyard.helpers import BROKEN_PNG_BYTES, PNG_BYTES


BASE_URL = drawing.BASE_URL
SESSIONS_URL = drawing.SESSIONS_URL
PHOTOS_URL = f"{BASE_URL}/label-photos"
OBJECTS_URL = "/api/shipyard/prewarehouse/in-stock-objects"
PHOTO_TABLE = "shipyard_prewarehouse_drawing_count_event_label_photos"
OLD_PHOTO_TABLE = "shipyard_prewarehouse_drawing_label_photos"

RECOGNITION_KEYS = {
    "drawing_no",
    "ship_no",
    "pallet_no",
    "pallet_description",
    "label_quantity",
}
PHOTO_METADATA_KEYS = {
    "photo_id",
    "file_name",
    "content_type",
    "file_size",
    "created_at",
}
UPLOAD_PHOTO_KEYS = {
    "photo_id",
    "session_id",
    "event_id",
    "file_name",
    "content_type",
    "file_size",
    "sha256",
    "uploaded_by",
    "created_at",
}


def _encoded_image(fmt: str) -> bytes:
    payload = BytesIO()
    Image.new("RGB", (24, 18), (32, 96, 160)).save(payload, format=fmt)
    return payload.getvalue()


def _upload(
    client,
    headers,
    session_id,
    content=PNG_BYTES,
    *,
    name="整张吊牌.png",
):
    return client.post(
        f"{SESSIONS_URL}/{session_id}/label-photos",
        data={"file": (BytesIO(content), name)},
        content_type="multipart/form-data",
        headers=headers,
    )


def _upload_ok(
    client, headers, session_id, content=PNG_BYTES, *, name="整张吊牌.png"
):
    response = _upload(client, headers, session_id, content, name=name)
    assert response.status_code == 201, response.get_json()
    return response.get_json()


def _download(client, headers, photo_id):
    return client.get(f"{PHOTOS_URL}/{photo_id}", headers=headers)


def _stub_ocr(monkeypatch, fields=None, *, error=None, calls=None):
    def fake(content):
        if calls is not None:
            calls.append(content)
        if error is not None:
            raise error
        return LabelOcrResult(
            provider="fixed-test-provider",
            raw_text="",
            raw_lines=[],
            fields=dict(fields or {}),
            confidence=None,
        )

    monkeypatch.setattr("services.shipyard.label_ocr.recognize_label_image", fake)
    return fake


def _ocr_fields(**overrides):
    fields = {
        "production_drawing_no": "D-OCR-163",
        "ship_no": "H-OCR-163",
        "installation_pallet_no": "P-OCR-163",
        "installation_pallet_name": "OCR托盘描述",
        "label_quantity": "17",
    }
    fields.update(overrides)
    return fields


def _photo_row(photo_id):
    return drawing._sql_one(
        f"""
        SELECT warehouse_id, session_id::text, event_id::text, file_name,
               content_type, file_size, file_sha256, file_bytes, uploaded_by,
               created_at
          FROM {PHOTO_TABLE}
         WHERE photo_id = %s
        """,  # noqa: S608
        (photo_id,),
    )


def _add_ids(payload, photo_ids):
    value = list(photo_ids) if isinstance(photo_ids, (list, tuple)) else photo_ids
    return {**payload, "label_photo_ids": value}


def _in_stock(client, headers):
    response = client.get(
        OBJECTS_URL, query_string={"warehouse_id": 1}, headers=headers
    )
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _single_pallet_rows(note="DN-PHOTO-1", ship="H-P", pallet="P-1"):
    return [
        drawing._row(
            送货单号=note,
            ship_no=ship,
            托盘号=pallet,
            托盘描述="规格甲",
            图号="D-PHOTO",
            物资名称="拍物资甲",
            到货数量=3,
        ),
        drawing._row(
            送货单号=note,
            ship_no=ship,
            托盘号=pallet,
            托盘描述="规格乙",
            图号="D-PHOTO-2",
            物资名称="拍物资乙",
            到货数量=2,
        ),
    ]


def test_upload_preserves_original_bytes_and_returns_ocr_candidates(
    client, auth_headers, monkeypatch
):
    drawing._import_rows(
        client,
        auth_headers,
        _single_pallet_rows("DN-PHOTO-UPLOAD"),
        filename="B163-photo-upload.xlsx",
    )
    session_id = drawing._open_ok(client, auth_headers, "DN-PHOTO-UPLOAD")["session"][
        "session_id"
    ]
    calls = []
    _stub_ocr(monkeypatch, _ocr_fields(), calls=calls)
    uploaded = _upload_ok(client, auth_headers, session_id)
    assert set(uploaded) == {"photo", "recognition"}
    photo = uploaded["photo"]
    assert set(photo) == UPLOAD_PHOTO_KEYS
    assert photo["session_id"] == session_id
    assert photo["event_id"] is None
    assert photo["file_name"] == "整张吊牌.png"
    assert photo["content_type"] == "image/png"
    assert photo["file_size"] == len(PNG_BYTES)
    assert photo["sha256"] == hashlib.sha256(PNG_BYTES).hexdigest()
    assert photo["uploaded_by"] == "admin"
    assert uploaded["recognition"] == {
        "status": "OK",
        "fields": {
            "drawing_no": "D-OCR-163",
            "ship_no": "H-OCR-163",
            "pallet_no": "P-OCR-163",
            "pallet_description": "OCR托盘描述",
            "label_quantity": "17",
        },
    }
    assert set(uploaded["recognition"]["fields"]) == RECOGNITION_KEYS
    assert calls == [PNG_BYTES]

    row = _photo_row(photo["photo_id"])
    assert row[:6] == (
        1,
        session_id,
        None,
        "整张吊牌.png",
        "image/png",
        len(PNG_BYTES),
    )
    assert row[6] == hashlib.sha256(PNG_BYTES).hexdigest()
    assert bytes(row[7]) == PNG_BYTES
    assert row[8] == "admin" and row[9] is not None
    assert drawing._count(PHOTO_TABLE) == 1
    assert drawing._count(OLD_PHOTO_TABLE) == 0
    assert drawing._count("shipyard_prewarehouse_drawing_count_records") == 0
    assert drawing._count("shipyard_prewarehouse_drawing_count_lines") == 0
    assert drawing._count("shipyard_photos") == 0
    assert drawing._count("shipyard_label_recognitions") == 0
    assert _in_stock(client, auth_headers)["total"] == 0

    downloaded = _download(client, auth_headers, photo["photo_id"])
    assert downloaded.status_code == 200
    assert downloaded.data == PNG_BYTES and downloaded.mimetype == "image/png"


def test_ocr_unavailable_provider_failure_and_unreadable_keep_the_photo(
    client, auth_headers, monkeypatch
):
    drawing._import_rows(
        client,
        auth_headers,
        _single_pallet_rows("DN-PHOTO-OCR"),
        filename="B163-photo-ocr.xlsx",
    )
    session_id = drawing._open_ok(client, auth_headers, "DN-PHOTO-OCR")["session"][
        "session_id"
    ]
    null_fields = {key: None for key in RECOGNITION_KEYS}
    calls = []
    _stub_ocr(
        monkeypatch,
        error=OcrUnavailableError("B163 synthetic unavailable"),
        calls=calls,
    )
    failed = _upload_ok(client, auth_headers, session_id)
    assert failed["recognition"] == {"status": "FAILED", "fields": null_fields}
    _stub_ocr(
        monkeypatch,
        error=OcrProviderError("B163 synthetic provider failure"),
        calls=calls,
    )
    provider_failed = _upload_ok(client, auth_headers, session_id)
    assert provider_failed["recognition"] == {
        "status": "FAILED",
        "fields": null_fields,
    }
    _stub_ocr(monkeypatch, {"material_code": "NOT-A-REQUESTED-FIELD"}, calls=calls)
    jpeg = _encoded_image("JPEG")
    unreadable = _upload_ok(
        client, auth_headers, session_id, jpeg, name="no-label-fields.jpg"
    )
    assert unreadable["recognition"] == {
        "status": "UNREADABLE",
        "fields": null_fields,
    }
    webp = _encoded_image("WEBP")
    _stub_ocr(
        monkeypatch,
        _ocr_fields(qr_payload="乱码-not-used-as-an-identity"),
        calls=calls,
    )
    printed_only = _upload_ok(
        client, auth_headers, session_id, webp, name="printed-only.webp"
    )
    assert printed_only["recognition"]["status"] == "OK"
    assert printed_only["recognition"]["fields"]["pallet_no"] == "P-OCR-163"
    assert "qr_payload" not in printed_only["recognition"]["fields"]
    assert drawing._count(PHOTO_TABLE) == 4
    assert all(_photo_row(item["photo"]["photo_id"])[2] is None for item in (
        failed,
        provider_failed,
        unreadable,
        printed_only,
    ))
    assert calls[:2] == [PNG_BYTES, PNG_BYTES]

    # OCR failure/unreadable never blocks the operator from recording by an
    # explicit object/spec allocation; the saved photos remain usable.
    registered = drawing._register(
        client,
        auth_headers,
        session_id,
        _add_ids(
            drawing._pallet_payload(
                "P-1", "1", ship="H-P", material_spec="规格甲"
            ),
            [unreadable["photo"]["photo_id"]],
        ),
    )
    assert registered.status_code == 201, registered.get_json()
    registration = registered.get_json()["registration"]
    assert [item["photo_id"] for item in registration["label_photos"]] == [
        unreadable["photo"]["photo_id"]
    ]
    assert _photo_row(unreadable["photo"]["photo_id"])[2] == registration["event_id"]
    assert _photo_row(printed_only["photo"]["photo_id"])[2] is None


def test_upload_rejects_bad_files_without_rows_or_ocr_calls(
    client, auth_headers, monkeypatch
):
    drawing._import_rows(
        client,
        auth_headers,
        _single_pallet_rows("DN-PHOTO-BAD"),
        filename="B163-photo-badfile.xlsx",
    )
    session_id = drawing._open_ok(client, auth_headers, "DN-PHOTO-BAD")["session"][
        "session_id"
    ]
    calls = []
    _stub_ocr(monkeypatch, _ocr_fields(), calls=calls)
    url = f"{SESSIONS_URL}/{session_id}/label-photos"
    json_response = client.post(url, json={}, headers=auth_headers)
    assert json_response.status_code == 415
    assert json_response.get_json()["error"] == "unsupported_media_type"
    no_file = client.post(
        url, data={}, content_type="multipart/form-data", headers=auth_headers
    )
    assert no_file.status_code == 400
    assert no_file.get_json()["error"] == "file_required"
    for content in (b"", BROKEN_PNG_BYTES, b"not an image"):
        bad = _upload(client, auth_headers, session_id, content, name="bad.png")
        assert bad.status_code == 415, (content, bad.get_json())
        assert bad.get_json()["error"] == "unsupported_file_type"

    import routes.shipyard.prewarehouse as prewarehouse_routes

    def too_large(*args, **kwargs):
        raise prewarehouse_routes.UploadTooLargeError("上传文件超过大小限制")

    monkeypatch.setattr(prewarehouse_routes, "read_upload_bytes", too_large)
    large = _upload(client, auth_headers, session_id)
    assert large.status_code == 413
    assert large.get_json()["error"] == "file_too_large"
    assert calls == []
    assert drawing._count(PHOTO_TABLE) == 0


def test_registration_binds_multiple_photos_to_one_event_and_all_receipts(
    client, auth_headers, monkeypatch
):
    drawing._import_rows(
        client,
        auth_headers,
        _single_pallet_rows("DN-PHOTO-BIND", ship="H-P", pallet="P-BIND"),
        filename="B163-photo-bind.xlsx",
    )
    session_id = drawing._open_ok(client, auth_headers, "DN-PHOTO-BIND")["session"][
        "session_id"
    ]
    _stub_ocr(monkeypatch, _ocr_fields())
    first = _upload_ok(client, auth_headers, session_id, PNG_BYTES)["photo"]
    second = _upload_ok(
        client, auth_headers, session_id, _encoded_image("JPEG"), name="补拍.jpeg"
    )["photo"]
    assert _in_stock(client, auth_headers)["total"] == 0

    response = drawing._register(
        client,
        auth_headers,
        session_id,
        {
            "entry_mode": "PALLET",
            "ship_no": "H-P",
            "pallet_no": "P-BIND",
            "reported_quantity": "5",
            "allocations": [
                drawing._allocation(
                    "PALLET",
                    "3",
                    pallet_no="P-BIND",
                    material_spec="规格甲",
                    location="LOC-PHOTO-1",
                ),
                drawing._allocation(
                    "PALLET",
                    "2",
                    pallet_no="P-BIND",
                    material_spec="规格乙",
                    location="LOC-PHOTO-2",
                ),
            ],
            "label_photo_ids": [second["photo_id"], first["photo_id"]],
        },
    )
    assert response.status_code == 201, response.get_json()
    body = response.get_json()
    registration = body["registration"]
    event_id = registration["event_id"]
    assert registration["reported_quantity"] == "5.0000"
    assert len(registration["allocations"]) == 2
    assert {item["photo_id"] for item in registration["label_photos"]} == {
        first["photo_id"],
        second["photo_id"],
    }
    for item in registration["label_photos"]:
        assert set(item) == PHOTO_METADATA_KEYS
    assert _photo_row(first["photo_id"])[2] == event_id
    assert _photo_row(second["photo_id"])[2] == event_id
    detail = drawing._detail(client, auth_headers, session_id)
    assert detail["registrations"][0]["label_photos"] == registration["label_photos"]

    objects = _in_stock(client, auth_headers)
    assert objects["total"] == 1
    obj = objects["objects"][0]
    assert len(obj["specifications"]) == 2
    for spec in obj["specifications"]:
        assert len(spec["receipts"]) == 1
        assert {
            item["photo_id"] for item in spec["receipts"][0]["label_photos"]
        } == {first["photo_id"], second["photo_id"]}
    for item in (first, second):
        downloaded = _download(client, auth_headers, item["photo_id"])
        assert downloaded.status_code == 200
        expected = PNG_BYTES if item is first else _encoded_image("JPEG")
        assert downloaded.data == expected
    assert drawing._count(OLD_PHOTO_TABLE) == 0
    assert drawing._count("shipyard_prewarehouse_drawing_count_records") == 0
    assert drawing._count("shipyard_prewarehouse_drawing_count_lines") == 0


def test_bad_wrong_session_foreign_and_already_bound_photos_roll_back_everything(
    client, auth_headers, monkeypatch
):
    drawing._import_rows(
        client,
        auth_headers,
        _single_pallet_rows("DN-PHOTO-VALID", pallet="P-VALID"),
        filename="B163-photo-valid.xlsx",
    )
    drawing._import_rows(
        client,
        auth_headers,
        _single_pallet_rows("DN-PHOTO-OTHER", pallet="P-OTHER"),
        filename="B163-photo-other.xlsx",
    )
    drawing._import_rows(
        client,
        auth_headers,
        _single_pallet_rows("DN-PHOTO-WH2", ship="H-WH2", pallet="P-WH2"),
        filename="B163-photo-wh2.xlsx",
        warehouse_id=2,
    )
    valid_session = drawing._open_ok(client, auth_headers, "DN-PHOTO-VALID")["session"][
        "session_id"
    ]
    other_session = drawing._open_ok(client, auth_headers, "DN-PHOTO-OTHER")["session"][
        "session_id"
    ]
    foreign = drawing._open(
        client, auth_headers, "DN-PHOTO-WH2", warehouse_id=2
    )
    assert foreign.status_code == 201, foreign.get_json()
    foreign_session = foreign.get_json()["session"]["session_id"]
    _stub_ocr(monkeypatch, _ocr_fields())

    valid = _upload_ok(client, auth_headers, valid_session)["photo"]
    other = _upload_ok(client, auth_headers, other_session)["photo"]
    foreign_photo = _upload_ok(client, auth_headers, foreign_session)["photo"]
    payload = drawing._pallet_payload(
        "P-VALID", "1", ship="H-P", material_spec="规格甲"
    )
    invalid_cases = [
        (_add_ids(payload, "not-a-list"), "INVALID_LABEL_PHOTO_IDS"),
        (_add_ids(payload, [123]), "INVALID_LABEL_PHOTO_ID"),
        (_add_ids(payload, ["not-a-uuid"]), "INVALID_LABEL_PHOTO_ID"),
        (_add_ids(payload, [str(uuid.uuid4())]), "LABEL_PHOTO_NOT_USABLE"),
        (_add_ids(payload, [other["photo_id"]]), "LABEL_PHOTO_NOT_USABLE"),
        (_add_ids(payload, [foreign_photo["photo_id"]]), "LABEL_PHOTO_NOT_USABLE"),
        (
            _add_ids(payload, [valid["photo_id"], valid["photo_id"]]),
            "DUPLICATE_LABEL_PHOTO_ID",
        ),
        (
            _add_ids(payload, [valid["photo_id"], other["photo_id"]]),
            "LABEL_PHOTO_NOT_USABLE",
        ),
    ]
    for bad_payload, diagnostic_code in invalid_cases:
        response = drawing._register(client, auth_headers, valid_session, bad_payload)
        assert response.status_code == 422, (diagnostic_code, response.get_json())
        body = response.get_json()
        assert body["error"] == "prewarehouse_drawing_count_registration_invalid"
        assert diagnostic_code in {item["code"] for item in body["diagnostics"]}, body
        assert drawing._count("shipyard_prewarehouse_drawing_count_events") == 0
        assert drawing._count("shipyard_prewarehouse_drawing_count_receipts") == 0
        assert drawing._count("shipyard_prewarehouse_drawing_count_receipt_sources") == 0
        assert _photo_row(valid["photo_id"])[2] is None
        assert _photo_row(other["photo_id"])[2] is None
        assert _photo_row(foreign_photo["photo_id"])[2] is None

    registered = drawing._register(
        client,
        auth_headers,
        valid_session,
        _add_ids(payload, [valid["photo_id"]]),
    )
    assert registered.status_code == 201, registered.get_json()
    event_id = registered.get_json()["registration"]["event_id"]
    assert _photo_row(valid["photo_id"])[2] == event_id

    candidate = _upload_ok(client, auth_headers, valid_session)["photo"]
    second_bucket = drawing._pallet_payload(
        "P-VALID", "1", ship="H-P", material_spec="规格乙"
    )
    refused = drawing._register(
        client,
        auth_headers,
        valid_session,
        _add_ids(second_bucket, [candidate["photo_id"], valid["photo_id"]]),
    )
    assert refused.status_code == 422, refused.get_json()
    assert "LABEL_PHOTO_ALREADY_BOUND" in {
        item["code"] for item in refused.get_json()["diagnostics"]
    }
    assert drawing._count("shipyard_prewarehouse_drawing_count_events") == 1
    assert drawing._count("shipyard_prewarehouse_drawing_count_receipts") == 1
    assert _photo_row(valid["photo_id"])[2] == event_id
    assert _photo_row(candidate["photo_id"])[2] is None

    late = _upload_ok(client, auth_headers, valid_session)["photo"]
    closed = drawing._close(client, auth_headers, valid_session)
    assert closed.status_code == 200, closed.get_json()
    after_close = drawing._register(
        client,
        auth_headers,
        valid_session,
        _add_ids(second_bucket, [late["photo_id"]]),
    )
    assert after_close.status_code == 409
    assert after_close.get_json()["error"] == (
        "prewarehouse_drawing_count_session_closed"
    )
    assert _photo_row(late["photo_id"])[2] is None
    assert _photo_row(candidate["photo_id"])[2] is None
    upload_closed = _upload(client, auth_headers, valid_session)
    assert upload_closed.status_code == 409
    assert upload_closed.get_json()["error"] == (
        "prewarehouse_drawing_count_session_closed"
    )
    assert drawing._count("shipyard_prewarehouse_drawing_count_events") == 1


def test_registration_audit_failure_rolls_back_event_receipts_sources_and_photo(
    client, auth_headers, monkeypatch
):
    drawing._import_rows(
        client,
        auth_headers,
        _single_pallet_rows("DN-PHOTO-AUDIT"),
        filename="B163-photo-audit.xlsx",
    )
    session_id = drawing._open_ok(client, auth_headers, "DN-PHOTO-AUDIT")["session"][
        "session_id"
    ]
    _stub_ocr(monkeypatch, _ocr_fields())
    photo = _upload_ok(client, auth_headers, session_id)["photo"]
    assert _photo_row(photo["photo_id"])[2] is None

    import services.shipyard.prewarehouse_drawing_count_service as service

    def fail_audit(*args, **kwargs):
        raise RuntimeError("B163 synthetic audit failure")

    monkeypatch.setattr(service, "write_audit_log", fail_audit)
    with pytest.raises(RuntimeError, match="B163 synthetic audit failure"):
        drawing._register(
            client,
            auth_headers,
            session_id,
            _add_ids(
                drawing._pallet_payload(
                    "P-1", "1", ship="H-P", material_spec="规格甲"
                ),
                [photo["photo_id"]],
            ),
        )
    assert drawing._count("shipyard_prewarehouse_drawing_count_events") == 0
    assert drawing._count("shipyard_prewarehouse_drawing_count_receipts") == 0
    assert drawing._count("shipyard_prewarehouse_drawing_count_receipt_sources") == 0
    assert _photo_row(photo["photo_id"])[2] is None
    detail = drawing._detail(client, auth_headers, session_id)
    assert detail["registrations"] == []
    assert detail["session"]["status"] == "OPEN"


def test_upload_and_photo_read_permissions_warehouse_scope_and_unknowns(
    client, auth_headers, app, monkeypatch
):
    drawing._import_rows(
        client,
        auth_headers,
        _single_pallet_rows("DN-PHOTO-PERM"),
        filename="B163-photo-perm.xlsx",
    )
    opened = drawing._open_ok(client, auth_headers, "DN-PHOTO-PERM")
    session_id = opened["session"]["session_id"]
    _stub_ocr(monkeypatch, _ocr_fields())
    manager = drawing._create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    receiver = drawing._create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    viewer = drawing._create_role_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    wrong_role = drawing._create_role_user(
        client,
        auth_headers,
        role="USER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    no_page = drawing._create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=[],
        warehouse_ids=[1],
    )
    scoped_other = drawing._create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=["inbound"],
        warehouse_ids=[2],
    )
    by_manager = _upload_ok(client, manager, session_id, name="manager.png")["photo"]
    by_receiver = _upload_ok(client, receiver, session_id, name="receiver.png")["photo"]
    assert by_manager["uploaded_by"] != "admin"
    assert by_receiver["uploaded_by"] != "admin"

    for denied_headers in (viewer, wrong_role, no_page):
        denied = _upload(client, denied_headers, session_id)
        assert denied.status_code == 403, denied.get_json()
    assert _upload(client, viewer, session_id).get_json()["error"] == "role_forbidden"
    assert _upload(client, wrong_role, session_id).get_json()["error"] == "role_forbidden"
    assert (
        _upload(client, no_page, session_id).get_json()["error"]
        == "Permission denied"
    )
    denied_scope = _upload(client, scoped_other, session_id)
    assert denied_scope.status_code == 403
    assert denied_scope.get_json() == {"error": "Access denied for this warehouse"}

    missing = str(uuid.uuid4())
    admin_missing = _upload(client, auth_headers, missing)
    assert admin_missing.status_code == 404
    assert admin_missing.get_json()["error"] == (
        "prewarehouse_drawing_count_session_not_found"
    )
    scoped_missing = _upload(client, scoped_other, missing)
    assert scoped_missing.status_code == 403
    assert scoped_missing.get_json() == {"error": "Access denied for this warehouse"}
    anonymous = app.test_client().post(
        f"{SESSIONS_URL}/{session_id}/label-photos",
        data={"file": (BytesIO(PNG_BYTES), "anonymous.png")},
        content_type="multipart/form-data",
    )
    assert anonymous.status_code == 401

    registered = drawing._register(
        client,
        auth_headers,
        session_id,
        _add_ids(
            drawing._pallet_payload(
                "P-1", "1", ship="H-P", material_spec="规格甲"
            ),
            [by_manager["photo_id"]],
        ),
    )
    assert registered.status_code == 201, registered.get_json()
    photo_url = f"{PHOTOS_URL}/{by_manager['photo_id']}"
    for allowed in (auth_headers, manager, receiver, viewer, wrong_role):
        downloaded = client.get(photo_url, headers=allowed)
        assert downloaded.status_code == 200, downloaded.get_json()
        assert downloaded.mimetype == "image/png" and downloaded.data == PNG_BYTES
    for denied_headers in (no_page, scoped_other):
        denied = client.get(photo_url, headers=denied_headers)
        assert denied.status_code == 403, denied.get_json()
    assert client.get(photo_url, headers=scoped_other).get_json() == {
        "error": "Access denied for this warehouse"
    }
    assert client.get(photo_url, headers=no_page).get_json()["error"] == (
        "Permission denied"
    )
    admin_unknown = _download(client, auth_headers, uuid.uuid4())
    assert admin_unknown.status_code == 404, admin_unknown.get_json()
    assert admin_unknown.get_json()["error"] == (
        "prewarehouse_drawing_label_photo_not_found"
    )
    scoped_unknown = _download(client, scoped_other, uuid.uuid4())
    assert scoped_unknown.status_code == 403
    assert scoped_unknown.get_json() == {"error": "Access denied for this warehouse"}
    assert app.test_client().get(photo_url).status_code == 401

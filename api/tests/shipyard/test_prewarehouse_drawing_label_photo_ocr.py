"""B154: whole-label photos, OCR candidates, binding and authorized reads."""

from __future__ import annotations

import hashlib
import os
import uuid
from io import BytesIO

import psycopg2
import pytest
from PIL import Image

from services.shipyard.errors import OcrProviderError, OcrUnavailableError
from services.shipyard.label_ocr import LabelOcrResult
from tests.shipyard import test_prewarehouse_drawing_counting as drawing
from tests.shipyard.helpers import BROKEN_PNG_BYTES, PNG_BYTES


BASE_URL = drawing.BASE_URL
SESSIONS_URL = drawing.SESSIONS_URL
PHOTOS_URL = f"{BASE_URL}/label-photos"
IN_STOCK_URL = "/api/shipyard/prewarehouse/in-stock-objects"
MIGRATION_121 = drawing.MIGRATION_121
PHOTO_TABLE = "shipyard_prewarehouse_drawing_label_photos"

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
    "record_id",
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


def _upload_ok(client, headers, session_id, content=PNG_BYTES, *, name="整张吊牌.png"):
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
        "production_drawing_no": "D-OCR-154",
        "ship_no": "H-OCR-154",
        "installation_pallet_no": "P-OCR-154",
        "installation_pallet_name": "OCR托盘描述",
        "label_quantity": "17",
    }
    fields.update(overrides)
    return fields


def _photo_row(photo_id):
    return drawing._sql_one(
        """
        SELECT warehouse_id, session_id::text, record_id::text, file_name,
               content_type, file_size, file_sha256, file_bytes, uploaded_by,
               created_at
          FROM shipyard_prewarehouse_drawing_label_photos
         WHERE photo_id = %s
        """,
        (photo_id,),
    )


def _table_digests():
    tables = (
        "shipyard_photos",
        "shipyard_label_recognitions",
        "shipyard_prewarehouse_count_sessions",
        "shipyard_prewarehouse_count_records",
        "shipyard_prewarehouse_count_lines",
        "shipyard_prewarehouse_receipts",
        "shipyard_prewarehouse_items",
        "shipyard_prewarehouse_pools",
        "shipyard_prewarehouse_pool_lines",
        "shipyard_prewarehouse_exceptions",
        "inventory",
    )
    return {
        table: drawing._sql_one(
            f"SELECT COUNT(*), md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) "  # noqa: S608
            f"FROM {table} t"
        )
        for table in tables
    }


def _add_ids(payload, photo_ids):
    value = list(photo_ids) if isinstance(photo_ids, (list, tuple)) else photo_ids
    return {**payload, "label_photo_ids": value}


def _rows_for_note(note, suffix):
    rows = [dict(row) for row in drawing._group_rows(note=note)]
    for row in rows:
        pallet_no = row["托盘号"]
        if pallet_no not in (None, "", "/", "／"):
            row["托盘号"] = f"{pallet_no}-{suffix}"
    return rows


def _in_stock(client, headers, object_id=None):
    url = IN_STOCK_URL if object_id is None else f"{IN_STOCK_URL}/{object_id}"
    response = client.get(url, query_string={"warehouse_id": 1}, headers=headers)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def test_migration_121_is_repeatable_and_has_expected_schema():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    sql = MIGRATION_121.read_text(encoding="utf-8")
    try:
        cursor = connection.cursor()
        cursor.execute(sql)
        cursor.execute(sql)
        cursor.execute(
            """
            SELECT column_name, data_type, character_maximum_length, is_nullable
              FROM information_schema.columns
             WHERE table_schema = 'public'
               AND table_name = %s
            """,
            (PHOTO_TABLE,),
        )
        columns = {
            name: (dtype, length, nullable)
            for name, dtype, length, nullable in cursor.fetchall()
        }
        assert set(columns) == {
            "photo_id",
            "warehouse_id",
            "session_id",
            "record_id",
            "file_name",
            "content_type",
            "file_size",
            "file_sha256",
            "file_bytes",
            "uploaded_by",
            "created_at",
        }
        assert columns["file_sha256"] == ("character", 64, "NO")
        assert columns["file_size"] == ("bigint", None, "NO")
        assert columns["file_bytes"] == ("bytea", None, "NO")
        assert columns["record_id"] == ("uuid", None, "YES")

        cursor.execute(
            """
            SELECT conname
              FROM pg_constraint
             WHERE conrelid = %s::regclass
            """,
            (PHOTO_TABLE,),
        )
        constraints = {row[0] for row in cursor.fetchall()}
        assert {
            "ck_shipyard_prewarehouse_drawing_label_photo_content_type",
            "ck_shipyard_prewarehouse_drawing_label_photo_file_size",
            "ck_shipyard_prewarehouse_drawing_label_photo_file_sha256",
            "fk_shipyard_prewarehouse_drawing_label_photo_session_wh",
            "fk_shipyard_prewarehouse_drawing_label_photo_record_session",
        } <= constraints

        cursor.execute(
            """
            SELECT indexname
              FROM pg_indexes
             WHERE schemaname = 'public'
               AND tablename IN (
                   %s,
                   'shipyard_prewarehouse_drawing_count_records',
                   'shipyard_prewarehouse_drawing_count_sessions'
               )
            """,
            (PHOTO_TABLE,),
        )
        indexes = {row[0] for row in cursor.fetchall()}
        assert {
            "ix_shipyard_prewarehouse_drawing_label_photo_session",
            "ix_shipyard_prewarehouse_drawing_label_photo_record",
            "uq_shipyard_prewarehouse_drawing_count_record_session_identity",
            "uq_shipyard_prewarehouse_drawing_count_session_wh_identity",
        } <= indexes
        cursor.close()
    finally:
        connection.close()


def test_upload_preserves_original_bytes_and_returns_mapped_ocr_candidates(
    client, auth_headers, monkeypatch
):
    drawing._import_rows(
        client,
        auth_headers,
        drawing._group_rows(note="DN-154-UPLOAD"),
        filename="B154-upload.xlsx",
    )
    opened = drawing._open_ok(client, auth_headers, "DN-154-UPLOAD")
    session_id = opened["session"]["session_id"]
    calls = []
    _stub_ocr(monkeypatch, _ocr_fields(), calls=calls)

    response = _upload(
        client,
        auth_headers,
        session_id,
        PNG_BYTES,
        name="../现场/整张 吊牌.png",
    )
    assert response.status_code == 201, response.get_json()
    body = response.get_json()
    assert set(body) == {"photo", "recognition"}
    photo = body["photo"]
    assert set(photo) == UPLOAD_PHOTO_KEYS
    assert photo["photo_id"] != ""
    assert photo["session_id"] == session_id
    assert photo["record_id"] is None
    assert photo["file_name"] == "整张 吊牌.png"
    assert photo["content_type"] == "image/png"
    assert photo["file_size"] == len(PNG_BYTES)
    assert photo["sha256"] == hashlib.sha256(PNG_BYTES).hexdigest()
    assert photo["uploaded_by"] == "admin"
    assert photo["created_at"] is not None
    assert body["recognition"] == {
        "status": "OK",
        "fields": {
            "drawing_no": "D-OCR-154",
            "ship_no": "H-OCR-154",
            "pallet_no": "P-OCR-154",
            "pallet_description": "OCR托盘描述",
            "label_quantity": "17",
        },
    }
    assert set(body["recognition"]["fields"]) == RECOGNITION_KEYS
    assert calls == [PNG_BYTES]

    row = _photo_row(photo["photo_id"])
    assert row[:6] == (
        1,
        session_id,
        None,
        "整张 吊牌.png",
        "image/png",
        len(PNG_BYTES),
    )
    assert row[6] == hashlib.sha256(PNG_BYTES).hexdigest()
    assert bytes(row[7]) == PNG_BYTES
    assert row[8] == "admin" and row[9] is not None
    assert drawing._count("shipyard_prewarehouse_drawing_count_records") == 0
    assert drawing._count("shipyard_prewarehouse_drawing_count_lines") == 0
    assert drawing._count("shipyard_photos") == 0
    assert drawing._count("shipyard_label_recognitions") == 0

    assert len(drawing._detail(client, auth_headers, session_id)["groups"]) == 5


def test_ocr_unavailable_provider_failure_and_unreadable_keep_the_photo(
    client, auth_headers, monkeypatch
):
    drawing._import_rows(
        client,
        auth_headers,
        drawing._group_rows(note="DN-154-OCR"),
        filename="B154-ocr.xlsx",
    )
    session_id = drawing._open_ok(client, auth_headers, "DN-154-OCR")["session"][
        "session_id"
    ]
    null_fields = {key: None for key in RECOGNITION_KEYS}
    calls = []

    _stub_ocr(
        monkeypatch,
        error=OcrUnavailableError("B154 synthetic unavailable"),
        calls=calls,
    )
    failed = _upload_ok(client, auth_headers, session_id)
    assert failed["recognition"] == {"status": "FAILED", "fields": null_fields}
    assert bytes(_photo_row(failed["photo"]["photo_id"])[7]) == PNG_BYTES

    _stub_ocr(
        monkeypatch,
        error=OcrProviderError("B154 synthetic provider failure"),
        calls=calls,
    )
    provider_failed = _upload_ok(client, auth_headers, session_id)
    assert provider_failed["recognition"] == {
        "status": "FAILED",
        "fields": null_fields,
    }
    assert bytes(_photo_row(provider_failed["photo"]["photo_id"])[7]) == PNG_BYTES

    _stub_ocr(monkeypatch, {"material_code": "NOT-A-REQUESTED-FIELD"}, calls=calls)
    jpeg = _encoded_image("JPEG")
    unreadable = _upload_ok(
        client,
        auth_headers,
        session_id,
        jpeg,
        name="no-label-fields.jpg",
    )
    assert unreadable["recognition"] == {
        "status": "UNREADABLE",
        "fields": null_fields,
    }
    jpeg_row = _photo_row(unreadable["photo"]["photo_id"])
    assert jpeg_row[4] == "image/jpeg" and bytes(jpeg_row[7]) == jpeg

    # Recognition is the printed-text OCR result. An arbitrary QR-looking
    # payload never enters the mapped fields, changes status or blocks saving.
    _stub_ocr(
        monkeypatch,
        _ocr_fields(
            qr_payload="乱码-not-used-as-an-identity",
            factory_pallet_no="WRONG-FALLBACK",
        ),
        calls=calls,
    )
    webp = _encoded_image("WEBP")
    printed_only = _upload_ok(
        client,
        auth_headers,
        session_id,
        webp,
        name="qr-content-gibberish.webp",
    )
    assert printed_only["recognition"]["status"] == "OK"
    assert printed_only["recognition"]["fields"]["pallet_no"] == "P-OCR-154"
    assert "qr_payload" not in printed_only["recognition"]["fields"]
    webp_row = _photo_row(printed_only["photo"]["photo_id"])
    assert webp_row[4] == "image/webp" and bytes(webp_row[7]) == webp

    assert calls[:2] == [PNG_BYTES, PNG_BYTES]
    assert drawing._count(PHOTO_TABLE) == 4
    assert all(_photo_row(item["photo"]["photo_id"])[2] is None for item in (
        failed,
        provider_failed,
        unreadable,
        printed_only,
    ))
    assert drawing._count("shipyard_prewarehouse_drawing_count_records") == 0
    assert drawing._count("shipyard_prewarehouse_drawing_count_lines") == 0
    assert drawing._count("shipyard_photos") == 0
    assert drawing._count("shipyard_label_recognitions") == 0

    # Failed/unreadable OCR never blocks the operator from supplying the
    # quantity and drawing/business fields explicitly on the B152 registration.
    manual_registration = drawing._register(
        client,
        auth_headers,
        session_id,
        _add_ids(
            drawing._drawing_payload(quantity="23", location="B154-OCR-MANUAL"),
            [unreadable["photo"]["photo_id"]],
        ),
    )
    assert manual_registration.status_code == 201, manual_registration.get_json()
    manual = manual_registration.get_json()["registration"]
    assert [item["photo_id"] for item in manual["label_photos"]] == [
        unreadable["photo"]["photo_id"]
    ]
    assert _photo_row(unreadable["photo"]["photo_id"])[2] == manual["record_id"]
    assert _photo_row(printed_only["photo"]["photo_id"])[2] is None


def test_upload_rejects_bad_files_without_rows_or_ocr_calls(
    client, auth_headers, monkeypatch
):
    drawing._import_rows(
        client,
        auth_headers,
        drawing._group_rows(note="DN-154-BADFILE"),
        filename="B154-badfile.xlsx",
    )
    session_id = drawing._open_ok(client, auth_headers, "DN-154-BADFILE")["session"][
        "session_id"
    ]
    calls = []
    _stub_ocr(monkeypatch, _ocr_fields(), calls=calls)
    url = f"{SESSIONS_URL}/{session_id}/label-photos"

    json_response = client.post(url, json={}, headers=auth_headers)
    assert json_response.status_code == 415
    assert json_response.get_json()["error"] == "unsupported_media_type"
    no_file = client.post(url, data={}, content_type="multipart/form-data", headers=auth_headers)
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


def test_registration_binds_multiple_photos_and_both_details_download_originals(
    client, auth_headers, monkeypatch
):
    drawing._import_rows(
        client,
        auth_headers,
        drawing._group_rows(note="DN-154-BIND"),
        filename="B154-bind.xlsx",
    )
    opened = drawing._open_ok(client, auth_headers, "DN-154-BIND")
    session_id = opened["session"]["session_id"]
    _stub_ocr(monkeypatch, _ocr_fields())
    before_old = _table_digests()
    assert _in_stock(client, auth_headers)["total"] == 0

    jpeg = _encoded_image("JPEG")
    first = _upload_ok(client, auth_headers, session_id, PNG_BYTES)["photo"]
    second = _upload_ok(
        client, auth_headers, session_id, jpeg, name="补拍.jpeg"
    )["photo"]
    assert _table_digests() == before_old
    assert _in_stock(client, auth_headers)["total"] == 0

    response = drawing._register(
        client,
        auth_headers,
        session_id,
        _add_ids(
            drawing._drawing_payload(quantity="12.5", location="B154-A-01"),
            [second["photo_id"], first["photo_id"]],
        ),
    )
    assert response.status_code == 201, response.get_json()
    registered = response.get_json()
    registration = registered["registration"]
    assert set(registration) == {
        "record_id",
        "actual_quantity",
        "actual_storage_location",
        "recorded_by",
        "recorded_at",
        "label_photos",
    }
    metadata = {item["photo_id"]: item for item in registration["label_photos"]}
    assert set(metadata) == {first["photo_id"], second["photo_id"]}
    for uploaded in (first, second):
        item = metadata[uploaded["photo_id"]]
        assert set(item) == PHOTO_METADATA_KEYS
        assert item == {
            "photo_id": uploaded["photo_id"],
            "file_name": uploaded["file_name"],
            "content_type": uploaded["content_type"],
            "file_size": uploaded["file_size"],
            "created_at": uploaded["created_at"],
        }
    assert set(registration["label_photos"][0]) == PHOTO_METADATA_KEYS
    assert drawing._group(
        registered, "DRAWING", "H-A", drawing_no="D-11"
    )["registration"] == registration
    for uploaded in (first, second):
        row = _photo_row(uploaded["photo_id"])
        assert row[2] == registration["record_id"]

    detail = drawing._detail(client, auth_headers, session_id)
    assert drawing._group(
        detail, "DRAWING", "H-A", drawing_no="D-11"
    )["registration"] == registration
    object_id = f"drawing:{registration['record_id']}"
    in_stock_detail = _in_stock(client, auth_headers, object_id)
    assert in_stock_detail["registration"] == registration
    assert in_stock_detail["object"]["actual_quantity_total"] == "12.5000"
    assert in_stock_detail["object"]["item_count"] == 4

    # A second registered group without photos gets an empty array, not the
    # first group's metadata.
    manual = drawing._register(
        client, auth_headers, session_id, drawing._manual_payload(quantity="3")
    )
    assert manual.status_code == 201, manual.get_json()
    manual_registration = manual.get_json()["registration"]
    assert manual_registration["label_photos"] == []
    manual_detail = _in_stock(
        client,
        auth_headers,
        f"drawing:{manual_registration['record_id']}",
    )
    assert manual_detail["registration"]["label_photos"] == []
    assert any(
        group.get("registration", {}).get("record_id") == manual_registration["record_id"]
        and group["registration"]["label_photos"] == []
        for group in drawing._detail(client, auth_headers, session_id)["groups"]
    )

    closed = drawing._close(client, auth_headers, session_id)
    assert closed.status_code == 200, closed.get_json()
    closed_detail = drawing._detail(client, auth_headers, session_id)
    closed_registration = next(
        group["registration"]
        for group in closed_detail["groups"]
        if group.get("registration", {}).get("record_id") == registration["record_id"]
    )
    assert closed_registration == registration
    assert _in_stock(client, auth_headers, object_id)["registration"] == registration
    for uploaded, content in ((first, PNG_BYTES), (second, jpeg)):
        downloaded = _download(client, auth_headers, uploaded["photo_id"])
        assert downloaded.status_code == 200
        assert downloaded.mimetype == uploaded["content_type"]
        assert downloaded.data == content
        assert hashlib.sha256(downloaded.data).hexdigest() == uploaded["sha256"]
    assert _table_digests() == before_old

    legacy_snapshot = drawing._legacy_snapshot()
    before_list = _in_stock(client, auth_headers)
    assert before_list["total"] == 2
    assert sum(
        int(item["item_count"]) for item in before_list["objects"]
    ) == 6
    assert _in_stock(client, auth_headers, object_id)["registration"]["label_photos"] == (
        registration["label_photos"]
    )
    assert drawing._legacy_snapshot() == legacy_snapshot


def test_bad_wrong_session_duplicate_and_already_bound_photos_roll_back_whole_registration(
    client, auth_headers, monkeypatch
):
    drawing._import_rows(
        client,
        auth_headers,
        _rows_for_note("DN-154-VALID", "VALID"),
        filename="B154-valid.xlsx",
    )
    drawing._import_rows(
        client,
        auth_headers,
        _rows_for_note("DN-154-OTHER", "OTHER"),
        filename="B154-other-session.xlsx",
    )
    drawing._import_rows(
        client,
        auth_headers,
        _rows_for_note("DN-154-WH2", "WH2"),
        filename="B154-other-warehouse.xlsx",
        warehouse_id=2,
    )
    valid_session = drawing._open_ok(client, auth_headers, "DN-154-VALID")[
        "session"
    ]["session_id"]
    other_session = drawing._open_ok(client, auth_headers, "DN-154-OTHER")[
        "session"
    ]["session_id"]
    other_warehouse = drawing._open(
        client, auth_headers, "DN-154-WH2", warehouse_id=2
    )
    assert other_warehouse.status_code == 201, other_warehouse.get_json()
    other_warehouse_session = other_warehouse.get_json()["session"]["session_id"]
    _stub_ocr(monkeypatch, _ocr_fields())

    valid = _upload_ok(client, auth_headers, valid_session)["photo"]
    other = _upload_ok(client, auth_headers, other_session)["photo"]
    foreign = _upload_ok(client, auth_headers, other_warehouse_session)["photo"]
    payload = drawing._drawing_payload(quantity="9", location="B154-VALID-01")
    invalid_cases = [
        (_add_ids(payload, "not-a-list"), "INVALID_LABEL_PHOTO_IDS"),
        (_add_ids(payload, [123]), "INVALID_LABEL_PHOTO_ID"),
        (_add_ids(payload, ["not-a-uuid"]), "INVALID_LABEL_PHOTO_ID"),
        (_add_ids(payload, [str(uuid.uuid4())]), "LABEL_PHOTO_NOT_USABLE"),
        (_add_ids(payload, [other["photo_id"]]), "LABEL_PHOTO_NOT_USABLE"),
        (_add_ids(payload, [foreign["photo_id"]]), "LABEL_PHOTO_NOT_USABLE"),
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
        assert diagnostic_code in {
            item["code"] for item in body["diagnostics"]
        }, body
        assert drawing._count("shipyard_prewarehouse_drawing_count_records") == 0
        assert drawing._count("shipyard_prewarehouse_drawing_count_lines") == 0
        assert _photo_row(valid["photo_id"])[2] is None
        assert _photo_row(other["photo_id"])[2] is None
        assert _photo_row(foreign["photo_id"])[2] is None

    registered = drawing._register(
        client, auth_headers, valid_session, _add_ids(payload, [valid["photo_id"]])
    )
    assert registered.status_code == 201, registered.get_json()
    record_id = registered.get_json()["registration"]["record_id"]
    assert _photo_row(valid["photo_id"])[2] == record_id

    candidate = _upload_ok(client, auth_headers, valid_session)["photo"]
    already_bound = drawing._manual_payload(quantity="4")
    refused = drawing._register(
        client,
        auth_headers,
        valid_session,
        _add_ids(already_bound, [candidate["photo_id"], valid["photo_id"]]),
    )
    assert refused.status_code == 422, refused.get_json()
    assert refused.get_json()["error"] == "prewarehouse_drawing_count_registration_invalid"
    assert "LABEL_PHOTO_ALREADY_BOUND" in {
        item["code"] for item in refused.get_json()["diagnostics"]
    }
    assert drawing._count("shipyard_prewarehouse_drawing_count_records") == 1
    assert drawing._count("shipyard_prewarehouse_drawing_count_lines") == 4
    assert _photo_row(valid["photo_id"])[2] == record_id
    assert _photo_row(candidate["photo_id"])[2] is None

    late = _upload_ok(client, auth_headers, valid_session)["photo"]
    closed = drawing._close(client, auth_headers, valid_session)
    assert closed.status_code == 200, closed.get_json()
    after_close = drawing._register(
        client,
        auth_headers,
        valid_session,
        _add_ids(drawing._manual_payload(quantity="4"), [late["photo_id"]]),
    )
    assert after_close.status_code == 409, after_close.get_json()
    assert after_close.get_json()["error"] == "prewarehouse_drawing_count_session_closed"
    assert _photo_row(late["photo_id"])[2] is None
    assert _photo_row(candidate["photo_id"])[2] is None
    upload_closed = _upload(client, auth_headers, valid_session)
    assert upload_closed.status_code == 409, upload_closed.get_json()
    assert upload_closed.get_json()["error"] == "prewarehouse_drawing_count_session_closed"
    assert drawing._count("shipyard_prewarehouse_drawing_count_records") == 1
    assert drawing._count(PHOTO_TABLE) == 5


def test_registration_audit_failure_rolls_back_record_lines_and_photo_binding(
    client, auth_headers, monkeypatch
):
    drawing._import_rows(
        client,
        auth_headers,
        drawing._group_rows(note="DN-154-ROLLBACK"),
        filename="B154-rollback.xlsx",
    )
    session_id = drawing._open_ok(client, auth_headers, "DN-154-ROLLBACK")["session"][
        "session_id"
    ]
    _stub_ocr(monkeypatch, _ocr_fields())
    photo = _upload_ok(client, auth_headers, session_id)["photo"]
    assert _photo_row(photo["photo_id"])[2] is None

    import services.shipyard.prewarehouse_drawing_count_service as service

    def fail_audit(*args, **kwargs):
        raise RuntimeError("B154 synthetic audit failure")

    monkeypatch.setattr(service, "write_audit_log", fail_audit)
    with pytest.raises(RuntimeError, match="B154 synthetic audit failure"):
        drawing._register(
            client,
            auth_headers,
            session_id,
            _add_ids(drawing._drawing_payload(), [photo["photo_id"]]),
        )
    assert drawing._count("shipyard_prewarehouse_drawing_count_records") == 0
    assert drawing._count("shipyard_prewarehouse_drawing_count_lines") == 0
    assert _photo_row(photo["photo_id"])[2] is None
    detail = drawing._detail(client, auth_headers, session_id)
    assert detail["session"]["status"] == "OPEN"
    assert all("registration" not in group for group in detail["groups"])


def test_upload_and_photo_read_permissions_warehouse_scope_and_unknowns(
    client, auth_headers, app, monkeypatch
):
    drawing._import_rows(
        client,
        auth_headers,
        drawing._group_rows(note="DN-154-PERM"),
        filename="B154-perm.xlsx",
    )
    opened = drawing._open_ok(client, auth_headers, "DN-154-PERM")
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
    assert _upload(client, no_page, session_id).get_json()["error"] == "Permission denied"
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
        _add_ids(drawing._drawing_payload(), [by_manager["photo_id"]]),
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

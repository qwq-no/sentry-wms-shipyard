"""Inbound stage 1 receipt batches and scan pallets (B101)."""

from __future__ import annotations

import uuid
from io import BytesIO

import pytest

from db_test_context import get_raw_connection
from services.shipyard.label_ocr import LabelOcrResult
from services.shipyard import inbound_registration_service
from services.shipyard.errors import OcrUnavailableError
from shipyard.helpers import (
    PNG_BYTES,
    confirm_manifest,
    create_binding,
    create_zone_mapping,
    ensure_outbound_schema,
    manifest_bytes,
    upload_manifest,
)

BATCHES_URL = "/api/shipyard/inbound/receipt-batches"


@pytest.fixture(autouse=True, scope="module")
def _current_inbound_schema():
    """Restore the shipped schema before this module runs.

    Other modules re-apply historical migrations (105 resets the photo anchor),
    and the shared test database makes test order observable. Re-running the
    current migrations here keeps stage 1 tests independent of that order.
    """

    ensure_outbound_schema()
    yield


def _execute(sql, params=None):
    connection = get_raw_connection()
    cursor = connection.cursor()
    cursor.execute(sql, params)
    cursor.close()
    return cursor


def _sql_one(sql, params=None):
    connection = get_raw_connection()
    cursor = connection.cursor()
    cursor.execute(sql, params)
    row = cursor.fetchone()
    cursor.close()
    return row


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
    warehouse_ids=None,
    username=None,
):
    username = username or f"scan-{uuid.uuid4().hex[:12]}"
    password = "RoleDemo2026!"
    response = client.post(
        "/api/admin/users",
        json={
            "username": username,
            "password": password,
            "full_name": f"{role} scan",
            "role": role,
            "warehouse_ids": warehouse_ids or [1],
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


def _prepare_manifest(
    client,
    headers,
    ship_no="H101A",
    drawings=("D-001", "D-002"),
):
    for drawing in drawings:
        create_binding(client, headers, ship_no, drawing=drawing)
    create_zone_mapping(client, headers, ship_no)
    preview = upload_manifest(
        client,
        headers,
        manifest_bytes(ship_no),
        manifest_no=f"IN-101-{uuid.uuid4().hex[:10]}",
    )
    assert preview.status_code == 201, preview.get_json()
    manifest_id = preview.get_json()["manifest"]["manifest_id"]
    confirmed = confirm_manifest(client, headers, manifest_id)
    return manifest_id, confirmed


def _create_batch(client, headers, *, warehouse_id=1, manifest_id=None, **extra):
    body = {"warehouse_id": warehouse_id}
    if manifest_id is not None:
        body["manifest_id"] = manifest_id
    else:
        body["source"] = "NO_TICKET"
    body.update(extra)
    return client.post(BATCHES_URL, json=body, headers=headers)


def _scan_url(batch_id):
    return f"{BATCHES_URL}/{batch_id}/scan-pallets"


def _void_url(batch_id, scan_id):
    return f"{_scan_url(batch_id)}/{scan_id}/void"


def _upload_scan(
    client,
    headers,
    batch_id,
    *,
    content=PNG_BYTES,
    file_name="label.png",
    **form,
):
    data = {"file": (BytesIO(content), file_name)}
    for key, value in form.items():
        if value is not None:
            data[key] = str(value)
    return client.post(
        _scan_url(batch_id),
        data=data,
        content_type="multipart/form-data",
        headers=headers,
    )


def _fake_ocr(suffix="1-1"):
    def _recognize(_content):
        return LabelOcrResult(
            provider="test",
            raw_text=f"托盘后缀 {suffix}",
            raw_lines=[f"托盘后缀 {suffix}"],
            fields={"tag_suffix": suffix},
            confidence=0.99,
        )

    return _recognize


def _table_count(table):
    return _sql_one(f"SELECT COUNT(*) FROM {table}")[0]  # noqa: S608


def test_scan_ocr_success_saves_photo_recognition_and_no_ticket_writes(
    client,
    auth_headers,
    monkeypatch,
):
    manifest_id, _confirmed = _prepare_manifest(client, auth_headers, "H101A")
    response = _create_batch(
        client,
        auth_headers,
        manifest_id=manifest_id,
        delivery_note_no="DN-101",
        arrival_date="2026-12-18",
    )
    assert response.status_code == 201, response.get_json()
    batch = response.get_json()["batch"]
    assert batch["source"] == "MANIFEST"
    assert batch["status"] == "OPEN"
    assert batch["manifest_no"]
    batch_id = batch["batch_id"]

    monkeypatch.setattr(
        inbound_registration_service,
        "recognize_label_image",
        _fake_ocr("2-1"),
    )
    tables = (
        "shipyard_cargo_tickets",
        "shipyard_pallet_units",
        "shipyard_receipts",
        "shipyard_stock_ledger",
        "shipyard_receipt_exceptions",
        "shipyard_label_mismatches",
        "inventory",
    )
    before = {table: _table_count(table) for table in tables}

    first = _upload_scan(
        client,
        auth_headers,
        batch_id,
        actual_quantity=7,
        quality_status="QUALIFIED",
        quality_source="MANUAL",
        tag_suffix="2-1",
        note="first pallet",
    )
    assert first.status_code == 201, first.get_json()
    scan = first.get_json()["scan_pallet"]
    assert scan["tag_suffix"] == "2-1"
    assert scan["recognized"] is True
    assert scan["recognition_status"] == "MATCHED"
    assert scan["actual_quantity"] == 7
    assert scan["quality_status"] == "QUALIFIED"
    assert scan["status"] == "SCANNED"
    assert scan["ticket_id"] is None

    # Stage 1 deliberately allows the same suffix more than once in a batch.
    second = _upload_scan(
        client,
        auth_headers,
        batch_id,
        actual_quantity=2,
        quality_status="UNQUALIFIED",
        quality_reason="外观破损",
        tag_suffix="2-1",
    )
    assert second.status_code == 201, second.get_json()
    assert second.get_json()["scan_pallet"]["tag_suffix"] == "2-1"

    photo = _sql_one(
        """
        SELECT ticket_id, receipt_batch_id, tag_suffix, file_size
          FROM shipyard_photos
         WHERE photo_id = %s
        """,
        (scan["photo_id"],),
    )
    assert photo[0] is None
    assert str(photo[1]) == batch_id
    assert photo[2] == "2-1"
    recognition = _sql_one(
        """
        SELECT ticket_id, status, fields
          FROM shipyard_label_recognitions
         WHERE recognition_id = %s
        """,
        (scan["recognition_id"],),
    )
    assert recognition[0] is None
    assert recognition[1] == "MATCHED"
    assert recognition[2]["tag_suffix"] == "2-1"

    after = {table: _table_count(table) for table in tables}
    assert after == before
    action_count = _sql_one(
        """
        SELECT COUNT(*)
          FROM audit_log
         WHERE action_type IN (
             'SHIPYARD_RECEIPT_BATCH_CREATED',
             'SHIPYARD_INBOUND_SCAN_CREATED'
         )
        """
    )[0]
    assert action_count >= 3

    detail = client.get(f"{BATCHES_URL}/{batch_id}", headers=auth_headers)
    assert detail.status_code == 200, detail.get_json()
    payload = detail.get_json()
    assert payload["batch"]["scan_pallet_count"] == 2
    assert len(payload["scan_pallets"]) == 2
    assert {row["scan_id"] for row in payload["scan_pallets"]} == {
        scan["scan_id"],
        second.get_json()["scan_pallet"]["scan_id"],
    }


def test_scan_ocr_failure_is_saved_then_manually_corrected(
    client,
    auth_headers,
    monkeypatch,
):
    response = _create_batch(
        client,
        auth_headers,
        source="NO_TICKET",
        delivery_note_no="DN-NO-TICKET",
        arrival_date="2026-12-18",
    )
    assert response.status_code == 201, response.get_json()
    batch = response.get_json()["batch"]
    assert batch["source"] == "NO_TICKET"
    assert batch["manifest_id"] is None

    def _fail(_content):
        raise OcrUnavailableError("OCR 尚未配置")

    monkeypatch.setattr(
        inbound_registration_service,
        "recognize_label_image",
        _fail,
    )
    scan_response = _upload_scan(
        client,
        auth_headers,
        batch["batch_id"],
        actual_quantity=3,
        quality_status="QUALIFIED",
    )
    assert scan_response.status_code == 201, scan_response.get_json()
    scan = scan_response.get_json()["scan_pallet"]
    assert scan["tag_suffix"] is None
    assert scan["recognized"] is False
    assert scan["recognition_status"] == "FAILED"
    assert scan["recognition_error"]["code"] == "ocr_unavailable"
    assert scan["recognition_fields"] == {}

    photo = _sql_one(
        "SELECT ticket_id, receipt_batch_id FROM shipyard_photos WHERE photo_id = %s",
        (scan["photo_id"],),
    )
    assert photo[0] is None
    assert str(photo[1]) == batch["batch_id"]
    recognition = _sql_one(
        "SELECT ticket_id, status FROM shipyard_label_recognitions WHERE recognition_id = %s",
        (scan["recognition_id"],),
    )
    assert recognition[0] is None
    assert recognition[1] == "FAILED"

    update = client.patch(
        f"{_scan_url(batch['batch_id'])}/{scan['scan_id']}",
        json={
            "tag_suffix": "3-1",
            "actual_quantity": 4,
            "quality_status": "UNQUALIFIED",
            "quality_reason": "复核发现破损",
            "physical_bin_id": 1,
            "note": "人工补录",
        },
        headers=auth_headers,
    )
    assert update.status_code == 200, update.get_json()
    corrected = update.get_json()["scan_pallet"]
    assert corrected["scan_id"] == scan["scan_id"]
    assert corrected["tag_suffix"] == "3-1"
    assert corrected["recognized"] is True
    assert corrected["actual_quantity"] == 4
    assert corrected["quality_status"] == "UNQUALIFIED"
    assert corrected["quality_reason"] == "复核发现破损"
    assert corrected["physical_bin_id"] == 1
    assert corrected["note"] == "人工补录"
    # OCR evidence keeps its own FAILED status; the scan is now manually filled.
    assert corrected["recognition_status"] == "FAILED"

    synced_photo = _sql_one(
        "SELECT tag_suffix FROM shipyard_photos WHERE photo_id = %s",
        (scan["photo_id"],),
    )
    assert synced_photo[0] == "3-1"

    audit = _sql_one(
        """
        SELECT COUNT(*)
          FROM audit_log
         WHERE action_type = 'SHIPYARD_INBOUND_SCAN_UPDATED'
        """
    )[0]
    assert audit == 1

    pending = _sql_one(
        """
        SELECT COUNT(*)
          FROM audit_log
         WHERE action_type = 'SHIPYARD_INBOUND_SCAN_UPDATED'
           AND details::text LIKE '%3-1%'
        """
    )[0]
    assert pending == 1


def test_batches_filter_detail_and_manifest_feature_summary(client, auth_headers):
    manifest_id, _confirmed = _prepare_manifest(client, auth_headers, "H101B")

    manifest_batch_response = _create_batch(
        client,
        auth_headers,
        manifest_id=manifest_id,
    )
    assert manifest_batch_response.status_code == 201, manifest_batch_response.get_json()
    manifest_batch = manifest_batch_response.get_json()["batch"]

    no_ticket_response = _create_batch(
        client,
        auth_headers,
        source="NO_TICKET",
    )
    assert no_ticket_response.status_code == 201, no_ticket_response.get_json()
    no_ticket_batch = no_ticket_response.get_json()["batch"]

    _execute(
        "UPDATE shipyard_receipt_batches SET status = 'VOID' WHERE batch_id = %s",
        (no_ticket_batch["batch_id"],),
    )

    listed = client.get(f"{BATCHES_URL}?warehouse_id=1", headers=auth_headers)
    assert listed.status_code == 200, listed.get_json()
    assert {row["batch_id"] for row in listed.get_json()["batches"]} >= {
        manifest_batch["batch_id"],
        no_ticket_batch["batch_id"],
    }

    open_only = client.get(
        f"{BATCHES_URL}?warehouse_id=1&status=OPEN",
        headers=auth_headers,
    )
    assert open_only.status_code == 200, open_only.get_json()
    assert manifest_batch["batch_id"] in {
        row["batch_id"] for row in open_only.get_json()["batches"]
    }
    assert no_ticket_batch["batch_id"] not in {
        row["batch_id"] for row in open_only.get_json()["batches"]
    }
    void_only = client.get(
        f"{BATCHES_URL}?warehouse_id=1&status=void",
        headers=auth_headers,
    )
    assert void_only.status_code == 200, void_only.get_json()
    assert [row["batch_id"] for row in void_only.get_json()["batches"]] == [
        no_ticket_batch["batch_id"]
    ]

    detail = client.get(f"{BATCHES_URL}/{manifest_batch['batch_id']}", headers=auth_headers)
    assert detail.status_code == 200, detail.get_json()
    assert detail.get_json()["batch"]["scan_pallets"] == []
    assert detail.get_json()["scan_pallets"] == []

    blocked = _upload_scan(
        client,
        auth_headers,
        no_ticket_batch["batch_id"],
        actual_quantity=1,
        quality_status="QUALIFIED",
    )
    assert blocked.status_code == 409
    assert blocked.get_json()["error"] == "inbound_scan_state_conflict"

    manifests = client.get(
        "/api/shipyard/inbound/manifests?warehouse_id=1",
        headers=auth_headers,
    )
    assert manifests.status_code == 200, manifests.get_json()
    listed_manifest = next(
        row
        for row in manifests.get_json()["manifests"]
        if row["manifest_id"] == manifest_id
    )
    assert listed_manifest["manufacturer_names"] == ["测试船舶配件有限公司"]
    assert listed_manifest["ship_nos"] == ["H101B"]
    assert listed_manifest["delivery_note_nos"] == ["0929501"]

    manifest_detail = client.get(
        f"/api/shipyard/inbound/manifests/{manifest_id}",
        headers=auth_headers,
    )
    assert manifest_detail.status_code == 200, manifest_detail.get_json()
    manifest = manifest_detail.get_json()["manifest"]
    assert manifest["manufacturer_names"] == ["测试船舶配件有限公司"]
    assert manifest["ship_nos"] == ["H101B"]
    assert manifest["delivery_note_nos"] == ["0929501"]


def test_scan_registration_permissions_and_cross_warehouse(
    client,
    auth_headers,
    monkeypatch,
):
    response = _create_batch(client, auth_headers, source="NO_TICKET")
    assert response.status_code == 201, response.get_json()
    batch_id = response.get_json()["batch"]["batch_id"]
    monkeypatch.setattr(
        inbound_registration_service,
        "recognize_label_image",
        _fake_ocr("5-1"),
    )

    manager = _create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["inbound"],
    )
    receiver = _create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=["inbound"],
    )
    no_page = _create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=["dashboard"],
    )
    viewer = _create_role_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=["inbound"],
    )

    for headers in (manager, receiver):
        listed = client.get(f"{BATCHES_URL}?warehouse_id=1", headers=headers)
        assert listed.status_code == 200, listed.get_json()
        detail = client.get(f"{BATCHES_URL}/{batch_id}", headers=headers)
        assert detail.status_code == 200, detail.get_json()

    denied_page = client.get(f"{BATCHES_URL}?warehouse_id=1", headers=no_page)
    assert denied_page.status_code == 403
    assert denied_page.get_json() == {
        "error": "Permission denied",
        "page_key": "inbound",
    }
    denied_role = client.get(f"{BATCHES_URL}?warehouse_id=1", headers=viewer)
    assert denied_role.status_code == 403
    assert denied_role.get_json()["error"] == "role_forbidden"

    receiver_scan = _upload_scan(
        client,
        receiver,
        batch_id,
        actual_quantity=1,
        quality_status="QUALIFIED",
    )
    assert receiver_scan.status_code == 201, receiver_scan.get_json()
    scan_id = receiver_scan.get_json()["scan_pallet"]["scan_id"]

    denied_edit = client.patch(
        f"{_scan_url(batch_id)}/{scan_id}",
        json={"actual_quantity": 2},
        headers=receiver,
    )
    assert denied_edit.status_code == 403
    assert denied_edit.get_json() == {
        "error": "role_forbidden",
        "required_roles": ["SHIPYARD_MANAGER"],
    }
    allowed_edit = client.patch(
        f"{_scan_url(batch_id)}/{scan_id}",
        json={"actual_quantity": 2},
        headers=manager,
    )
    assert allowed_edit.status_code == 200, allowed_edit.get_json()

    scoped = _create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["inbound"],
        warehouse_ids=[2],
    )
    cross_detail = client.get(f"{BATCHES_URL}/{batch_id}", headers=scoped)
    assert cross_detail.status_code == 403
    assert cross_detail.get_json() == {"error": "Access denied for this warehouse"}

    invalid_warehouse = client.get(
        f"{BATCHES_URL}?warehouse_id=abc",
        headers=auth_headers,
    )
    assert invalid_warehouse.status_code == 400

    unknown = client.get(
        f"{BATCHES_URL}/{uuid.uuid4()}",
        headers=auth_headers,
    )
    assert unknown.status_code == 404
    assert unknown.get_json()["error"] == "receipt_batch_not_found"


def test_scan_registration_rejects_invalid_fields(client, auth_headers):
    response = _create_batch(client, auth_headers, source="NO_TICKET")
    assert response.status_code == 201, response.get_json()
    batch_id = response.get_json()["batch"]["batch_id"]

    base = {
        "actual_quantity": 1,
        "quality_status": "QUALIFIED",
    }
    invalid_quantity = _upload_scan(
        client,
        auth_headers,
        batch_id,
        **{**base, "actual_quantity": 0},
    )
    assert invalid_quantity.status_code == 400

    invalid_quality = _upload_scan(
        client,
        auth_headers,
        batch_id,
        **{**base, "quality_status": "BAD"},
    )
    assert invalid_quality.status_code == 400

    invalid_suffix = _upload_scan(
        client,
        auth_headers,
        batch_id,
        **base,
        tag_suffix="not-a-suffix",
    )
    assert invalid_suffix.status_code == 400

    invalid_bin = _upload_scan(
        client,
        auth_headers,
        batch_id,
        **base,
        physical_bin_id="abc",
    )
    assert invalid_bin.status_code == 400

    missing_file = client.post(
        _scan_url(batch_id),
        data=base,
        content_type="multipart/form-data",
        headers=auth_headers,
    )
    assert missing_file.status_code == 400
    assert missing_file.get_json()["error"] == "file_required"

    missing_quantity = _upload_scan(
        client,
        auth_headers,
        batch_id,
        quality_status="QUALIFIED",
    )
    assert missing_quantity.status_code == 400

    unknown_batch = client.get(
        f"{BATCHES_URL}?warehouse_id=9999",
        headers=auth_headers,
    )
    assert unknown_batch.status_code == 404
    assert unknown_batch.get_json()["error"] == "warehouse_not_found"


def test_scan_suffix_leading_zeros_and_correction_syncs_photo(
    client,
    auth_headers,
    monkeypatch,
):
    response = _create_batch(client, auth_headers, source="NO_TICKET")
    assert response.status_code == 201, response.get_json()
    batch_id = response.get_json()["batch"]["batch_id"]
    monkeypatch.setattr(
        inbound_registration_service,
        "recognize_label_image",
        _fake_ocr("1-1"),
    )

    # Shared tag-suffix normalization keeps leading zeros, so the scan table
    # constraint must accept the same spelling instead of returning 409.
    created = _upload_scan(
        client,
        auth_headers,
        batch_id,
        actual_quantity=2,
        quality_status="QUALIFIED",
        tag_suffix="01-01",
    )
    assert created.status_code == 201, created.get_json()
    scan = created.get_json()["scan_pallet"]
    assert scan["tag_suffix"] == "01-01"
    photo = _sql_one(
        "SELECT tag_suffix FROM shipyard_photos WHERE photo_id = %s",
        (scan["photo_id"],),
    )
    assert photo[0] == "01-01"

    corrected = client.patch(
        f"{_scan_url(batch_id)}/{scan['scan_id']}",
        json={"tag_suffix": "02-03"},
        headers=auth_headers,
    )
    assert corrected.status_code == 200, corrected.get_json()
    assert corrected.get_json()["scan_pallet"]["tag_suffix"] == "02-03"
    photo = _sql_one(
        "SELECT tag_suffix FROM shipyard_photos WHERE photo_id = %s",
        (scan["photo_id"],),
    )
    assert photo[0] == "02-03"


def test_scan_ticket_id_must_belong_to_batch_manifest(
    client,
    auth_headers,
    monkeypatch,
):
    manifest_a, confirmed_a = _prepare_manifest(client, auth_headers, "H101C")
    _manifest_b, confirmed_b = _prepare_manifest(client, auth_headers, "H101D")
    ticket_a = confirmed_a["tickets"][0]["ticket_id"]
    ticket_b = confirmed_b["tickets"][0]["ticket_id"]
    batch_response = _create_batch(
        client,
        auth_headers,
        manifest_id=manifest_a,
    )
    assert batch_response.status_code == 201, batch_response.get_json()
    batch_id = batch_response.get_json()["batch"]["batch_id"]
    monkeypatch.setattr(
        inbound_registration_service,
        "recognize_label_image",
        _fake_ocr("1-1"),
    )

    wrong_manifest = _upload_scan(
        client,
        auth_headers,
        batch_id,
        actual_quantity=1,
        quality_status="QUALIFIED",
        ticket_id=ticket_b,
    )
    assert wrong_manifest.status_code == 400
    wrong_body = wrong_manifest.get_json()
    assert wrong_body["error"] == "shipyard_validation_error"
    assert wrong_body["ticket_id"] == ticket_b
    assert wrong_body["manifest_id"] == manifest_a

    missing_ticket = _upload_scan(
        client,
        auth_headers,
        batch_id,
        actual_quantity=1,
        quality_status="QUALIFIED",
        ticket_id=str(uuid.uuid4()),
    )
    assert missing_ticket.status_code == 404
    assert missing_ticket.get_json()["error"] == "ticket_not_found"

    no_ticket_batch_response = _create_batch(client, auth_headers)
    assert no_ticket_batch_response.status_code == 201, (
        no_ticket_batch_response.get_json()
    )
    no_ticket_batch_id = no_ticket_batch_response.get_json()["batch"]["batch_id"]
    ticket_on_no_ticket = _upload_scan(
        client,
        auth_headers,
        no_ticket_batch_id,
        actual_quantity=1,
        quality_status="QUALIFIED",
        ticket_id=ticket_a,
    )
    assert ticket_on_no_ticket.status_code == 400
    assert ticket_on_no_ticket.get_json()["error"] == "shipyard_validation_error"
    assert ticket_on_no_ticket.get_json()["ticket_id"] == ticket_a

    valid = _upload_scan(
        client,
        auth_headers,
        batch_id,
        actual_quantity=1,
        quality_status="QUALIFIED",
        ticket_id=ticket_a,
    )
    assert valid.status_code == 201, valid.get_json()
    assert valid.get_json()["scan_pallet"]["ticket_id"] == ticket_a


def test_void_scan_keeps_evidence_writes_audit_once_and_is_idempotent(
    client,
    auth_headers,
    monkeypatch,
):
    batch_response = _create_batch(client, auth_headers)
    assert batch_response.status_code == 201, batch_response.get_json()
    batch_id = batch_response.get_json()["batch"]["batch_id"]
    monkeypatch.setattr(
        inbound_registration_service,
        "recognize_label_image",
        _fake_ocr("7-1"),
    )
    scan_response = _upload_scan(
        client,
        auth_headers,
        batch_id,
        actual_quantity=2,
        quality_status="UNQUALIFIED",
        quality_reason="破损",
        tag_suffix="7-1",
        note="复扫",
    )
    assert scan_response.status_code == 201, scan_response.get_json()
    scan = scan_response.get_json()["scan_pallet"]
    manager_username = f"void-{uuid.uuid4().hex[:12]}"
    manager = _create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["inbound"],
        username=manager_username,
    )
    tables = (
        "shipyard_cargo_tickets",
        "shipyard_pallet_units",
        "shipyard_receipts",
        "shipyard_stock_ledger",
        "shipyard_inbound_exceptions",
        "shipyard_receipt_exceptions",
        "shipyard_inbound_scan_pallets",
        "shipyard_photos",
        "shipyard_label_recognitions",
    )
    before = {table: _table_count(table) for table in tables}
    photo_before = _sql_one(
        "SELECT tag_suffix FROM shipyard_photos WHERE photo_id = %s",
        (scan["photo_id"],),
    )

    voided_response = client.post(
        _void_url(batch_id, scan["scan_id"]),
        json={"reason": "  重复扫描  "},
        headers=manager,
    )
    assert voided_response.status_code == 200, voided_response.get_json()
    voided = voided_response.get_json()["scan_pallet"]
    assert voided["scan_id"] == scan["scan_id"]
    assert voided["status"] == "VOID"
    assert voided["tag_suffix"] == "7-1"
    assert voided["photo_id"] == scan["photo_id"]
    assert voided["recognition_id"] == scan["recognition_id"]
    assert voided["recognition_fields"] == scan["recognition_fields"]
    assert voided["actual_quantity"] == 2
    assert voided["quality_status"] == "UNQUALIFIED"
    assert voided["quality_reason"] == "破损"
    assert voided["note"] == "复扫"

    after = {table: _table_count(table) for table in tables}
    assert after == before
    assert _sql_one(
        "SELECT tag_suffix FROM shipyard_photos WHERE photo_id = %s",
        (scan["photo_id"],),
    ) == photo_before
    assert _sql_one(
        """
        SELECT COUNT(*)
          FROM shipyard_inbound_scan_pallets
         WHERE scan_id = %s AND status = 'VOID'
        """,
        (scan["scan_id"],),
    )[0] == 1

    audit_row = _sql_one(
        """
        SELECT action_type, entity_type, user_id, warehouse_id, details
          FROM audit_log
         WHERE action_type = 'SHIPYARD_INBOUND_SCAN_VOIDED'
           AND details->>'scan_id' = %s
         ORDER BY log_id DESC
         LIMIT 1
        """,
        (scan["scan_id"],),
    )
    assert audit_row is not None
    assert audit_row[0] == "SHIPYARD_INBOUND_SCAN_VOIDED"
    assert audit_row[1] == "shipyard_inbound_scan_pallet"
    assert audit_row[2] == manager_username
    assert audit_row[3] == 1
    details = audit_row[4]
    assert details["batch_id"] == batch_id
    assert details["scan_id"] == scan["scan_id"]
    assert details["tag_suffix"] == "7-1"
    assert details["reason"] == "重复扫描"
    assert details["new_status"] == "VOID"
    assert _sql_one(
        """
        SELECT COUNT(*)
          FROM audit_log
         WHERE action_type = 'SHIPYARD_INBOUND_SCAN_VOIDED'
           AND details->>'scan_id' = %s
        """,
        (scan["scan_id"],),
    )[0] == 1

    audit_total = _table_count("audit_log")
    repeated = client.post(
        _void_url(batch_id, scan["scan_id"]),
        headers=manager,
    )
    assert repeated.status_code == 200, repeated.get_json()
    assert repeated.get_json()["scan_pallet"]["status"] == "VOID"
    assert repeated.get_json()["scan_pallet"]["scan_id"] == scan["scan_id"]
    assert _table_count("shipyard_inbound_scan_pallets") == after[
        "shipyard_inbound_scan_pallets"
    ]
    assert _table_count("audit_log") == audit_total
    assert _sql_one(
        """
        SELECT COUNT(*)
          FROM audit_log
         WHERE action_type = 'SHIPYARD_INBOUND_SCAN_VOIDED'
           AND details->>'scan_id' = %s
        """,
        (scan["scan_id"],),
    )[0] == 1
    assert {table: _table_count(table) for table in tables} == after


def test_void_scan_rejects_finalized_and_void_batches(
    client,
    auth_headers,
    monkeypatch,
):
    manifest_id, confirmed = _prepare_manifest(client, auth_headers, "H108A")
    ticket = confirmed["tickets"][0]
    batch_response = _create_batch(
        client, auth_headers, manifest_id=manifest_id
    )
    assert batch_response.status_code == 201, batch_response.get_json()
    batch_id = batch_response.get_json()["batch"]["batch_id"]
    monkeypatch.setattr(
        inbound_registration_service,
        "recognize_label_image",
        _fake_ocr("1-1"),
    )
    scan_response = _upload_scan(
        client,
        auth_headers,
        batch_id,
        actual_quantity=1,
        quality_status="QUALIFIED",
        tag_suffix="1-1",
    )
    assert scan_response.status_code == 201, scan_response.get_json()
    scan = scan_response.get_json()["scan_pallet"]
    assign = client.patch(
        f"{_scan_url(batch_id)}/{scan['scan_id']}/assignment",
        json={
            "allocation_type": "NORMAL",
            "ticket_id": ticket["ticket_id"],
        },
        headers=auth_headers,
    )
    assert assign.status_code == 200, assign.get_json()
    finalized = client.post(
        f"{BATCHES_URL}/{batch_id}/finalize", headers=auth_headers
    )
    assert finalized.status_code == 200, finalized.get_json()
    audit_before = _sql_one(
        """
        SELECT COUNT(*)
          FROM audit_log
         WHERE action_type = 'SHIPYARD_INBOUND_SCAN_VOIDED'
           AND details->>'scan_id' = %s
        """,
        (scan["scan_id"],),
    )[0]

    locked = client.post(
        _void_url(batch_id, scan["scan_id"]),
        headers=auth_headers,
    )
    assert locked.status_code == 409
    assert locked.get_json()["error"] == "inbound_batch_finalized"
    assert _sql_one(
        "SELECT status FROM shipyard_inbound_scan_pallets WHERE scan_id = %s",
        (scan["scan_id"],),
    )[0] == "SCANNED"

    void_batch_response = _create_batch(client, auth_headers)
    assert void_batch_response.status_code == 201, void_batch_response.get_json()
    void_batch_id = void_batch_response.get_json()["batch"]["batch_id"]
    void_scan_response = _upload_scan(
        client,
        auth_headers,
        void_batch_id,
        actual_quantity=1,
        quality_status="QUALIFIED",
        tag_suffix="7-2",
    )
    assert void_scan_response.status_code == 201, void_scan_response.get_json()
    void_scan = void_scan_response.get_json()["scan_pallet"]
    _execute(
        "UPDATE shipyard_receipt_batches SET status = 'VOID' WHERE batch_id = %s",
        (void_batch_id,),
    )
    blocked = client.post(
        _void_url(void_batch_id, void_scan["scan_id"]),
        headers=auth_headers,
    )
    assert blocked.status_code == 409
    assert blocked.get_json()["error"] == "inbound_scan_state_conflict"
    assert _sql_one(
        "SELECT status FROM shipyard_inbound_scan_pallets WHERE scan_id = %s",
        (void_scan["scan_id"],),
    )[0] == "SCANNED"
    assert _sql_one(
        """
        SELECT COUNT(*)
          FROM audit_log
         WHERE action_type = 'SHIPYARD_INBOUND_SCAN_VOIDED'
           AND details->>'scan_id' IN (%s, %s)
        """,
        (scan["scan_id"], void_scan["scan_id"]),
    )[0] == audit_before


def test_void_scan_permissions_validation_and_empty_body(
    client,
    auth_headers,
    monkeypatch,
):
    batch_response = _create_batch(client, auth_headers)
    assert batch_response.status_code == 201, batch_response.get_json()
    batch_id = batch_response.get_json()["batch"]["batch_id"]
    monkeypatch.setattr(
        inbound_registration_service,
        "recognize_label_image",
        _fake_ocr("7-3"),
    )
    scan_response = _upload_scan(
        client,
        auth_headers,
        batch_id,
        actual_quantity=1,
        quality_status="QUALIFIED",
        tag_suffix="7-3",
    )
    assert scan_response.status_code == 201, scan_response.get_json()
    scan = scan_response.get_json()["scan_pallet"]
    receiver = _create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=["inbound"],
    )
    no_page = _create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["dashboard"],
    )
    viewer = _create_role_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=["inbound"],
    )
    scoped = _create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["inbound"],
        warehouse_ids=[2],
    )
    url = _void_url(batch_id, scan["scan_id"])

    denied_receiver = client.post(url, headers=receiver)
    assert denied_receiver.status_code == 403
    assert denied_receiver.get_json()["error"] == "role_forbidden"
    denied_page = client.post(url, headers=no_page)
    assert denied_page.status_code == 403
    assert denied_page.get_json() == {
        "error": "Permission denied",
        "page_key": "inbound",
    }
    denied_viewer = client.post(url, headers=viewer)
    assert denied_viewer.status_code == 403
    assert denied_viewer.get_json()["error"] == "role_forbidden"
    denied_cross = client.post(url, headers=scoped)
    assert denied_cross.status_code == 403
    assert denied_cross.get_json() == {
        "error": "Access denied for this warehouse"
    }
    assert _sql_one(
        """
        SELECT COUNT(*)
          FROM audit_log
         WHERE action_type = 'SHIPYARD_INBOUND_SCAN_VOIDED'
           AND details->>'scan_id' = %s
        """,
        (scan["scan_id"],),
    )[0] == 0

    too_long = client.post(
        url, json={"reason": "x" * 501}, headers=auth_headers
    )
    assert too_long.status_code == 400
    assert too_long.get_json()["error"] == "validation_error"
    blank = client.post(url, json={"reason": "   "}, headers=auth_headers)
    assert blank.status_code == 400
    assert blank.get_json()["error"] == "validation_error"
    extra = client.post(
        url, json={"reason": "作废", "extra": 1}, headers=auth_headers
    )
    assert extra.status_code == 400
    assert extra.get_json()["error"] == "validation_error"

    allowed = client.post(url, headers=auth_headers)
    assert allowed.status_code == 200, allowed.get_json()
    assert allowed.get_json()["scan_pallet"]["status"] == "VOID"

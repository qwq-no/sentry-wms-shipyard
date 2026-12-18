"""Inbound stage 2 allocation, exceptions and finalization (B103)."""

from __future__ import annotations

import uuid
from io import BytesIO

import pytest

from db_test_context import get_raw_connection
from services.shipyard import inbound_registration_service
from services.shipyard.label_ocr import LabelOcrResult
from shipyard.helpers import (
    PNG_BYTES,
    confirm_manifest,
    create_binding,
    create_zone_mapping,
    ensure_outbound_schema,
    manifest_bytes,
    single_line_manifest_bytes,
    upload_manifest,
)

BATCHES_URL = "/api/shipyard/inbound/receipt-batches"


@pytest.fixture(autouse=True, scope="module")
def _current_inbound_schema():
    ensure_outbound_schema()
    yield


def _sql_one(sql, params=None):
    connection = get_raw_connection()
    cursor = connection.cursor()
    cursor.execute(sql, params)
    row = cursor.fetchone()
    cursor.close()
    return row


def _sql_exec(sql, params=None):
    connection = get_raw_connection()
    cursor = connection.cursor()
    cursor.execute(sql, params)
    cursor.close()


def _table_count(table):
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
    warehouse_ids=None,
):
    username = f"stage2-{uuid.uuid4().hex[:12]}"
    password = "RoleDemo2026!"
    response = client.post(
        "/api/admin/users",
        json={
            "username": username,
            "password": password,
            "full_name": f"{role} stage2",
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


def _fake_ocr(fields=None, suffix="1-1"):
    payload = {"tag_suffix": suffix}
    if fields:
        payload.update(fields)

    def _recognize(_content):
        return LabelOcrResult(
            provider="test",
            raw_text="吊牌",
            raw_lines=["吊牌"],
            fields=payload,
            confidence=0.99,
        )

    return _recognize


def _prepare_manifest(client, headers, ship_no, *, quantity=4, drawing="D-001"):
    create_binding(client, headers, ship_no, drawing=drawing)
    create_zone_mapping(client, headers, ship_no)
    preview = upload_manifest(
        client,
        headers,
        single_line_manifest_bytes(
            ship_no,
            quantity=quantity,
            drawing=drawing,
            item_name="舾装件",
        ),
        manifest_no=f"IN-103-{uuid.uuid4().hex[:10]}",
    )
    assert preview.status_code == 201, preview.get_json()
    manifest_id = preview.get_json()["manifest"]["manifest_id"]
    confirmed = confirm_manifest(client, headers, manifest_id)
    return manifest_id, confirmed["tickets"][0]


def _prepare_multi_manifest(client, headers, ship_no):
    for drawing in ("D-001", "D-002"):
        create_binding(client, headers, ship_no, drawing=drawing)
    create_zone_mapping(client, headers, ship_no)
    preview = upload_manifest(
        client,
        headers,
        manifest_bytes(ship_no),
        manifest_no=f"IN-103M-{uuid.uuid4().hex[:10]}",
    )
    assert preview.status_code == 201, preview.get_json()
    manifest_id = preview.get_json()["manifest"]["manifest_id"]
    confirmed = confirm_manifest(client, headers, manifest_id)
    return manifest_id, confirmed["tickets"]


def _create_batch(client, headers, *, manifest_id=None, source=None, warehouse_id=1):
    body = {"warehouse_id": warehouse_id}
    if manifest_id is not None:
        body["manifest_id"] = manifest_id
    else:
        body["source"] = source or "NO_TICKET"
    response = client.post(BATCHES_URL, json=body, headers=headers)
    assert response.status_code == 201, response.get_json()
    return response.get_json()["batch"]


def _upload_scan(client, headers, batch_id, *, suffix="1-1", **form):
    data = {"file": (BytesIO(PNG_BYTES), "label.png")}
    payload = {
        "actual_quantity": 1,
        "quality_status": "QUALIFIED",
        "tag_suffix": suffix,
        **form,
    }
    for key, value in payload.items():
        if value is not None:
            data[key] = str(value)
    response = client.post(
        f"{BATCHES_URL}/{batch_id}/scan-pallets",
        data=data,
        content_type="multipart/form-data",
        headers=headers,
    )
    assert response.status_code == 201, response.get_json()
    return response.get_json()["scan_pallet"]


def _assign(client, headers, batch_id, scan_id, **body):
    return client.patch(
        f"{BATCHES_URL}/{batch_id}/scan-pallets/{scan_id}/assignment",
        json=body,
        headers=headers,
    )


def _finalize(client, headers, batch_id):
    return client.post(f"{BATCHES_URL}/{batch_id}/finalize", headers=headers)


def test_candidates_rank_feature_matches_without_auto_assignment(
    client,
    auth_headers,
    monkeypatch,
):
    ship_no = f"H{uuid.uuid4().hex[:8].upper()}"
    manifest_id, tickets = _prepare_multi_manifest(client, auth_headers, ship_no)
    batch = _create_batch(client, auth_headers, manifest_id=manifest_id)
    monkeypatch.setattr(
        inbound_registration_service,
        "recognize_label_image",
        _fake_ocr(
            {
                "ship_no": ship_no,
                "production_drawing_no": "D-001",
                "manufacturer_name": "测试船舶配件有限公司",
                "item_name": "舾装件",
            },
            "1-1",
        ),
    )
    scan = _upload_scan(client, auth_headers, batch["batch_id"], actual_quantity=2)
    assert scan["ticket_id"] is None
    assert scan["allocation_type"] is None

    response = client.get(
        f"{BATCHES_URL}/{batch['batch_id']}/candidates?scan_id={scan['scan_id']}",
        headers=auth_headers,
    )
    assert response.status_code == 200, response.get_json()
    payload = response.get_json()
    assert payload["total"] == len(tickets) == 2
    ranked = payload["candidates"]
    d001 = _sql_one(
        """
        SELECT t.ticket_id
          FROM shipyard_cargo_tickets t
          JOIN shipyard_inbound_lines l ON l.line_id = t.inbound_line_id
         WHERE l.manifest_id = %s
           AND l.production_drawing_no = 'D-001'
        """,
        (manifest_id,),
    )
    assert ranked[0]["ticket_id"] == str(d001[0])
    assert ranked[0]["is_match"] is True
    assert "production_drawing_no" in ranked[0]["match_fields"]
    assert ranked[0]["match_score"] > ranked[1]["match_score"]

    unchanged = _sql_one(
        "SELECT ticket_id, allocation_type FROM shipyard_inbound_scan_pallets"
        " WHERE scan_id = %s",
        (scan["scan_id"],),
    )
    assert unchanged[0] is None
    assert unchanged[1] is None


def test_assignment_audits_old_new_values_and_exposes_location(
    client,
    auth_headers,
    monkeypatch,
):
    ship_no = f"H{uuid.uuid4().hex[:8].upper()}"
    manifest_id, tickets = _prepare_multi_manifest(client, auth_headers, ship_no)
    batch = _create_batch(client, auth_headers, manifest_id=manifest_id)
    monkeypatch.setattr(
        inbound_registration_service,
        "recognize_label_image",
        _fake_ocr({"ship_no": ship_no}, "1-1"),
    )
    scan = _upload_scan(client, auth_headers, batch["batch_id"], actual_quantity=2)
    old_ticket, new_ticket = tickets[0]["ticket_id"], tickets[1]["ticket_id"]
    assigned = _assign(
        client,
        auth_headers,
        batch["batch_id"],
        scan["scan_id"],
        allocation_type="NORMAL",
        ticket_id=old_ticket,
        actual_quantity=3,
        change_reason="复核件数",
    )
    assert assigned.status_code == 200, assigned.get_json()
    scan_after = assigned.get_json()["scan_pallet"]
    assert scan_after["allocation_type"] == "NORMAL"
    assert scan_after["ticket_id"] == old_ticket
    assert scan_after["actual_quantity"] == 3
    assert scan_after["photo_url"].endswith(scan["photo_id"])

    changed = _assign(
        client,
        auth_headers,
        batch["batch_id"],
        scan["scan_id"],
        ticket_id=new_ticket,
        change_reason="同特征改派",
    )
    assert changed.status_code == 200, changed.get_json()
    assert changed.get_json()["scan_pallet"]["ticket_id"] == new_ticket
    audit = _sql_one(
        """
        SELECT details
          FROM audit_log
         WHERE action_type = 'SHIPYARD_INBOUND_ASSIGNMENT_UPDATED'
           AND details->>'scan_id' = %s
         ORDER BY log_id DESC
         LIMIT 1
        """,
        (scan["scan_id"],),
    )
    assert audit is not None
    details = audit[0]
    assert details["ticket_id_before"] == old_ticket
    assert details["ticket_id_after"] == new_ticket
    assert details["actual_quantity_before"] == 3
    assert details["actual_quantity_after"] == 3
    assert details["change_reason"] == "同特征改派"

    detail = client.get(
        f"{BATCHES_URL}/{batch['batch_id']}",
        headers=auth_headers,
    )
    assert detail.status_code == 200, detail.get_json()
    scan_payload = detail.get_json()["scan_pallets"][0]
    assert scan_payload["assignment_status"] == "ASSIGNED"
    assert scan_payload["allocation_type"] == "NORMAL"
    assert scan_payload["photo"]["photo_id"] == scan["photo_id"]
    assert "photo_url" in scan_payload


def test_finalize_qualified_pallets_books_stock_and_is_idempotent(
    client,
    auth_headers,
    monkeypatch,
):
    ship_no = f"H{uuid.uuid4().hex[:8].upper()}"
    manifest_id, ticket = _prepare_manifest(client, auth_headers, ship_no, quantity=4)
    batch = _create_batch(client, auth_headers, manifest_id=manifest_id)
    monkeypatch.setattr(
        inbound_registration_service,
        "recognize_label_image",
        _fake_ocr({"ship_no": ship_no}, "1-1"),
    )
    first = _upload_scan(
        client, auth_headers, batch["batch_id"], suffix="1-1", actual_quantity=2
    )
    second = _upload_scan(
        client, auth_headers, batch["batch_id"], suffix="1-2", actual_quantity=2
    )
    for scan in (first, second):
        response = _assign(
            client,
            auth_headers,
            batch["batch_id"],
            scan["scan_id"],
            allocation_type="NORMAL",
            ticket_id=ticket["ticket_id"],
        )
        assert response.status_code == 200, response.get_json()

    finalized = _finalize(client, auth_headers, batch["batch_id"])
    assert finalized.status_code == 200, finalized.get_json()
    result = finalized.get_json()
    assert result["batch"]["status"] == "FINALIZED"
    assert result["batch"]["finalized"] is True
    assert len(result["pallets"]) == 2
    assert {item["actual_quantity"] for item in result["pallets"]} == {2}
    assert len(result["receipts"]) == 1
    assert result["receipts"][0]["received_quantity"] == "4.000"
    assert result["exceptions"] == []
    ticket_result = result["tickets"][0]
    assert ticket_result["received_quantity"] == "4.000"
    assert ticket_result["on_hand_quantity"] == "4.000"
    assert ticket_result["shortage_quantity"] == "0.000"
    assert ticket_result["status"] == "IN_STOCK"

    assert _table_count("shipyard_pallet_units") >= 2
    ledger = _sql_one(
        """
        SELECT COUNT(*), COALESCE(SUM(quantity_delta), 0)
          FROM shipyard_stock_ledger
         WHERE ticket_id = %s AND source_type = 'RECEIPT'
        """,
        (ticket["ticket_id"],),
    )
    assert ledger[0] == 1
    assert str(ledger[1]) == "4.000"
    photo_links = _sql_one(
        """
        SELECT COUNT(*)
          FROM shipyard_photos
         WHERE photo_id IN (%s, %s)
           AND receipt_id IS NOT NULL
           AND pallet_id IS NOT NULL
        """,
        (first["photo_id"], second["photo_id"]),
    )
    assert photo_links[0] == 2

    pallet_count = _table_count("shipyard_pallet_units")
    receipt_count = _table_count("shipyard_receipts")
    ledger_count = _table_count("shipyard_stock_ledger")
    repeated = _finalize(client, auth_headers, batch["batch_id"])
    assert repeated.status_code == 200, repeated.get_json()
    assert repeated.get_json() == result
    assert _table_count("shipyard_pallet_units") == pallet_count
    assert _table_count("shipyard_receipts") == receipt_count
    assert _table_count("shipyard_stock_ledger") == ledger_count

    locked = _assign(
        client,
        auth_headers,
        batch["batch_id"],
        first["scan_id"],
        actual_quantity=3,
    )
    assert locked.status_code == 409
    assert locked.get_json()["error"] == "inbound_batch_finalized"
    stage1_locked = client.patch(
        f"{BATCHES_URL}/{batch['batch_id']}/scan-pallets/{first['scan_id']}",
        json={"actual_quantity": 3},
        headers=auth_headers,
    )
    assert stage1_locked.status_code == 409
    assert stage1_locked.get_json()["error"] == "inbound_scan_state_conflict"


def test_finalize_unqualified_creates_exception_and_shortage_without_stock(
    client,
    auth_headers,
    monkeypatch,
):
    ship_no = f"H{uuid.uuid4().hex[:8].upper()}"
    manifest_id, ticket = _prepare_manifest(client, auth_headers, ship_no, quantity=4)
    batch = _create_batch(client, auth_headers, manifest_id=manifest_id)
    monkeypatch.setattr(
        inbound_registration_service,
        "recognize_label_image",
        _fake_ocr({"ship_no": ship_no}, "1-1"),
    )
    scan = _upload_scan(
        client,
        auth_headers,
        batch["batch_id"],
        suffix="1-1",
        actual_quantity=3,
        quality_status="UNQUALIFIED",
        quality_reason="外观破损",
    )
    assigned = _assign(
        client,
        auth_headers,
        batch["batch_id"],
        scan["scan_id"],
        allocation_type="NORMAL",
        ticket_id=ticket["ticket_id"],
    )
    assert assigned.status_code == 200, assigned.get_json()
    finalized = _finalize(client, auth_headers, batch["batch_id"])
    assert finalized.status_code == 200, finalized.get_json()
    result = finalized.get_json()
    assert result["pallets"] == []
    assert result["receipts"] == []
    types = {item["exception_type"]: item for item in result["exceptions"]}
    assert set(types) == {"UNQUALIFIED", "SHORTAGE"}
    unqualified = types["UNQUALIFIED"]
    assert unqualified["quantity"] == "3.000"
    assert unqualified["actual_quantity"] == 3
    assert unqualified["ticket_id"] == ticket["ticket_id"]
    assert unqualified["scan_pallet_id"] == scan["scan_id"]
    assert unqualified["status"] == "OPEN"
    shortage = types["SHORTAGE"]
    assert shortage["quantity"] == "4.000"
    assert shortage["scan_pallet_id"] is None
    assert shortage["status"] == "OPEN"
    ticket_result = result["tickets"][0]
    assert ticket_result["received_quantity"] == "0.000"
    assert ticket_result["on_hand_quantity"] == "0.000"
    assert ticket_result["status"] == "EXCEPTION"
    ledger = _sql_one(
        "SELECT COUNT(*) FROM shipyard_stock_ledger WHERE ticket_id = %s",
        (ticket["ticket_id"],),
    )
    assert ledger[0] == 0


def test_finalize_over_is_whole_pallet_and_rejects_partial_normal(
    client,
    auth_headers,
    monkeypatch,
):
    ship_no = f"H{uuid.uuid4().hex[:8].upper()}"
    manifest_id, ticket = _prepare_manifest(client, auth_headers, ship_no, quantity=4)
    batch = _create_batch(client, auth_headers, manifest_id=manifest_id)
    monkeypatch.setattr(
        inbound_registration_service,
        "recognize_label_image",
        _fake_ocr({"ship_no": ship_no}, "1-1"),
    )
    scan = _upload_scan(
        client, auth_headers, batch["batch_id"], suffix="1-1", actual_quantity=6
    )
    normal = _assign(
        client,
        auth_headers,
        batch["batch_id"],
        scan["scan_id"],
        allocation_type="NORMAL",
        ticket_id=ticket["ticket_id"],
    )
    assert normal.status_code == 200, normal.get_json()
    rejected = _finalize(client, auth_headers, batch["batch_id"])
    assert rejected.status_code == 400, rejected.get_json()
    assert rejected.get_json()["error"] == "shipyard_validation_error"
    assert _sql_one(
        "SELECT COUNT(*) FROM shipyard_pallet_units WHERE ticket_id = %s",
        (ticket["ticket_id"],),
    )[0] == 0
    assert _sql_one(
        "SELECT COUNT(*) FROM shipyard_inbound_exceptions WHERE ticket_id = %s",
        (ticket["ticket_id"],),
    )[0] == 0

    over = _assign(
        client,
        auth_headers,
        batch["batch_id"],
        scan["scan_id"],
        allocation_type="OVER",
    )
    assert over.status_code == 200, over.get_json()
    finalized = _finalize(client, auth_headers, batch["batch_id"])
    assert finalized.status_code == 200, finalized.get_json()
    result = finalized.get_json()
    assert result["pallets"] == []
    assert result["receipts"] == []
    over_rows = [
        item for item in result["exceptions"] if item["exception_type"] == "OVER"
    ]
    assert len(over_rows) == 1
    assert over_rows[0]["quantity"] == "6.000"
    assert over_rows[0]["actual_quantity"] == 6
    assert over_rows[0]["ticket_id"] == ticket["ticket_id"]
    ticket_result = result["tickets"][0]
    assert ticket_result["received_quantity"] == "0.000"
    assert ticket_result["on_hand_quantity"] == "0.000"


def test_finalize_no_ticket_creates_group_exception_and_no_ticket(
    client,
    auth_headers,
):
    batch = _create_batch(client, auth_headers, source="NO_TICKET")
    before_tickets = _table_count("shipyard_cargo_tickets")
    first = _upload_scan(
        client, auth_headers, batch["batch_id"], suffix="8-1", actual_quantity=2
    )
    second = _upload_scan(
        client, auth_headers, batch["batch_id"], suffix="8-2", actual_quantity=3
    )
    for scan in (first, second):
        response = _assign(
            client,
            auth_headers,
            batch["batch_id"],
            scan["scan_id"],
            allocation_type="NO_TICKET",
        )
        assert response.status_code == 200, response.get_json()
        assert response.get_json()["scan_pallet"]["ticket_id"] is None
    forbidden = _assign(
        client,
        auth_headers,
        batch["batch_id"],
        first["scan_id"],
        allocation_type="NO_TICKET",
        ticket_id=uuid.uuid4(),
    )
    assert forbidden.status_code == 400

    finalized = _finalize(client, auth_headers, batch["batch_id"])
    assert finalized.status_code == 200, finalized.get_json()
    result = finalized.get_json()
    assert {item["exception_type"] for item in result["exceptions"]} == {
        "NO_TICKET"
    }
    assert len(result["exceptions"]) == 2
    assert all(item["ticket_id"] is None for item in result["exceptions"])
    assert all(
        item["no_ticket_group_id"] == batch["batch_id"]
        for item in result["exceptions"]
    )
    assert result["pallets"] == []
    assert result["receipts"] == []
    assert result["tickets"] == []
    assert _table_count("shipyard_cargo_tickets") == before_tickets


def test_shortage_is_updated_then_closed_by_later_replenishment(
    client,
    auth_headers,
    monkeypatch,
):
    ship_no = f"H{uuid.uuid4().hex[:8].upper()}"
    manifest_id, ticket = _prepare_manifest(client, auth_headers, ship_no, quantity=4)
    monkeypatch.setattr(
        inbound_registration_service,
        "recognize_label_image",
        _fake_ocr({"ship_no": ship_no}, "1-1"),
    )
    first_batch = _create_batch(client, auth_headers, manifest_id=manifest_id)
    first_scan = _upload_scan(
        client, auth_headers, first_batch["batch_id"], suffix="1-1", actual_quantity=2
    )
    assert _assign(
        client,
        auth_headers,
        first_batch["batch_id"],
        first_scan["scan_id"],
        allocation_type="NORMAL",
        ticket_id=ticket["ticket_id"],
    ).status_code == 200
    first = _finalize(client, auth_headers, first_batch["batch_id"])
    assert first.status_code == 200, first.get_json()
    first_result = first.get_json()
    assert first_result["tickets"][0]["received_quantity"] == "2.000"
    assert first_result["tickets"][0]["status"] == "PARTIAL"
    assert first_result["tickets"][0]["shortage_status"] == "PENDING_REPORT"
    shortage_ids = [
        item["exception_id"]
        for item in first_result["exceptions"]
        if item["exception_type"] == "SHORTAGE"
    ]
    assert len(shortage_ids) == 1
    shortage_id = shortage_ids[0]

    second_batch = _create_batch(client, auth_headers, manifest_id=manifest_id)
    second_scan = _upload_scan(
        client, auth_headers, second_batch["batch_id"], suffix="1-2", actual_quantity=2
    )
    assert _assign(
        client,
        auth_headers,
        second_batch["batch_id"],
        second_scan["scan_id"],
        allocation_type="NORMAL",
        ticket_id=ticket["ticket_id"],
    ).status_code == 200
    second = _finalize(client, auth_headers, second_batch["batch_id"])
    assert second.status_code == 200, second.get_json()
    second_result = second.get_json()
    assert second_result["tickets"][0]["received_quantity"] == "4.000"
    assert second_result["tickets"][0]["on_hand_quantity"] == "4.000"
    assert second_result["tickets"][0]["status"] == "IN_STOCK"
    assert second_result["tickets"][0]["shortage_status"] == "REPLENISHED"
    closed = [
        item for item in second_result["exceptions"]
        if item["exception_id"] == shortage_id
    ]
    assert len(closed) == 1
    assert closed[0]["status"] == "PROCESSED"
    assert closed[0]["handling_method"] == "REPLENISHED"
    assert closed[0]["processed_by"] is not None
    assert _sql_one(
        """
        SELECT COUNT(*) FROM shipyard_inbound_exceptions
         WHERE ticket_id = %s AND exception_type = 'SHORTAGE'
           AND status = 'OPEN'
        """,
        (ticket["ticket_id"],),
    )[0] == 0
    ledger = _sql_one(
        """
        SELECT COUNT(*), COALESCE(SUM(quantity_delta), 0)
          FROM shipyard_stock_ledger
         WHERE ticket_id = %s
        """,
        (ticket["ticket_id"],),
    )
    assert ledger[0] == 2
    assert str(ledger[1]) == "4.000"


def test_finalize_requires_assignment_and_rejects_foreign_ticket(
    client,
    auth_headers,
    monkeypatch,
):
    ship_no = f"H{uuid.uuid4().hex[:8].upper()}"
    manifest_id, ticket = _prepare_manifest(client, auth_headers, ship_no, quantity=4)
    other_ship = f"H{uuid.uuid4().hex[:8].upper()}"
    _other_manifest, other_ticket = _prepare_manifest(
        client, auth_headers, other_ship, quantity=2
    )
    batch = _create_batch(client, auth_headers, manifest_id=manifest_id)
    monkeypatch.setattr(
        inbound_registration_service,
        "recognize_label_image",
        _fake_ocr({"ship_no": ship_no}, "1-1"),
    )
    scan = _upload_scan(
        client, auth_headers, batch["batch_id"], suffix="1-1", actual_quantity=2
    )
    unassigned = _finalize(client, auth_headers, batch["batch_id"])
    assert unassigned.status_code == 400
    assert unassigned.get_json()["error"] == "shipyard_validation_error"
    assert _sql_one(
        "SELECT COUNT(*) FROM shipyard_pallet_units WHERE ticket_id = %s",
        (ticket["ticket_id"],),
    )[0] == 0

    foreign = _assign(
        client,
        auth_headers,
        batch["batch_id"],
        scan["scan_id"],
        allocation_type="NORMAL",
        ticket_id=other_ticket["ticket_id"],
    )
    assert foreign.status_code == 400, foreign.get_json()
    missing = _assign(
        client,
        auth_headers,
        batch["batch_id"],
        scan["scan_id"],
        allocation_type="NORMAL",
        ticket_id=uuid.uuid4(),
    )
    assert missing.status_code == 404
    assert missing.get_json()["error"] == "ticket_not_found"


def test_stage2_permissions_and_cross_warehouse(client, auth_headers):
    ship_no = f"H{uuid.uuid4().hex[:8].upper()}"
    manifest_id, ticket = _prepare_manifest(client, auth_headers, ship_no, quantity=4)
    batch = _create_batch(client, auth_headers, manifest_id=manifest_id)
    scan = _upload_scan(
        client, auth_headers, batch["batch_id"], suffix="1-1", actual_quantity=2
    )
    receiver = _create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    denied = _assign(
        client,
        receiver,
        batch["batch_id"],
        scan["scan_id"],
        allocation_type="NORMAL",
        ticket_id=ticket["ticket_id"],
    )
    assert denied.status_code == 403
    assert denied.get_json()["error"] == "role_forbidden"
    denied_finalize = _finalize(client, receiver, batch["batch_id"])
    assert denied_finalize.status_code == 403
    denied_candidates = client.get(
        f"{BATCHES_URL}/{batch['batch_id']}/candidates",
        headers=receiver,
    )
    assert denied_candidates.status_code == 403

    manager = _create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    allowed = _assign(
        client,
        manager,
        batch["batch_id"],
        scan["scan_id"],
        allocation_type="NORMAL",
        ticket_id=ticket["ticket_id"],
    )
    assert allowed.status_code == 200, allowed.get_json()

    scoped = _create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["inbound"],
        warehouse_ids=[2],
    )
    cross_candidates = client.get(
        f"{BATCHES_URL}/{batch['batch_id']}/candidates",
        headers=scoped,
    )
    assert cross_candidates.status_code == 403
    assert cross_candidates.get_json() == {"error": "Access denied for this warehouse"}
    cross_finalize = _finalize(client, scoped, batch["batch_id"])
    assert cross_finalize.status_code == 403

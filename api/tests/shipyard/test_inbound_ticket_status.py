"""Read-only ticket/pallet suffix status query (B103)."""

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
STATUS_URL = "/api/shipyard/inbound/ticket-status"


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
    username = f"status-{uuid.uuid4().hex[:12]}"
    password = "RoleDemo2026!"
    response = client.post(
        "/api/admin/users",
        json={
            "username": username,
            "password": password,
            "full_name": f"{role} status",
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


def _fake_ocr(suffix="1-1"):
    def _recognize(_content):
        return LabelOcrResult(
            provider="test",
            raw_text="吊牌",
            raw_lines=["吊牌"],
            fields={"tag_suffix": suffix},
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
        manifest_no=f"IN-103S-{uuid.uuid4().hex[:10]}",
    )
    assert preview.status_code == 201, preview.get_json()
    manifest_id = preview.get_json()["manifest"]["manifest_id"]
    confirmed = confirm_manifest(client, headers, manifest_id)
    return manifest_id, confirmed["tickets"][0]


def _create_batch(client, headers, *, manifest_id=None, source=None):
    body = {"warehouse_id": 1}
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
    response = client.patch(
        f"{BATCHES_URL}/{batch_id}/scan-pallets/{scan_id}/assignment",
        json=body,
        headers=headers,
    )
    assert response.status_code == 200, response.get_json()
    return response.get_json()["scan_pallet"]


def _finalize(client, headers, batch_id):
    response = client.post(f"{BATCHES_URL}/{batch_id}/finalize", headers=headers)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _status(client, headers, **params):
    return client.get(STATUS_URL, query_string=params, headers=headers)


def _find_ticket(client, headers, ticket_no):
    response = _status(client, headers, warehouse_id=1, q=ticket_no, limit=10)
    assert response.status_code == 200, response.get_json()
    matches = [
        item for item in response.get_json()["items"]
        if item["ticket_no"] == ticket_no
    ]
    assert len(matches) == 1
    return matches[0]


def test_ticket_status_shows_in_stock_exception_shortage_and_not_arrived(
    client,
    auth_headers,
    monkeypatch,
):
    ship_no = f"H{uuid.uuid4().hex[:8].upper()}"
    manifest_id, ticket = _prepare_manifest(client, auth_headers, ship_no, quantity=4)
    plan = client.put(
        f"/api/shipyard/inbound/tickets/{ticket['ticket_id']}/pallet-plan",
        json={
            "expected_pallet_count": 3,
            "expected_tag_suffixes": ["1-1", "1-2", "1-3"],
        },
        headers=auth_headers,
    )
    assert plan.status_code == 200, plan.get_json()
    batch = _create_batch(client, auth_headers, manifest_id=manifest_id)
    monkeypatch.setattr(
        inbound_registration_service,
        "recognize_label_image",
        _fake_ocr("1-1"),
    )
    normal = _upload_scan(
        client,
        auth_headers,
        batch["batch_id"],
        suffix="1-1",
        actual_quantity=2,
    )
    unqualified = _upload_scan(
        client,
        auth_headers,
        batch["batch_id"],
        suffix="1-2",
        actual_quantity=1,
        quality_status="UNQUALIFIED",
        quality_reason="破损",
    )
    _assign(
        client,
        auth_headers,
        batch["batch_id"],
        normal["scan_id"],
        allocation_type="NORMAL",
        ticket_id=ticket["ticket_id"],
    )
    _assign(
        client,
        auth_headers,
        batch["batch_id"],
        unqualified["scan_id"],
        allocation_type="NORMAL",
        ticket_id=ticket["ticket_id"],
    )
    _finalize(client, auth_headers, batch["batch_id"])

    item = _find_ticket(client, auth_headers, ticket["ticket_no"])
    assert item["declared_quantity"] == "4.000"
    assert item["received_quantity"] == "2.000"
    assert item["on_hand_quantity"] == "2.000"
    assert item["shortage_quantity"] == "2.000"
    assert item["status"] == "PARTIAL"
    assert "SHORTAGE" in item["exception_types"]
    assert "UNQUALIFIED" in item["exception_types"]
    assert item["expected_tag_suffixes"] == ["1-1", "1-2", "1-3"]

    by_suffix = {entry["tag_suffix"]: entry for entry in item["suffixes"]}
    assert by_suffix["1-1"]["status"] == "IN_STOCK"
    assert by_suffix["1-1"]["exception_types"] == []
    assert by_suffix["1-1"]["actual_quantity"] == 2
    assert by_suffix["1-1"]["quality_status"] == "QUALIFIED"
    assert by_suffix["1-1"]["record_source"] == "FORMAL_PALLET"

    assert by_suffix["1-2"]["status"] == "EXCEPTION"
    assert by_suffix["1-2"]["exception_types"] == ["UNQUALIFIED"]
    assert by_suffix["1-2"]["actual_quantity"] == 1
    assert by_suffix["1-2"]["quality_status"] == "UNQUALIFIED"
    assert by_suffix["1-2"]["record_source"] == "STAGE1_SCAN"

    assert by_suffix["1-3"]["status"] == "NOT_ARRIVED"
    assert by_suffix["1-3"]["exception_types"] == ["SHORTAGE"]
    assert by_suffix["1-3"]["actual_quantity"] is None


def test_ticket_status_shows_over_exception(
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
        _fake_ocr("1-1"),
    )
    scan = _upload_scan(
        client,
        auth_headers,
        batch["batch_id"],
        suffix="1-1",
        actual_quantity=6,
    )
    _assign(
        client,
        auth_headers,
        batch["batch_id"],
        scan["scan_id"],
        allocation_type="OVER",
        ticket_id=ticket["ticket_id"],
    )
    _finalize(client, auth_headers, batch["batch_id"])
    item = _find_ticket(client, auth_headers, ticket["ticket_no"])
    assert item["received_quantity"] == "0.000"
    assert item["shortage_quantity"] == "4.000"
    assert "OVER" in item["exception_types"]
    assert "SHORTAGE" in item["exception_types"]
    entry = next(
        entry for entry in item["suffixes"] if entry["tag_suffix"] == "1-1"
    )
    assert entry["status"] == "EXCEPTION"
    assert entry["exception_types"] == ["OVER"]
    assert entry["actual_quantity"] == 6
    assert entry["record_source"] == "STAGE1_SCAN"


def test_ticket_status_maps_old_pallet_states(client, auth_headers):
    ship_no = f"H{uuid.uuid4().hex[:8].upper()}"
    _manifest_id, ticket = _prepare_manifest(
        client, auth_headers, ship_no, quantity=10
    )
    statuses = [
        ("1-1", "EXPECTED"),
        ("1-2", "RECEIVED"),
        ("1-3", "STORED"),
        ("1-4", "OUTBOUND"),
        ("1-5", "EXCEPTION"),
    ]
    for suffix, status in statuses:
        _sql_exec(
            """
            INSERT INTO shipyard_pallet_units
                (ticket_id, tag_suffix, label_fields, status)
            VALUES (%s, %s, '{}'::jsonb, %s)
            """,
            (ticket["ticket_id"], suffix, status),
        )
    item = _find_ticket(client, auth_headers, ticket["ticket_no"])
    by_suffix = {entry["tag_suffix"]: entry for entry in item["suffixes"]}
    expected_status = {
        "1-1": "NOT_ARRIVED",
        "1-2": "PENDING",
        "1-3": "IN_STOCK",
        "1-4": "OUTBOUND",
        "1-5": "EXCEPTION",
    }
    for suffix, status in expected_status.items():
        entry = by_suffix[suffix]
        assert entry["status"] == status
        assert entry["record_source"] == "FORMAL_PALLET"
        assert entry["actual_quantity"] is None
        assert entry["location_path"] == item["location_path"]


def test_ticket_status_does_not_report_quarantined_pallet_as_in_stock(
    client,
    auth_headers,
):
    ship_no = f"H{uuid.uuid4().hex[:8].upper()}"
    _manifest_id, ticket = _prepare_manifest(
        client, auth_headers, ship_no, quantity=4
    )
    _sql_exec(
        """
        INSERT INTO shipyard_pallet_units
            (ticket_id, tag_suffix, label_fields, status)
        VALUES (%s, '3-1', '{}'::jsonb, 'STORED')
        """,
        (ticket["ticket_id"],),
    )
    _sql_exec(
        "UPDATE shipyard_cargo_tickets SET status = 'QUARANTINED'"
        " WHERE ticket_id = %s",
        (ticket["ticket_id"],),
    )
    item = _find_ticket(client, auth_headers, ticket["ticket_no"])
    entry = next(
        entry for entry in item["suffixes"] if entry["tag_suffix"] == "3-1"
    )
    assert entry["status"] == "EXCEPTION"
    assert entry["exception_types"] == ["UNQUALIFIED"]
    assert entry["record_source"] == "FORMAL_PALLET"


def test_ticket_status_keeps_duplicate_suffix_records_and_falls_back(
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
        _fake_ocr("2-2"),
    )
    first = _upload_scan(
        client,
        auth_headers,
        batch["batch_id"],
        suffix="2-2",
        actual_quantity=1,
    )
    second = _upload_scan(
        client,
        auth_headers,
        batch["batch_id"],
        suffix="2-2",
        actual_quantity=2,
    )
    for scan in (first, second):
        _assign(
            client,
            auth_headers,
            batch["batch_id"],
            scan["scan_id"],
            allocation_type="NORMAL",
            ticket_id=ticket["ticket_id"],
        )
    item = _find_ticket(client, auth_headers, ticket["ticket_no"])
    assert item["expected_tag_suffixes"] == []
    duplicates = [
        entry for entry in item["suffixes"] if entry["tag_suffix"] == "2-2"
    ]
    assert len(duplicates) == 2
    assert {entry["actual_quantity"] for entry in duplicates} == {1, 2}
    assert all(entry["status"] == "PENDING" for entry in duplicates)
    assert all(entry["record_source"] == "STAGE1_SCAN" for entry in duplicates)
    assert {entry["scan_id"] for entry in duplicates} == {
        first["scan_id"],
        second["scan_id"],
    }


def test_ticket_status_search_pagination_and_read_only(client, auth_headers):
    ship_no = f"H{uuid.uuid4().hex[:8].upper()}"
    for drawing in ("D-001", "D-002"):
        create_binding(client, auth_headers, ship_no, drawing=drawing)
    create_zone_mapping(client, auth_headers, ship_no)
    preview = upload_manifest(
        client,
        auth_headers,
        manifest_bytes(ship_no),
        manifest_no=f"IN-103P-{uuid.uuid4().hex[:10]}",
    )
    assert preview.status_code == 201, preview.get_json()
    manifest_id = preview.get_json()["manifest"]["manifest_id"]
    tickets = confirm_manifest(client, auth_headers, manifest_id)["tickets"]
    batch = _create_batch(client, auth_headers, manifest_id=manifest_id)
    unique_suffix = f"{uuid.uuid4().int % 90000 + 10000}-{uuid.uuid4().int % 90 + 9}"
    scan = _upload_scan(
        client,
        auth_headers,
        batch["batch_id"],
        suffix=unique_suffix,
        actual_quantity=1,
    )
    _assign(
        client,
        auth_headers,
        batch["batch_id"],
        scan["scan_id"],
        allocation_type="NORMAL",
        ticket_id=tickets[0]["ticket_id"],
    )

    counts_before = {
        table: _table_count(table)
        for table in (
            "audit_log",
            "shipyard_inbound_exceptions",
            "shipyard_stock_ledger",
            "shipyard_pallet_units",
            "shipyard_receipts",
            "shipyard_cargo_tickets",
        )
    }
    by_ship = _status(client, auth_headers, warehouse_id=1, q=ship_no, limit=1)
    assert by_ship.status_code == 200, by_ship.get_json()
    first_page = by_ship.get_json()
    assert first_page["total"] == 2
    assert first_page["limit"] == 1
    assert first_page["offset"] == 0
    assert len(first_page["items"]) == 1
    second_page = _status(
        client, auth_headers, warehouse_id=1, q=ship_no, limit=1, offset=1
    )
    assert second_page.status_code == 200, second_page.get_json()
    assert second_page.get_json()["total"] == 2
    assert (
        second_page.get_json()["items"][0]["ticket_id"]
        != first_page["items"][0]["ticket_id"]
    )
    by_drawing = _status(
        client, auth_headers, warehouse_id=1, q="D-002", limit=10
    )
    assert by_drawing.status_code == 200, by_drawing.get_json()
    assert any(
        item["ship_no"] == ship_no
        and item["production_drawing_no"] == "D-002"
        for item in by_drawing.get_json()["items"]
    )
    by_suffix = _status(
        client,
        auth_headers,
        warehouse_id=1,
        q=unique_suffix,
        limit=10,
    )
    assert by_suffix.status_code == 200, by_suffix.get_json()
    assert any(
        item["ticket_id"] == tickets[0]["ticket_id"]
        for item in by_suffix.get_json()["items"]
    )
    empty = _status(
        client,
        auth_headers,
        warehouse_id=1,
        q=f"NO-SUCH-{uuid.uuid4().hex}",
        limit=10,
    )
    assert empty.status_code == 200, empty.get_json()
    assert empty.get_json()["items"] == []
    assert empty.get_json()["total"] == 0

    counts_after = {table: _table_count(table) for table in counts_before}
    assert counts_after == counts_before


def test_ticket_status_roles_and_invalid_warehouse(client, auth_headers):
    for role in ("SHIPYARD_MANAGER", "RECEIVER", "OUTBOUND", "VIEWER"):
        headers = _create_role_user(
            client,
            auth_headers,
            role=role,
            page_keys=[],
            warehouse_ids=[1],
        )
        response = _status(client, headers, warehouse_id=1, limit=1)
        assert response.status_code == 200, (role, response.get_json())

    user = _create_role_user(
        client,
        auth_headers,
        role="USER",
        page_keys=[],
        warehouse_ids=[1],
    )
    denied = _status(client, user, warehouse_id=1, limit=1)
    assert denied.status_code == 403
    assert denied.get_json()["error"] == "role_forbidden"

    scoped = _create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=[],
        warehouse_ids=[2],
    )
    cross = _status(client, scoped, warehouse_id=1, limit=1)
    assert cross.status_code == 403
    assert cross.get_json() == {"error": "Access denied for this warehouse"}

    invalid = client.get(f"{STATUS_URL}?warehouse_id=abc", headers=auth_headers)
    assert invalid.status_code == 400
    assert invalid.get_json() == {"error": "invalid_warehouse_id"}
    missing = _status(client, auth_headers, warehouse_id=9999)
    assert missing.status_code == 400
    assert missing.get_json()["error"] == "invalid_warehouse_id"
    bad_limit = _status(client, auth_headers, warehouse_id=1, limit=0)
    assert bad_limit.status_code == 400
    assert bad_limit.get_json() == {"error": "invalid_limit"}
    bad_offset = _status(client, auth_headers, warehouse_id=1, offset=-1)
    assert bad_offset.status_code == 400
    assert bad_offset.get_json() == {"error": "invalid_offset"}


def test_no_ticket_group_is_not_attached_to_a_ticket(client, auth_headers):
    batch = _create_batch(client, auth_headers, source="NO_TICKET")
    suffix = f"{uuid.uuid4().int % 900000 + 100000}-{uuid.uuid4().int % 90 + 9}"
    scan = _upload_scan(
        client,
        auth_headers,
        batch["batch_id"],
        suffix=suffix,
        actual_quantity=1,
    )
    _assign(
        client,
        auth_headers,
        batch["batch_id"],
        scan["scan_id"],
        allocation_type="NO_TICKET",
    )
    _finalize(client, auth_headers, batch["batch_id"])
    response = _status(
        client,
        auth_headers,
        warehouse_id=1,
        q=suffix,
        limit=10,
    )
    assert response.status_code == 200, response.get_json()
    assert response.get_json()["items"] == []
    assert response.get_json()["total"] == 0


def test_ticket_status_suffix_search_excludes_void_scans_and_void_batches(
    client,
    auth_headers,
    monkeypatch,
):
    ship_no = f"H{uuid.uuid4().hex[:8].upper()}"
    manifest_id, ticket = _prepare_manifest(client, auth_headers, ship_no, quantity=4)
    monkeypatch.setattr(
        inbound_registration_service,
        "recognize_label_image",
        _fake_ocr("9-1"),
    )
    batches = [
        _create_batch(client, auth_headers, manifest_id=manifest_id)
        for _ in range(3)
    ]
    suffixes = [
        f"{uuid.uuid4().int % 900000 + 100000}-{index}"
        for index in (1, 2, 3)
    ]
    scans = []
    for batch, suffix in zip(batches, suffixes):
        scan = _upload_scan(
            client,
            auth_headers,
            batch["batch_id"],
            suffix=suffix,
            actual_quantity=1,
        )
        _assign(
            client,
            auth_headers,
            batch["batch_id"],
            scan["scan_id"],
            allocation_type="NORMAL",
            ticket_id=ticket["ticket_id"],
        )
        scans.append(scan)

    voided = client.post(
        f"{BATCHES_URL}/{batches[1]['batch_id']}/scan-pallets/"
        f"{scans[1]['scan_id']}/void",
        json={"reason": "重复扫描"},
        headers=auth_headers,
    )
    assert voided.status_code == 200, voided.get_json()
    _sql_exec(
        "UPDATE shipyard_receipt_batches SET status = 'VOID' WHERE batch_id = %s",
        (batches[2]["batch_id"],),
    )

    active = _status(
        client,
        auth_headers,
        warehouse_id=1,
        q=suffixes[0],
        limit=10,
    )
    assert active.status_code == 200, active.get_json()
    active_items = [
        item
        for item in active.get_json()["items"]
        if item["ticket_id"] == ticket["ticket_id"]
    ]
    assert len(active_items) == 1
    assert suffixes[0] in {
        entry["tag_suffix"] for entry in active_items[0]["suffixes"]
    }

    for hidden_suffix in suffixes[1:]:
        hidden = _status(
            client,
            auth_headers,
            warehouse_id=1,
            q=hidden_suffix,
            limit=10,
        )
        assert hidden.status_code == 200, hidden.get_json()
        assert hidden.get_json()["items"] == []
        assert hidden.get_json()["total"] == 0

    item = _find_ticket(client, auth_headers, ticket["ticket_no"])
    visible_suffixes = {entry["tag_suffix"] for entry in item["suffixes"]}
    assert suffixes[0] in visible_suffixes
    assert suffixes[1] not in visible_suffixes
    assert suffixes[2] not in visible_suffixes

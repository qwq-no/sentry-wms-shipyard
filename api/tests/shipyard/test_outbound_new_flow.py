"""Outbound adaptation for two-stage inbound tickets (B109)."""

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
    outbound_manifest_bytes,
    single_line_manifest_bytes,
    upload_manifest,
    upload_outbound_manifest,
)

BATCHES_URL = "/api/shipyard/inbound/receipt-batches"
OUTBOUND_URL = "/api/shipyard/outbound/formal-manifests"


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


def _create_batch(client, headers, manifest_id):
    response = client.post(
        BATCHES_URL,
        json={"warehouse_id": 1, "manifest_id": manifest_id},
        headers=headers,
    )
    assert response.status_code == 201, response.get_json()
    return response.get_json()["batch"]


def _upload_scan(
    client,
    headers,
    batch_id,
    *,
    suffix,
    actual_quantity,
    quality="QUALIFIED",
    quality_reason=None,
    physical_bin_id=None,
):
    data = {"file": (BytesIO(PNG_BYTES), "label.png")}
    payload = {
        "actual_quantity": actual_quantity,
        "quality_status": quality,
        "quality_reason": quality_reason,
        "tag_suffix": suffix,
        "physical_bin_id": physical_bin_id,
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


def _assign(client, headers, batch_id, scan_id, *, allocation, ticket_id=None):
    body = {"allocation_type": allocation}
    if ticket_id is not None:
        body["ticket_id"] = ticket_id
    response = client.patch(
        f"{BATCHES_URL}/{batch_id}/scan-pallets/{scan_id}/assignment",
        json=body,
        headers=headers,
    )
    assert response.status_code == 200, response.get_json()


def _finalize(client, headers, batch_id):
    response = client.post(f"{BATCHES_URL}/{batch_id}/finalize", headers=headers)
    assert response.status_code == 200, response.get_json()


def _create_new_flow_ticket(
    client,
    headers,
    monkeypatch,
    *,
    quantity,
    expected_pallet_count,
    expected_tag_suffixes,
    scans,
    use_ticket_bin=False,
):
    ship_no = f"H{uuid.uuid4().hex[:8].upper()}"
    create_binding(client, headers, ship_no, drawing="D-001")
    create_zone_mapping(client, headers, ship_no)
    preview = upload_manifest(
        client,
        headers,
        single_line_manifest_bytes(
            ship_no,
            quantity=quantity,
            material_code="MAT-001",
            item_name="船用支架",
            item_spec="S-100",
            expected_pallet_count=expected_pallet_count,
            expected_tag_suffixes=expected_tag_suffixes,
        ),
        manifest_no=f"IN-109-{uuid.uuid4().hex[:10]}",
    )
    assert preview.status_code == 201, preview.get_json()
    manifest_id = preview.get_json()["manifest"]["manifest_id"]
    ticket = confirm_manifest(client, headers, manifest_id)["tickets"][0]
    ticket_bin_id = None
    if use_ticket_bin:
        ticket_bin_id = _sql_one(
            "SELECT assigned_bin_id FROM shipyard_cargo_tickets"
            " WHERE ticket_id = %s",
            (ticket["ticket_id"],),
        )[0]
    batch = _create_batch(client, headers, manifest_id)
    monkeypatch.setattr(
        inbound_registration_service,
        "recognize_label_image",
        _fake_ocr(),
    )
    for spec in scans:
        scan = _upload_scan(
            client,
            headers,
            batch["batch_id"],
            suffix=spec["suffix"],
            actual_quantity=spec["quantity"],
            quality=spec.get("quality", "QUALIFIED"),
            quality_reason=spec.get("quality_reason"),
            physical_bin_id=ticket_bin_id,
        )
        allocation = spec.get("allocation", "NORMAL")
        _assign(
            client,
            headers,
            batch["batch_id"],
            scan["scan_id"],
            allocation=allocation,
            ticket_id=None if allocation == "NO_TICKET" else ticket["ticket_id"],
        )
    _finalize(client, headers, batch["batch_id"])
    return ticket, ship_no


def _preview_outbound(
    client,
    headers,
    *,
    ship_no,
    demand_quantity,
    expected_pallet_count=None,
    suffixes=None,
):
    return upload_outbound_manifest(
        client,
        headers,
        outbound_manifest_bytes(
            factory_shipment_no=f"CX-{uuid.uuid4().hex[:12]}",
            ship_no=ship_no,
            material_code="MAT-001",
            item_name="船用支架",
            item_spec="S-100",
            demand_quantity=demand_quantity,
            expected_pallet_count=expected_pallet_count,
            suffixes=suffixes,
        ),
        file_name=f"outbound-{uuid.uuid4().hex}.xlsx",
    )


def _confirm_outbound(client, headers, manifest_id):
    response = client.post(
        f"{OUTBOUND_URL}/{manifest_id}/confirm",
        json={},
        headers=headers,
    )
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def test_new_flow_uses_actual_stored_pallets_for_candidate_and_task(
    client,
    auth_headers,
    monkeypatch,
):
    ticket, ship_no = _create_new_flow_ticket(
        client,
        auth_headers,
        monkeypatch,
        quantity=4,
        expected_pallet_count=3,
        expected_tag_suffixes="1-1、1-2、1-3",
        scans=[
            {"suffix": "1-1", "quantity": 2},
            {"suffix": "1-2", "quantity": 2},
        ],
    )
    ticket_row = _sql_one(
        """
        SELECT expected_pallet_count, on_hand_quantity, status
          FROM shipyard_cargo_tickets
         WHERE ticket_id = %s
        """,
        (ticket["ticket_id"],),
    )
    assert ticket_row[0] == 3
    assert str(ticket_row[1]) == "4.000"
    assert ticket_row[2] == "IN_STOCK"

    preview = _preview_outbound(
        client,
        auth_headers,
        ship_no=ship_no,
        demand_quantity=4,
    )
    assert preview.status_code == 201, preview.get_json()
    data = preview.get_json()
    line = data["lines"][0]
    candidate = next(
        item for item in line["candidates"] if item["ticket_id"] == ticket["ticket_id"]
    )
    assert candidate["eligible"] is True
    assert candidate["blocking_reason"] is None
    assert candidate["expected_pallet_count"] == 2
    assert set(candidate["tag_suffixes"]) == {"1-1", "1-2"}
    assert not any(
        item["code"] == "TICKET_NOT_OUTBOUND_READY"
        for item in line["diagnostics"]
    )
    assert data["validation"]["summary"]["task_count"] == 1
    task = line["tasks"][0]
    assert task["expected_pallet_count"] == 2
    assert set(task["tag_suffixes"]) == {"1-1", "1-2"}
    assert task["available_quantity"] == "4.000"

    confirmed = _confirm_outbound(
        client,
        auth_headers,
        data["manifest"]["manifest_id"],
    )
    assert len(confirmed["tasks"]) == 1
    confirmed_task = confirmed["tasks"][0]
    assert confirmed_task["expected_pallet_count"] == 2
    assert set(confirmed_task["expected_tag_suffixes"]) == {"1-1", "1-2"}
    assert confirmed_task["planned_quantity"] == "4.000"
    assert {pallet["tag_suffix"] for pallet in confirmed_task["pallets"]} == {
        "1-1",
        "1-2",
    }
    assert all(
        pallet["status"] == "STORED" for pallet in confirmed_task["pallets"]
    )


def test_new_flow_keeps_explicit_outbound_line_constraints(
    client,
    auth_headers,
    monkeypatch,
):
    ticket, ship_no = _create_new_flow_ticket(
        client,
        auth_headers,
        monkeypatch,
        quantity=4,
        expected_pallet_count=3,
        expected_tag_suffixes="1-1、1-2、1-3",
        scans=[
            {"suffix": "1-1", "quantity": 2},
            {"suffix": "1-2", "quantity": 2},
        ],
    )

    count_mismatch = _preview_outbound(
        client,
        auth_headers,
        ship_no=ship_no,
        demand_quantity=4,
        expected_pallet_count=3,
    )
    assert count_mismatch.status_code == 201, count_mismatch.get_json()
    count_line = count_mismatch.get_json()["lines"][0]
    assert count_line["tasks"] == []
    count_candidate = next(
        item
        for item in count_line["candidates"]
        if item["ticket_id"] == ticket["ticket_id"]
    )
    assert count_candidate["eligible"] is False
    assert count_candidate["blocking_reason"] == "库存托盘数与出库清单预计托盘数不一致"

    suffix_mismatch = _preview_outbound(
        client,
        auth_headers,
        ship_no=ship_no,
        demand_quantity=4,
        expected_pallet_count=2,
        suffixes="1-1、9-9",
    )
    assert suffix_mismatch.status_code == 201, suffix_mismatch.get_json()
    suffix_line = suffix_mismatch.get_json()["lines"][0]
    assert suffix_line["tasks"] == []
    suffix_candidate = next(
        item
        for item in suffix_line["candidates"]
        if item["ticket_id"] == ticket["ticket_id"]
    )
    assert suffix_candidate["eligible"] is False
    assert suffix_candidate["blocking_reason"] == "库存托盘后缀与出库清单不一致"

    matched = _preview_outbound(
        client,
        auth_headers,
        ship_no=ship_no,
        demand_quantity=4,
        expected_pallet_count=2,
        suffixes="1-1、1-2",
    )
    assert matched.status_code == 201, matched.get_json()
    assert matched.get_json()["validation"]["summary"]["task_count"] == 1
    assert matched.get_json()["lines"][0]["tasks"][0]["expected_pallet_count"] == 2


def test_partial_new_flow_ticket_uses_only_qualified_stored_pallets(
    client,
    auth_headers,
    monkeypatch,
):
    ticket, ship_no = _create_new_flow_ticket(
        client,
        auth_headers,
        monkeypatch,
        quantity=6,
        expected_pallet_count=5,
        expected_tag_suffixes="1-1、1-2、1-3、1-4、1-5",
        scans=[
            {"suffix": "1-1", "quantity": 2},
            {"suffix": "1-2", "quantity": 2},
            {
                "suffix": "1-3",
                "quantity": 1,
                "quality": "UNQUALIFIED",
                "quality_reason": "破损",
            },
            {"suffix": "1-4", "quantity": 3, "allocation": "OVER"},
            {"suffix": "1-5", "quantity": 1, "allocation": "NO_TICKET"},
        ],
    )
    ticket_row = _sql_one(
        """
        SELECT on_hand_quantity, received_quantity, status, shortage_status
          FROM shipyard_cargo_tickets
         WHERE ticket_id = %s
        """,
        (ticket["ticket_id"],),
    )
    assert str(ticket_row[0]) == "4.000"
    assert str(ticket_row[1]) == "4.000"
    assert ticket_row[2] == "PARTIAL"
    stored = _sql_one(
        """
        SELECT array_agg(tag_suffix ORDER BY tag_suffix)
          FROM shipyard_pallet_units
         WHERE ticket_id = %s
        """,
        (ticket["ticket_id"],),
    )[0]
    assert set(stored) == {"1-1", "1-2"}

    too_large = _preview_outbound(
        client,
        auth_headers,
        ship_no=ship_no,
        demand_quantity=3,
    )
    assert too_large.status_code == 201, too_large.get_json()
    too_large_line = too_large.get_json()["lines"][0]
    assert too_large_line["tasks"] == []
    assert any(
        item["code"] == "WHOLE_TICKET_EXCEEDS_REMAINING_DEMAND"
        for item in too_large_line["diagnostics"]
    )

    preview = _preview_outbound(
        client,
        auth_headers,
        ship_no=ship_no,
        demand_quantity=4,
    )
    assert preview.status_code == 201, preview.get_json()
    data = preview.get_json()
    line = data["lines"][0]
    task = line["tasks"][0]
    assert task["ticket_id"] == ticket["ticket_id"]
    assert task["available_quantity"] == "4.000"
    assert task["expected_pallet_count"] == 2
    assert set(task["tag_suffixes"]) == {"1-1", "1-2"}
    assert {pallet["tag_suffix"] for pallet in task["pallets"]} == {"1-1", "1-2"}
    assert all(pallet["status"] == "STORED" for pallet in task["pallets"])

    confirmed = _confirm_outbound(
        client,
        auth_headers,
        data["manifest"]["manifest_id"],
    )
    assert len(confirmed["tasks"]) == 1
    confirmed_task = confirmed["tasks"][0]
    assert confirmed_task["planned_quantity"] == "4.000"
    assert set(confirmed_task["expected_tag_suffixes"]) == {"1-1", "1-2"}
    assert {pallet["tag_suffix"] for pallet in confirmed_task["pallets"]} == {
        "1-1",
        "1-2",
    }


def test_accepted_over_exception_stock_can_be_used_by_outbound(
    client,
    auth_headers,
    monkeypatch,
):
    ticket, ship_no = _create_new_flow_ticket(
        client,
        auth_headers,
        monkeypatch,
        quantity=4,
        expected_pallet_count=1,
        expected_tag_suffixes="1-1",
        scans=[
            {
                "suffix": "1-1",
                "quantity": 6,
                "allocation": "OVER",
            }
        ],
        use_ticket_bin=True,
    )
    exception_id = _sql_one(
        """
        SELECT exception_id
          FROM shipyard_inbound_exceptions
         WHERE ticket_id = %s
           AND exception_type = 'OVER'
           AND status = 'OPEN'
        """,
        (ticket["ticket_id"],),
    )[0]
    accepted = client.post(
        f"/api/shipyard/inbound/exceptions/{exception_id}/process",
        json={
            "handling_method": "ACCEPT_OVER",
            "note": "超收入库后出库验证",
        },
        headers=auth_headers,
    )
    assert accepted.status_code == 200, accepted.get_json()

    stock = _sql_one(
        """
        SELECT received_quantity, on_hand_quantity, status
          FROM shipyard_cargo_tickets
         WHERE ticket_id = %s
        """,
        (ticket["ticket_id"],),
    )
    assert (str(stock[0]), str(stock[1]), stock[2]) == (
        "6.000",
        "6.000",
        "IN_STOCK",
    )

    preview = _preview_outbound(
        client,
        auth_headers,
        ship_no=ship_no,
        demand_quantity=6,
    )
    assert preview.status_code == 201, preview.get_json()
    data = preview.get_json()
    line = data["lines"][0]
    candidate = next(
        item
        for item in line["candidates"]
        if item["ticket_id"] == ticket["ticket_id"]
    )
    assert candidate["eligible"] is True
    assert candidate["blocking_reason"] is None
    assert candidate["available_quantity"] == "6.000"
    task = line["tasks"][0]
    assert task["ticket_id"] == ticket["ticket_id"]
    assert task["expected_pallet_count"] == 1
    assert task["tag_suffixes"] == ["1-1"]

    confirmed = _confirm_outbound(
        client,
        auth_headers,
        data["manifest"]["manifest_id"],
    )
    assert len(confirmed["tasks"]) == 1
    assert confirmed["tasks"][0]["planned_quantity"] == "6.000"
    assert {
        pallet["tag_suffix"] for pallet in confirmed["tasks"][0]["pallets"]
    } == {"1-1"}


def test_exception_stock_action_is_blocked_by_active_outbound_task(
    client,
    auth_headers,
    monkeypatch,
):
    ticket, ship_no = _create_new_flow_ticket(
        client,
        auth_headers,
        monkeypatch,
        quantity=4,
        expected_pallet_count=1,
        expected_tag_suffixes="1-1",
        scans=[{"suffix": "1-1", "quantity": 4}],
        use_ticket_bin=True,
    )
    preview = _preview_outbound(
        client,
        auth_headers,
        ship_no=ship_no,
        demand_quantity=4,
    )
    assert preview.status_code == 201, preview.get_json()
    data = preview.get_json()
    confirmed = _confirm_outbound(
        client,
        auth_headers,
        data["manifest"]["manifest_id"],
    )
    assert confirmed["tasks"][0]["ticket_id"] == ticket["ticket_id"]

    # Keep the active task but make a second batch's assignment pass its
    # ticket-status gate, so the active-task guard is exercised directly.
    _sql_exec(
        "UPDATE shipyard_cargo_tickets SET status = 'IN_STOCK'"
        " WHERE ticket_id = %s",
        (ticket["ticket_id"],),
    )
    manifest_id = _sql_one(
        """
        SELECT l.manifest_id
          FROM shipyard_cargo_tickets t
          JOIN shipyard_inbound_lines l ON l.line_id = t.inbound_line_id
         WHERE t.ticket_id = %s
        """,
        (ticket["ticket_id"],),
    )[0]
    bin_id = _sql_one(
        "SELECT assigned_bin_id FROM shipyard_cargo_tickets"
        " WHERE ticket_id = %s",
        (ticket["ticket_id"],),
    )[0]
    batch = _create_batch(client, auth_headers, manifest_id)
    monkeypatch.setattr(
        inbound_registration_service,
        "recognize_label_image",
        _fake_ocr("2-2"),
    )
    scan = _upload_scan(
        client,
        auth_headers,
        batch["batch_id"],
        suffix="2-2",
        actual_quantity=1,
        physical_bin_id=bin_id,
    )
    _assign(
        client,
        auth_headers,
        batch["batch_id"],
        scan["scan_id"],
        allocation="OVER",
        ticket_id=ticket["ticket_id"],
    )
    _finalize(client, auth_headers, batch["batch_id"])
    exception_id = _sql_one(
        """
        SELECT exception_id
          FROM shipyard_inbound_exceptions
         WHERE ticket_id = %s
           AND exception_type = 'OVER'
           AND status = 'OPEN'
        """,
        (ticket["ticket_id"],),
    )[0]
    denied = client.post(
        f"/api/shipyard/inbound/exceptions/{exception_id}/process",
        json={
            "handling_method": "ACCEPT_OVER",
            "note": "活跃出库任务应阻止入库",
        },
        headers=auth_headers,
    )
    assert denied.status_code == 409, denied.get_json()
    assert denied.get_json()["error"] == "ticket_state_conflict"
    assert _sql_one(
        "SELECT COUNT(*) FROM shipyard_pallet_units"
        " WHERE scan_pallet_id = %s",
        (scan["scan_id"],),
    )[0] == 0

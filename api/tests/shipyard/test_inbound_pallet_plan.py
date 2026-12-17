"""Inbound pallet plan, receipt suffix checks and bin occupancy (B94)."""

from __future__ import annotations

import uuid
from io import BytesIO

import pytest
from db_test_context import get_raw_connection
from shipyard.helpers import (
    PNG_BYTES,
    confirm_manifest,
    create_binding,
    create_zone_mapping,
    single_line_manifest_bytes,
    upload_manifest,
    workbook_bytes,
)

from services.shipyard import receipt_service
from services.shipyard.label_ocr import LabelOcrResult
from services.shipyard.manifest_parser import ManifestParseError, parse_inbound_workbook

RECEIPTS_URL = "/api/shipyard/inbound/tickets/{ticket_id}/receipts"
PALLET_PLAN_URL = "/api/shipyard/inbound/tickets/{ticket_id}/pallet-plan"
BINS_URL = "/api/shipyard/inventory/bins"
BIN_DETAIL_URL = "/api/shipyard/inventory/bins/{bin_id}"


def _sql(query, params=None):
    connection = get_raw_connection()
    cursor = connection.cursor()
    cursor.execute(query, params)
    rows = cursor.fetchall() if cursor.description is not None else []
    cursor.close()
    return rows


def _login(client, username, password):
    response = client.post(
        "/api/auth/login",
        json={"username": username, "password": password},
    )
    assert response.status_code == 200, response.get_json()
    return {"Authorization": f"Bearer {response.get_json()['token']}"}


def _create_role_user(client, admin_headers, *, role, page_keys, warehouse_ids):
    username = f"plan-{uuid.uuid4().hex[:12]}"
    password = "RoleDemo2026!"
    created = client.post(
        "/api/admin/users",
        json={
            "username": username,
            "password": password,
            "full_name": f"{role} pallet plan",
            "role": role,
            "warehouse_ids": warehouse_ids,
        },
        headers=admin_headers,
    )
    assert created.status_code == 201, created.get_json()
    permissions = client.put(
        f"/api/admin/users/{created.get_json()['user_id']}/permissions",
        json={"page_keys": page_keys},
        headers=admin_headers,
    )
    assert permissions.status_code == 200, permissions.get_json()
    return _login(client, username, password)


def _create_bin(warehouse_id):
    suffix = uuid.uuid4().hex[:8].upper()
    zone_code = f"ZP{suffix}"
    bin_code = f"BP{suffix}"
    zone_id = _sql(
        """
        INSERT INTO zones
            (warehouse_id, zone_code, zone_name, zone_type, is_active)
        VALUES (%s, %s, %s, 'STORAGE', TRUE)
        RETURNING zone_id
        """,
        (warehouse_id, zone_code, f"{zone_code} 区域"),
    )[0][0]
    bin_id = _sql(
        """
        INSERT INTO bins
            (zone_id, warehouse_id, bin_code, bin_barcode, bin_type,
             is_active, external_id)
        VALUES (%s, %s, %s, %s, 'Pickable', TRUE, gen_random_uuid())
        RETURNING bin_id
        """,
        (zone_id, warehouse_id, bin_code, bin_code),
    )[0][0]
    return {"bin_id": bin_id, "bin_code": bin_code, "zone_code": zone_code}


def _planned_ticket(
    client,
    headers,
    ship_no,
    *,
    quantity=4,
    expected_pallet_count=2,
    expected_tag_suffixes="1-1、1-2",
    material_code="MAT-PLAN",
    item_name="船用支架",
    item_spec="S-PLAN",
):
    create_binding(client, headers, ship_no, drawing="D-001")
    create_zone_mapping(client, headers, ship_no)
    preview = upload_manifest(
        client,
        headers,
        single_line_manifest_bytes(
            ship_no,
            quantity=quantity,
            material_code=material_code,
            item_name=item_name,
            item_spec=item_spec,
            expected_pallet_count=expected_pallet_count,
            expected_tag_suffixes=expected_tag_suffixes,
        ),
        manifest_no=f"IN-PLAN-{uuid.uuid4().hex[:10]}",
    )
    assert preview.status_code == 201, preview.get_json()
    details = preview.get_json()
    ticket = confirm_manifest(
        client, headers, details["manifest"]["manifest_id"]
    )["tickets"][0]
    return details, ticket


def _labels(ship_no, suffixes, *, quantity=4, material_code="MAT-PLAN"):
    return [
        LabelOcrResult(
            provider="baidu",
            raw_text="",
            raw_lines=[],
            fields={
                "ship_no": ship_no,
                "engineering_no": ship_no,
                "production_drawing_no": "D-001",
                "material_code": material_code,
                "item_name": "船用支架",
                "item_spec": "S-PLAN",
                "batch_no": f"{ship_no}-BATCH-1",
                "tag_suffix": suffix,
                "label_quantity": str(quantity),
            },
            confidence=0.98,
        )
        for suffix in suffixes
    ]


def _recognize(client, headers, ticket_id, monkeypatch, labels):
    monkeypatch.setattr(
        receipt_service,
        "recognize_label_image",
        lambda _content: labels.pop(0),
    )
    evidence = []
    responses = []
    for index in range(len(labels)):
        response = client.post(
            f"/api/shipyard/inbound/tickets/{ticket_id}/label-recognition",
            data={"file": (BytesIO(PNG_BYTES), f"label-{index}.png")},
            content_type="multipart/form-data",
            headers=headers,
        )
        assert response.status_code == 201, response.get_json()
        data = response.get_json()
        evidence.append(
            {
                "tag_suffix": data["recognized"]["tag_suffix"],
                "label_recognition_id": data["recognition"]["recognition_id"],
                "photo_id": data["photo"]["photo_id"],
            }
        )
        responses.append(data)
    return evidence, responses


def _receipt(client, headers, ticket_id, *, quantity, evidence):
    return client.post(
        RECEIPTS_URL.format(ticket_id=ticket_id),
        json={
            "idempotency_key": f"receipt-{uuid.uuid4()}",
            "received_quantity": quantity,
            "client_device_id": "WX-TEST",
            "pallets": evidence,
        },
        headers=headers,
    )


def _plan_rows(ship_no):
    return workbook_bytes(
        [
            ["测试船舶配件有限公司"],
            ["2026舾装件发货清单"],
            [
                "序号",
                "船号",
                "品名",
                "图名",
                "件数",
                "预计托盘数",
                "托盘后缀",
            ],
            ["1", ship_no, "舾装件", "制作图A", 4, 2, "1-1、1-2"],
            ["2", ship_no, "舾装件", "制作图B", 3, None, "2-1、2-2"],
        ]
    )


def test_inbound_parser_reads_optional_plan_and_derives_count():
    parsed = parse_inbound_workbook(_plan_rows("HPLAN1"))
    assert parsed.lines[0].expected_pallet_count == 2
    assert parsed.lines[0].expected_tag_suffixes == ("1-1", "1-2")
    # Suffix-only rows derive the count from the list.
    assert parsed.lines[1].expected_pallet_count == 2
    assert parsed.lines[1].expected_tag_suffixes == ("2-1", "2-2")

    no_plan = workbook_bytes(
        [
            ["测试船舶配件有限公司"],
            ["2026舾装件发货清单"],
            ["序号", "船号", "品名", "图名", "件数"],
            ["1", "HPLAN2", "舾装件", "制作图A", 4],
        ]
    )
    parsed_no_plan = parse_inbound_workbook(no_plan)
    assert parsed_no_plan.lines[0].expected_pallet_count is None
    assert parsed_no_plan.lines[0].expected_tag_suffixes == ()


@pytest.mark.parametrize(
    ("count", "suffixes", "code"),
    [
        ("abc", "1-1", "INVALID_EXPECTED_PALLET_COUNT"),
        (2, "1-0", "INVALID_TAG_SUFFIXES"),
        (2, "1-1、1-1", "INVALID_TAG_SUFFIXES"),
        (3, "1-1、1-2", "PALLET_SUFFIX_COUNT_MISMATCH"),
    ],
)
def test_inbound_parser_rejects_invalid_plan_values(count, suffixes, code):
    content = workbook_bytes(
        [
            ["测试船舶配件有限公司"],
            ["2026舾装件发货清单"],
            [
                "序号",
                "船号",
                "品名",
                "图名",
                "件数",
                "预计托盘数",
                "托盘后缀",
            ],
            ["1", "HPLAN3", "舾装件", "制作图A", 4, count, suffixes],
        ]
    )
    with pytest.raises(ManifestParseError) as exc_info:
        parse_inbound_workbook(content)
    assert exc_info.value.diagnostics[0]["code"] == code


def test_preview_confirm_and_ticket_queries_expose_the_plan(client, auth_headers):
    details, ticket = _planned_ticket(client, auth_headers, "HPLAN4")
    assert details["lines"][0]["expected_pallet_count"] == 2
    assert details["lines"][0]["expected_tag_suffixes"] == ["1-1", "1-2"]

    manifest = client.get(
        f"/api/shipyard/inbound/manifests/{details['manifest']['manifest_id']}",
        headers=auth_headers,
    )
    assert manifest.status_code == 200, manifest.get_json()
    manifest_ticket = manifest.get_json()["tickets"][0]
    assert manifest_ticket["expected_pallet_count"] == 2
    assert manifest_ticket["expected_tag_suffixes"] == ["1-1", "1-2"]

    listing = client.get(
        "/api/shipyard/inventory/tickets?warehouse_id=1",
        headers=auth_headers,
    )
    assert listing.status_code == 200
    listed = next(
        item
        for item in listing.get_json()["items"]
        if item["ticket_id"] == ticket["ticket_id"]
    )
    assert listed["expected_pallet_count"] == 2
    assert listed["expected_tag_suffixes"] == ["1-1", "1-2"]

    detail = client.get(
        f"/api/shipyard/inventory/tickets/{ticket['ticket_id']}"
        "?warehouse_id=1",
        headers=auth_headers,
    )
    assert detail.status_code == 200
    assert detail.get_json()["expected_tag_suffixes"] == ["1-1", "1-2"]


def test_pallet_plan_endpoint_updates_plan_without_touching_stock(
    client, auth_headers
):
    _details, ticket = _planned_ticket(
        client,
        auth_headers,
        "HPLAN5",
        expected_pallet_count=None,
        expected_tag_suffixes=None,
    )
    response = client.put(
        PALLET_PLAN_URL.format(ticket_id=ticket["ticket_id"]),
        json={
            "expected_pallet_count": 2,
            "expected_tag_suffixes": [" 1-1 ", "1-2"],
        },
        headers=auth_headers,
    )
    assert response.status_code == 200, response.get_json()
    payload = response.get_json()["ticket"]
    assert payload["expected_pallet_count"] == 2
    assert payload["expected_tag_suffixes"] == ["1-1", "1-2"]
    assert payload["status"] == "EXPECTED"
    assert payload["declared_quantity"] == "4.000"
    assert payload["received_quantity"] == "0.000"
    assert payload["on_hand_quantity"] == "0.000"
    assert payload["pallet_count"] == 0

    audit = _sql(
        """
        SELECT details
          FROM audit_log
         WHERE action_type = 'SHIPYARD_TICKET_PALLET_PLAN_UPDATED'
           AND details->>'ticket_id' = %s
        """,
        (ticket["ticket_id"],),
    )
    assert len(audit) == 1
    details = audit[0][0]
    assert details["ticket_no"] == ticket["ticket_no"]
    assert details["old_expected_pallet_count"] is None
    assert details["old_expected_tag_suffixes"] == []
    assert details["new_expected_pallet_count"] == 2
    assert details["new_expected_tag_suffixes"] == ["1-1", "1-2"]

    invalid = client.put(
        PALLET_PLAN_URL.format(ticket_id=ticket["ticket_id"]),
        json={
            "expected_pallet_count": 2,
            "expected_tag_suffixes": ["1-1", "abc"],
        },
        headers=auth_headers,
    )
    assert invalid.status_code == 400
    mismatch = client.put(
        PALLET_PLAN_URL.format(ticket_id=ticket["ticket_id"]),
        json={
            "expected_pallet_count": 3,
            "expected_tag_suffixes": ["1-1", "1-2"],
        },
        headers=auth_headers,
    )
    assert mismatch.status_code == 400


def test_pallet_plan_permissions_and_status_guard(client, auth_headers):
    _details, ticket = _planned_ticket(
        client,
        auth_headers,
        "HPLAN6",
        expected_pallet_count=None,
        expected_tag_suffixes=None,
    )
    manager = _create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    body = {"expected_pallet_count": 2, "expected_tag_suffixes": ["1-1", "1-2"]}
    ok = client.put(
        PALLET_PLAN_URL.format(ticket_id=ticket["ticket_id"]),
        json=body,
        headers=manager,
    )
    assert ok.status_code == 200, ok.get_json()

    no_page = _create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["dashboard"],
        warehouse_ids=[1],
    )
    denied_page = client.put(
        PALLET_PLAN_URL.format(ticket_id=ticket["ticket_id"]),
        json=body,
        headers=no_page,
    )
    assert denied_page.status_code == 403
    assert denied_page.get_json()["error"] == "Permission denied"

    receiver = _create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    denied_role = client.put(
        PALLET_PLAN_URL.format(ticket_id=ticket["ticket_id"]),
        json=body,
        headers=receiver,
    )
    assert denied_role.status_code == 403
    assert denied_role.get_json()["error"] == "role_forbidden"

    other_warehouse_manager = _create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["inbound"],
        warehouse_ids=[2],
    )
    denied_warehouse = client.put(
        PALLET_PLAN_URL.format(ticket_id=ticket["ticket_id"]),
        json=body,
        headers=other_warehouse_manager,
    )
    assert denied_warehouse.status_code == 403
    assert denied_warehouse.get_json()["error"] == "Access denied for this warehouse"

    _sql(
        "UPDATE shipyard_cargo_tickets SET status = 'IN_STOCK' WHERE ticket_id = %s",
        (ticket["ticket_id"],),
    )
    state = client.put(
        PALLET_PLAN_URL.format(ticket_id=ticket["ticket_id"]),
        json=body,
        headers=auth_headers,
    )
    assert state.status_code == 409
    assert state.get_json()["error"] == "ticket_state_conflict"


def test_pallet_plan_keeps_registered_pallets(client, auth_headers, monkeypatch):
    ship_no = "HPLAN7"
    _details, ticket = _planned_ticket(client, auth_headers, ship_no)
    evidence, _ = _recognize(
        client, auth_headers, ticket["ticket_id"], monkeypatch, _labels(ship_no, ("1-1",))
    )
    partial = _receipt(
        client, auth_headers, ticket["ticket_id"], quantity=2, evidence=evidence
    )
    assert partial.status_code == 200, partial.get_json()
    assert partial.get_json()["ticket"]["status"] == "PARTIAL"

    missing = client.put(
        PALLET_PLAN_URL.format(ticket_id=ticket["ticket_id"]),
        json={"expected_pallet_count": 1, "expected_tag_suffixes": ["1-2"]},
        headers=auth_headers,
    )
    assert missing.status_code == 400
    assert missing.get_json()["error"] == "shipyard_validation_error"
    assert "1-1" in missing.get_json()["missing_tag_suffixes"]

    kept = client.put(
        PALLET_PLAN_URL.format(ticket_id=ticket["ticket_id"]),
        json={"expected_pallet_count": 1, "expected_tag_suffixes": ["1-1"]},
        headers=auth_headers,
    )
    assert kept.status_code == 200, kept.get_json()


def test_receipt_rejects_suffix_outside_plan(client, auth_headers, monkeypatch):
    ship_no = "HPLAN8"
    _details, ticket = _planned_ticket(client, auth_headers, ship_no)
    evidence, responses = _recognize(
        client, auth_headers, ticket["ticket_id"], monkeypatch, _labels(ship_no, ("1-3",))
    )
    assert responses[0]["mismatches"][-1]["reason"] == "NOT_IN_PALLET_PLAN"
    rejected = _receipt(
        client, auth_headers, ticket["ticket_id"], quantity=4, evidence=evidence
    )
    assert rejected.status_code == 422, rejected.get_json()
    body = rejected.get_json()
    assert body["error"] == "pallet_validation_failed"
    assert body["message"] == "托盘后缀不在清单预计清单内"
    assert body["unexpected_tag_suffixes"] == ["1-3"]
    assert body["missing_tag_suffixes"] == []


def test_full_receipt_requires_all_planned_suffixes(client, auth_headers, monkeypatch):
    ship_no = "HPLAN9"
    _details, ticket = _planned_ticket(client, auth_headers, ship_no)
    evidence, _ = _recognize(
        client, auth_headers, ticket["ticket_id"], monkeypatch, _labels(ship_no, ("1-1",))
    )
    rejected = _receipt(
        client, auth_headers, ticket["ticket_id"], quantity=4, evidence=evidence
    )
    assert rejected.status_code == 422, rejected.get_json()
    details = rejected.get_json()
    assert details["missing_tag_suffixes"] == ["1-2"]
    assert details["unexpected_tag_suffixes"] == []
    row = _sql(
        "SELECT status, received_quantity FROM shipyard_cargo_tickets WHERE ticket_id = %s",
        (ticket["ticket_id"],),
    )[0]
    assert row[0] == "EXPECTED"
    assert str(row[1]) == "0.000"


def test_partial_receipt_does_not_require_all_planned_suffixes(
    client, auth_headers, monkeypatch
):
    ship_no = "HPLAN10"
    _details, ticket = _planned_ticket(client, auth_headers, ship_no)
    evidence, _ = _recognize(
        client, auth_headers, ticket["ticket_id"], monkeypatch, _labels(ship_no, ("1-1",))
    )
    partial = _receipt(
        client, auth_headers, ticket["ticket_id"], quantity=2, evidence=evidence
    )
    assert partial.status_code == 200, partial.get_json()
    assert partial.get_json()["ticket"]["status"] == "PARTIAL"


def test_planned_suffixes_pass_and_empty_plan_keeps_existing_count_check(
    client, auth_headers, monkeypatch
):
    ship_no = "HPLAN11"
    _details, ticket = _planned_ticket(client, auth_headers, ship_no)
    evidence, _ = _recognize(
        client,
        auth_headers,
        ticket["ticket_id"],
        monkeypatch,
        _labels(ship_no, ("1-1", "1-2")),
    )
    accepted = _receipt(
        client, auth_headers, ticket["ticket_id"], quantity=4, evidence=evidence
    )
    assert accepted.status_code == 200, accepted.get_json()
    assert accepted.get_json()["ticket"]["status"] == "IN_STOCK"

    plain_ship = "HPLAN12"
    _plain_details, plain_ticket = _planned_ticket(
        client,
        auth_headers,
        plain_ship,
        expected_pallet_count=1,
        expected_tag_suffixes=None,
    )
    plain_evidence, _ = _recognize(
        client,
        auth_headers,
        plain_ticket["ticket_id"],
        monkeypatch,
        _labels(plain_ship, ("2-1", "2-2")),
    )
    over = _receipt(
        client,
        auth_headers,
        plain_ticket["ticket_id"],
        quantity=4,
        evidence=plain_evidence,
    )
    assert over.status_code == 422
    assert over.get_json()["expected_pallet_count"] == 1
    assert over.get_json()["resulting_pallet_count"] == 2


def test_unconfigured_plan_does_not_restrict_suffixes(
    client, auth_headers, monkeypatch
):
    ship_no = "HPLAN13"
    _details, ticket = _planned_ticket(
        client,
        auth_headers,
        ship_no,
        expected_pallet_count=2,
        expected_tag_suffixes=None,
    )
    evidence, _ = _recognize(
        client,
        auth_headers,
        ticket["ticket_id"],
        monkeypatch,
        _labels(ship_no, ("7-1", "7-2")),
    )
    accepted = _receipt(
        client, auth_headers, ticket["ticket_id"], quantity=4, evidence=evidence
    )
    assert accepted.status_code == 200, accepted.get_json()
    assert accepted.get_json()["ticket"]["status"] == "IN_STOCK"


def _create_plain_ticket(client, headers, ship_no, *, quantity=8):
    create_binding(client, headers, ship_no, drawing="D-001")
    create_zone_mapping(client, headers, ship_no)
    preview = upload_manifest(
        client,
        headers,
        single_line_manifest_bytes(
            ship_no,
            quantity=quantity,
            material_code="MAT-PLAN",
            item_name="船用支架",
            item_spec="S-PLAN",
        ),
        manifest_no=f"IN-BIN-{uuid.uuid4().hex[:10]}",
    )
    assert preview.status_code == 201, preview.get_json()
    return confirm_manifest(
        client, headers, preview.get_json()["manifest"]["manifest_id"]
    )["tickets"][0]


def test_bin_list_and_detail_expose_occupancy(client, auth_headers):
    tickets = [
        _create_plain_ticket(client, auth_headers, f"HPLANB{index}")
        for index in range(3)
    ]
    first, second, zero = tickets
    bin_id = first["assigned_bin_id"]
    assert second["assigned_bin_id"] == bin_id
    assert zero["assigned_bin_id"] == bin_id

    _sql(
        """
        UPDATE shipyard_cargo_tickets
           SET status = 'IN_STOCK', received_quantity = 5, on_hand_quantity = 5
         WHERE ticket_id = %s
        """,
        (first["ticket_id"],),
    )
    _sql(
        """
        UPDATE shipyard_cargo_tickets
           SET status = 'PARTIAL', received_quantity = 3, on_hand_quantity = 3
         WHERE ticket_id = %s
        """,
        (second["ticket_id"],),
    )
    for ticket, suffixes in (
        (first, ("1-1", "1-2")),
        (second, ("2-1", "2-2")),
        (zero, ("3-1",)),
    ):
        for index, suffix in enumerate(suffixes):
            status = "RECEIVED" if (ticket is second and index == 1) else "STORED"
            _sql(
                """
                INSERT INTO shipyard_pallet_units
                    (ticket_id, tag_suffix, batch_no, status, received_at)
                VALUES (%s, %s, %s, %s, NOW())
                """,
                (ticket["ticket_id"], suffix, f"B94-{suffix}", status),
            )

    listing = client.get(f"{BINS_URL}?warehouse_id=1", headers=auth_headers)
    assert listing.status_code == 200, listing.get_json()
    entry = next(
        item for item in listing.get_json()["bins"] if item["bin_id"] == bin_id
    )
    assert entry["ticket_count"] == 2
    assert entry["pallet_count"] == 3
    assert entry["on_hand_quantity"] == "8.000"
    assert "mapped_ship_nos" in entry

    detail = client.get(
        f"{BIN_DETAIL_URL.format(bin_id=bin_id)}?warehouse_id=1",
        headers=auth_headers,
    )
    assert detail.status_code == 200, detail.get_json()
    body = detail.get_json()
    assert body["bin"]["ticket_count"] == 2
    assert body["bin"]["pallet_count"] == 3
    assert body["bin"]["on_hand_quantity"] == "8.000"
    assert {item["ticket_id"] for item in body["tickets"]} == {
        first["ticket_id"],
        second["ticket_id"],
    }
    first_payload = next(
        item for item in body["tickets"] if item["ticket_id"] == first["ticket_id"]
    )
    assert first_payload["ship_no"] == "HPLANB0"
    assert first_payload["material_code"] == "MAT-PLAN"
    assert first_payload["item_name"] == "船用支架"
    assert first_payload["declared_quantity"] == "8.000"
    assert first_payload["received_quantity"] == "5.000"
    assert first_payload["on_hand_quantity"] == "5.000"
    assert first_payload["status"] == "IN_STOCK"
    assert {pallet["tag_suffix"] for pallet in first_payload["pallets"]} == {
        "1-1",
        "1-2",
    }
    assert first_payload["tag_suffixes"] == ["1-1", "1-2"]

    empty_bin = _create_bin(1)
    empty = client.get(
        f"{BIN_DETAIL_URL.format(bin_id=empty_bin['bin_id'])}?warehouse_id=1",
        headers=auth_headers,
    )
    assert empty.status_code == 200, empty.get_json()
    assert empty.get_json()["tickets"] == []
    assert empty.get_json()["bin"]["ticket_count"] == 0
    assert empty.get_json()["bin"]["pallet_count"] == 0
    assert empty.get_json()["bin"]["on_hand_quantity"] == "0.000"

    foreign = client.get(
        f"{BIN_DETAIL_URL.format(bin_id=bin_id)}?warehouse_id=2",
        headers=auth_headers,
    )
    assert foreign.status_code == 404
    assert foreign.get_json() == {"error": "bin_not_found"}


def test_bin_detail_needs_inventory_page_and_warehouse_access(
    client, auth_headers
):
    bin_row = _create_bin(1)
    receiver = _create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    denied_page = client.get(
        f"{BIN_DETAIL_URL.format(bin_id=bin_row['bin_id'])}?warehouse_id=1",
        headers=receiver,
    )
    assert denied_page.status_code == 403
    assert denied_page.get_json()["error"] == "Permission denied"

    manager_other = _create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["inventory"],
        warehouse_ids=[2],
    )
    denied_warehouse = client.get(
        f"{BIN_DETAIL_URL.format(bin_id=bin_row['bin_id'])}?warehouse_id=1",
        headers=manager_other,
    )
    assert denied_warehouse.status_code == 403
    assert denied_warehouse.get_json()["error"] == "Access denied for this warehouse"

    manager = _create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["inventory"],
        warehouse_ids=[1],
    )
    allowed = client.get(
        f"{BIN_DETAIL_URL.format(bin_id=bin_row['bin_id'])}?warehouse_id=1",
        headers=manager,
    )
    assert allowed.status_code == 200, allowed.get_json()

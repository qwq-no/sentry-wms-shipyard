"""New-flow inbound exception reads and non-inventory processing (B110)."""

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
    single_line_manifest_bytes,
    upload_manifest,
)

BATCHES_URL = "/api/shipyard/inbound/receipt-batches"
STATUS_URL = "/api/shipyard/inbound/ticket-status"
EXCEPTIONS_URL = "/api/shipyard/inbound/exceptions"
PROCESS_ACTION = "SHIPYARD_INBOUND_EXCEPTION_PROCESSED"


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
    username = f"exception-{uuid.uuid4().hex[:12]}"
    password = "RoleDemo2026!"
    response = client.post(
        "/api/admin/users",
        json={
            "username": username,
            "password": password,
            "full_name": f"{role} exception",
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


def _fake_ocr(suffix="1-1", fields=None):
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


def _prepare_manifest(client, headers, ship_no, *, quantity=4):
    create_binding(client, headers, ship_no, drawing="D-001")
    create_zone_mapping(client, headers, ship_no)
    preview = upload_manifest(
        client,
        headers,
        single_line_manifest_bytes(
            ship_no,
            quantity=quantity,
            drawing="D-001",
            item_name="舾装件",
        ),
        manifest_no=f"IN-110-{uuid.uuid4().hex[:10]}",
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
    response = client.post(
        f"{BATCHES_URL}/{batch_id}/finalize",
        headers=headers,
    )
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _make_exception(
    client,
    headers,
    monkeypatch,
    kind,
    *,
    physical_bin_id=None,
    use_ticket_bin=False,
):
    if kind == "NO_TICKET":
        batch = _create_batch(client, headers, source="NO_TICKET")
        monkeypatch.setattr(
            inbound_registration_service,
            "recognize_label_image",
            _fake_ocr("9-1"),
        )
        scan = _upload_scan(
            client,
            headers,
            batch["batch_id"],
            suffix="9-1",
            actual_quantity=2,
            physical_bin_id=physical_bin_id,
        )
        _assign(
            client,
            headers,
            batch["batch_id"],
            scan["scan_id"],
            allocation_type="NO_TICKET",
        )
        result = _finalize(client, headers, batch["batch_id"])
        return {
            "batch": batch,
            "ticket": None,
            "scan": scan,
            "exceptions": result["exceptions"],
        }

    ship_no = f"H{uuid.uuid4().hex[:8].upper()}"
    manifest_id, ticket = _prepare_manifest(
        client, headers, ship_no, quantity=4
    )
    if use_ticket_bin and physical_bin_id is None:
        physical_bin_id = _sql_one(
            "SELECT assigned_bin_id FROM shipyard_cargo_tickets"
            " WHERE ticket_id = %s",
            (ticket["ticket_id"],),
        )[0]
    if kind == "SHORTAGE":
        plan = client.put(
            f"/api/shipyard/inbound/tickets/{ticket['ticket_id']}/pallet-plan",
            json={
                "expected_pallet_count": 2,
                "expected_tag_suffixes": ["1-1", "1-2"],
            },
            headers=headers,
        )
        assert plan.status_code == 200, plan.get_json()
    batch = _create_batch(client, headers, manifest_id=manifest_id)
    monkeypatch.setattr(
        inbound_registration_service,
        "recognize_label_image",
        _fake_ocr("1-1", {"ship_no": ship_no}),
    )
    if kind == "UNQUALIFIED":
        scan = _upload_scan(
            client,
            headers,
            batch["batch_id"],
            suffix="1-1",
            actual_quantity=3,
            quality_status="UNQUALIFIED",
            quality_reason="外观破损",
            physical_bin_id=physical_bin_id,
        )
        _assign(
            client,
            headers,
            batch["batch_id"],
            scan["scan_id"],
            allocation_type="NORMAL",
            ticket_id=ticket["ticket_id"],
        )
    elif kind == "OVER":
        scan = _upload_scan(
            client,
            headers,
            batch["batch_id"],
            suffix="1-1",
            actual_quantity=6,
            physical_bin_id=physical_bin_id,
        )
        _assign(
            client,
            headers,
            batch["batch_id"],
            scan["scan_id"],
            allocation_type="OVER",
            ticket_id=ticket["ticket_id"],
        )
    elif kind == "SHORTAGE":
        scan = _upload_scan(
            client,
            headers,
            batch["batch_id"],
            suffix="1-1",
            actual_quantity=2,
            physical_bin_id=physical_bin_id,
        )
        _assign(
            client,
            headers,
            batch["batch_id"],
            scan["scan_id"],
            allocation_type="NORMAL",
            ticket_id=ticket["ticket_id"],
        )
    else:
        raise AssertionError(f"unknown kind: {kind}")
    result = _finalize(client, headers, batch["batch_id"])
    return {
        "batch": batch,
        "ticket": ticket,
        "scan": scan,
        "exceptions": result["exceptions"],
    }


def _exception_by_type(created, exception_type):
    matches = [
        item
        for item in created["exceptions"]
        if item["exception_type"] == exception_type
    ]
    assert len(matches) == 1
    return matches[0]


def _list(client, headers, **params):
    return client.get(EXCEPTIONS_URL, query_string=params, headers=headers)


def _detail(client, headers, exception_id):
    return client.get(f"{EXCEPTIONS_URL}/{exception_id}", headers=headers)


def _process(client, headers, exception_id, **body):
    return client.post(
        f"{EXCEPTIONS_URL}/{exception_id}/process",
        json=body,
        headers=headers,
    )


def _find_ticket(client, headers, ticket_no):
    response = client.get(
        STATUS_URL,
        query_string={"warehouse_id": 1, "q": ticket_no, "limit": 10},
        headers=headers,
    )
    assert response.status_code == 200, response.get_json()
    matches = [
        item
        for item in response.get_json()["items"]
        if item["ticket_no"] == ticket_no
    ]
    assert len(matches) == 1
    return matches[0]


def _storage_counts():
    tables = (
        "audit_log",
        "shipyard_stock_ledger",
        "shipyard_pallet_units",
        "shipyard_inbound_scan_pallets",
        "shipyard_photos",
        "shipyard_receipt_batches",
        "shipyard_cargo_tickets",
        "shipyard_inbound_exceptions",
    )
    return tuple(_table_count(table) for table in tables)


def _side_effect_snapshot(created):
    ticket = created["ticket"]
    scan = created["scan"]
    batch = created["batch"]
    return {
        "ticket": (
            _sql_one(
                """
                SELECT received_quantity, on_hand_quantity, status,
                       shortage_status, expected_tag_suffixes,
                       expected_pallet_count
                  FROM shipyard_cargo_tickets
                 WHERE ticket_id = %s
                """,
                (ticket["ticket_id"],),
            )
            if ticket
            else None
        ),
        "pallets": _sql_one(
            "SELECT COUNT(*) FROM shipyard_pallet_units WHERE ticket_id = %s",
            (ticket["ticket_id"],),
        )[0]
        if ticket
        else 0,
        "ledger": _sql_one(
            "SELECT COUNT(*) FROM shipyard_stock_ledger WHERE ticket_id = %s",
            (ticket["ticket_id"],),
        )[0]
        if ticket
        else 0,
        "scan": _sql_one(
            """
            SELECT status, quality_status, actual_quantity, note,
                   physical_bin_id, tag_suffix
              FROM shipyard_inbound_scan_pallets
             WHERE scan_id = %s
            """,
            (scan["scan_id"],),
        ),
        "photo": _sql_one(
            """
            SELECT file_size, file_sha256, tag_suffix
              FROM shipyard_photos
             WHERE photo_id = %s
            """,
            (scan["photo_id"],),
        ),
        "batch": _sql_one(
            """
            SELECT status, delivery_note_no, finalized_at, finalized_by
              FROM shipyard_receipt_batches
             WHERE batch_id = %s
            """,
            (batch["batch_id"],),
        ),
    }


def test_list_detail_filters_paging_and_read_only(
    client,
    auth_headers,
    monkeypatch,
):
    unqualified = _make_exception(
        client, auth_headers, monkeypatch, "UNQUALIFIED"
    )
    no_ticket = _make_exception(client, auth_headers, monkeypatch, "NO_TICKET")
    unqualified_exception = _exception_by_type(unqualified, "UNQUALIFIED")
    no_ticket_exception = _exception_by_type(no_ticket, "NO_TICKET")

    listing_before = _storage_counts()
    response = _list(client, auth_headers, warehouse_id=1)
    assert response.status_code == 200, response.get_json()
    body = response.get_json()
    assert body["total"] == 3
    assert body["limit"] == 50
    assert body["offset"] == 0
    assert set(body["items"][0]) >= {
        "exception_id",
        "ticket_id",
        "ticket_no",
        "manifest_id",
        "manifest_no",
        "ship_no",
        "batch_id",
        "batch_source",
        "scan_pallet_id",
        "tag_suffix",
        "actual_quantity",
        "quantity",
        "quality_status",
        "location_path",
        "status",
        "handling_method",
        "note",
        "created_by",
        "created_at",
        "processed_by",
        "processed_at",
        "photo_id",
        "photo_url",
        "no_ticket_group_id",
    }
    assert {item["exception_id"] for item in body["items"]} == {
        unqualified_exception["exception_id"],
        _exception_by_type(unqualified, "SHORTAGE")["exception_id"],
        no_ticket_exception["exception_id"],
    }

    filtered = _list(
        client,
        auth_headers,
        warehouse_id=1,
        status="OPEN",
        exception_type="UNQUALIFIED",
    )
    assert filtered.status_code == 200
    assert filtered.get_json()["total"] == 1
    assert filtered.get_json()["items"][0]["exception_id"] == (
        unqualified_exception["exception_id"]
    )

    no_ticket_list = _list(
        client,
        auth_headers,
        warehouse_id=1,
        exception_type="NO_TICKET",
    )
    assert no_ticket_list.status_code == 200
    assert no_ticket_list.get_json()["total"] == 1

    page_one = _list(client, auth_headers, warehouse_id=1, limit=1, offset=0)
    page_two = _list(client, auth_headers, warehouse_id=1, limit=1, offset=1)
    assert page_one.status_code == 200
    assert page_two.status_code == 200
    assert page_one.get_json()["total"] == 3
    assert page_two.get_json()["total"] == 3
    assert len(page_one.get_json()["items"]) == 1
    assert len(page_two.get_json()["items"]) == 1
    assert (
        page_one.get_json()["items"][0]["exception_id"]
        != page_two.get_json()["items"][0]["exception_id"]
    )

    detail = _detail(
        client, auth_headers, unqualified_exception["exception_id"]
    )
    assert detail.status_code == 200, detail.get_json()
    item = detail.get_json()
    assert item["exception_type"] == "UNQUALIFIED"
    assert item["status"] == "OPEN"
    assert item["ticket_id"] == unqualified["ticket"]["ticket_id"]
    assert item["ticket_no"] == unqualified["ticket"]["ticket_no"]
    assert item["ship_no"] is not None
    assert item["manifest_id"] is not None
    assert item["manifest_no"] is not None
    assert item["batch_id"] == unqualified["batch"]["batch_id"]
    assert item["scan_pallet_id"] == unqualified["scan"]["scan_id"]
    assert item["tag_suffix"] == "1-1"
    assert item["actual_quantity"] == 3
    assert item["quantity"] == "3.000"
    assert item["quality_status"] == "UNQUALIFIED"
    assert item["location_path"] is not None
    assert item["photo_id"] == unqualified["scan"]["photo_id"]
    assert item["photo_url"] == (
        f"/api/shipyard/photos/{unqualified['scan']['photo_id']}"
    )
    assert item["allowed_handling_methods"] == [
        "QUARANTINE",
        "RETURN",
        "SCRAP",
        "RECHECK_QUALIFIED",
    ]

    no_ticket_detail = _detail(
        client, auth_headers, no_ticket_exception["exception_id"]
    )
    assert no_ticket_detail.status_code == 200
    no_ticket_item = no_ticket_detail.get_json()
    assert no_ticket_item["exception_type"] == "NO_TICKET"
    assert no_ticket_item["ticket_id"] is None
    assert no_ticket_item["ticket_no"] is None
    assert no_ticket_item["manifest_id"] is None
    assert no_ticket_item["no_ticket_group_id"] == no_ticket["batch"]["batch_id"]

    already_processed = _list(
        client,
        auth_headers,
        warehouse_id=1,
        status="PROCESSED",
    )
    assert already_processed.status_code == 200
    assert already_processed.get_json() == {
        "items": [],
        "total": 0,
        "limit": 50,
        "offset": 0,
    }
    assert _storage_counts() == listing_before


def test_unqualified_quarantine_repeat_conflict_audit_and_status_alignment(
    client,
    auth_headers,
    monkeypatch,
):
    created = _make_exception(
        client, auth_headers, monkeypatch, "UNQUALIFIED"
    )
    target = _exception_by_type(created, "UNQUALIFIED")
    shortage = _exception_by_type(created, "SHORTAGE")
    before_snapshot = _side_effect_snapshot(created)
    shortage_before = _sql_one(
        """
        SELECT status, handling_method, note, processed_by, processed_at
          FROM shipyard_inbound_exceptions
         WHERE exception_id = %s
        """,
        (shortage["exception_id"],),
    )
    audit_before = _table_count("audit_log")

    processed = _process(
        client,
        auth_headers,
        target["exception_id"],
        handling_method="QUARANTINE",
        note="  隔离待处理  ",
    )
    assert processed.status_code == 200, processed.get_json()
    result = processed.get_json()
    assert result["status"] == "PROCESSED"
    assert result["handling_method"] == "QUARANTINE"
    assert result["note"] == "隔离待处理"
    assert result["processed_by"] == "admin"
    assert result["processed_at"] is not None
    assert result["updated_at"] is not None
    assert _side_effect_snapshot(created) == before_snapshot
    assert _sql_one(
        """
        SELECT status, handling_method, note, processed_by, processed_at
          FROM shipyard_inbound_exceptions
         WHERE exception_id = %s
        """,
        (shortage["exception_id"],),
    ) == shortage_before
    assert _table_count("audit_log") == audit_before + 1

    audit = _sql_one(
        """
        SELECT user_id, entity_type,
               details->>'exception_id', details->>'exception_type',
               details->>'status_before', details->>'status_after',
               details->>'handling_method', details->>'note',
               details->>'batch_id', details->>'ticket_id',
               details->>'scan_pallet_id'
          FROM audit_log
         WHERE action_type = %s
           AND details->>'exception_id' = %s
        """,
        (PROCESS_ACTION, target["exception_id"]),
    )
    assert audit is not None
    assert audit[0] == "admin"
    assert audit[1] == "shipyard_inbound_exception"
    assert audit[2] == target["exception_id"]
    assert audit[3] == "UNQUALIFIED"
    assert audit[4] == "OPEN"
    assert audit[5] == "PROCESSED"
    assert audit[6] == "QUARANTINE"
    assert audit[7] == "隔离待处理"
    assert audit[8] == created["batch"]["batch_id"]
    assert audit[9] == created["ticket"]["ticket_id"]
    assert audit[10] == created["scan"]["scan_id"]

    repeated = _process(
        client,
        auth_headers,
        target["exception_id"],
        handling_method="RETURN",
        note="重复",
    )
    assert repeated.status_code == 409
    assert repeated.get_json()["error"] == "inbound_exception_state_conflict"
    assert _table_count("audit_log") == audit_before + 1

    ticket_item = _find_ticket(
        client, auth_headers, created["ticket"]["ticket_no"]
    )
    assert ticket_item["received_quantity"] == "0.000"
    assert ticket_item["on_hand_quantity"] == "0.000"
    assert "UNQUALIFIED" not in ticket_item["exception_types"]
    assert "SHORTAGE" in ticket_item["exception_types"]
    entry = next(
        entry
        for entry in ticket_item["suffixes"]
        if entry["tag_suffix"] == "1-1"
    )
    assert entry["status"] == "EXCEPTION"
    assert entry["exception_types"] == ["UNQUALIFIED"]
    assert entry["exception_status"] == "PROCESSED"
    assert entry["handling_method"] == "QUARANTINE"


def test_allowed_methods_per_type_and_shortage_close_alignment(
    client,
    auth_headers,
    monkeypatch,
):
    unqualified = _make_exception(
        client, auth_headers, monkeypatch, "UNQUALIFIED"
    )
    over = _make_exception(client, auth_headers, monkeypatch, "OVER")
    no_ticket = _make_exception(client, auth_headers, monkeypatch, "NO_TICKET")
    shortage = _make_exception(client, auth_headers, monkeypatch, "SHORTAGE")
    unqualified_return = _make_exception(
        client, auth_headers, monkeypatch, "UNQUALIFIED"
    )
    over_scrap = _make_exception(client, auth_headers, monkeypatch, "OVER")
    no_ticket_return = _make_exception(
        client, auth_headers, monkeypatch, "NO_TICKET"
    )

    unqualified_target = _exception_by_type(unqualified, "UNQUALIFIED")
    over_target = _exception_by_type(over, "OVER")
    no_ticket_target = _exception_by_type(no_ticket, "NO_TICKET")
    shortage_target = _exception_by_type(shortage, "SHORTAGE")

    forbidden = (
        (unqualified_target, "CLOSE"),
        (over_target, "QUARANTINE"),
        (no_ticket_target, "CLOSE"),
        (shortage_target, "RETURN"),
    )
    for target, method in forbidden:
        denied = _process(
            client,
            auth_headers,
            target["exception_id"],
            handling_method=method,
            note="不允许的处置",
        )
        assert denied.status_code == 400, denied.get_json()
        assert denied.get_json()["error"] == "shipyard_validation_error"
        current = _detail(
            client, auth_headers, target["exception_id"]
        ).get_json()
        assert current["status"] == "OPEN"
        assert current["handling_method"] is None

    processed = (
        (unqualified_target, "SCRAP"),
        (over_target, "RETURN"),
        (no_ticket_target, "SCRAP"),
        (shortage_target, "CLOSE"),
        (_exception_by_type(unqualified_return, "UNQUALIFIED"), "RETURN"),
        (_exception_by_type(over_scrap, "OVER"), "SCRAP"),
        (_exception_by_type(no_ticket_return, "NO_TICKET"), "RETURN"),
    )
    for target, method in processed:
        response = _process(
            client,
            auth_headers,
            target["exception_id"],
            handling_method=method,
            note=f"处置 {method}",
        )
        assert response.status_code == 200, response.get_json()
        assert response.get_json()["status"] == "PROCESSED"
        assert response.get_json()["handling_method"] == method

    ticket_item = _find_ticket(
        client, auth_headers, shortage["ticket"]["ticket_no"]
    )
    assert ticket_item["received_quantity"] == "2.000"
    assert ticket_item["on_hand_quantity"] == "2.000"
    assert ticket_item["shortage_quantity"] == "2.000"
    assert ticket_item["shortage_status"] == "PENDING_REPORT"
    assert "SHORTAGE" not in ticket_item["exception_types"]
    missing = next(
        entry
        for entry in ticket_item["suffixes"]
        if entry["tag_suffix"] == "1-2"
    )
    assert missing["status"] == "NOT_ARRIVED"
    assert missing["exception_types"] == []
    assert missing["exception_status"] is None

    over_item = _find_ticket(
        client, auth_headers, over["ticket"]["ticket_no"]
    )
    assert "OVER" not in over_item["exception_types"]
    over_entry = next(
        entry
        for entry in over_item["suffixes"]
        if entry["tag_suffix"] == "1-1"
    )
    assert over_entry["status"] == "EXCEPTION"
    assert over_entry["exception_types"] == ["OVER"]
    assert over_entry["exception_status"] == "PROCESSED"
    assert over_entry["handling_method"] == "RETURN"


def test_permissions_warehouse_not_found_and_invalid_params(
    client,
    auth_headers,
    monkeypatch,
):
    created = _make_exception(
        client, auth_headers, monkeypatch, "UNQUALIFIED"
    )
    target = _exception_by_type(created, "UNQUALIFIED")

    viewer = _create_role_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    assert _list(client, viewer, warehouse_id=1).status_code == 200
    assert _detail(client, viewer, target["exception_id"]).status_code == 200
    viewer_process = _process(
        client,
        viewer,
        target["exception_id"],
        handling_method="QUARANTINE",
        note="无权限处置",
    )
    assert viewer_process.status_code == 403
    assert viewer_process.get_json()["error"] == "role_forbidden"

    for role in ("RECEIVER", "OUTBOUND"):
        user = _create_role_user(
            client,
            auth_headers,
            role=role,
            page_keys=["inbound"],
            warehouse_ids=[1],
        )
        denied = _process(
            client,
            user,
            target["exception_id"],
            handling_method="QUARANTINE",
            note="无权限处置",
        )
        assert denied.status_code == 403
        assert denied.get_json()["error"] == "role_forbidden"

    no_page_manager = _create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["inventory"],
        warehouse_ids=[1],
    )
    no_page = _list(client, no_page_manager, warehouse_id=1)
    assert no_page.status_code == 403

    other_warehouse_manager = _create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["inbound"],
        warehouse_ids=[2],
    )
    cross_list = _list(
        client, other_warehouse_manager, warehouse_id=1
    )
    assert cross_list.status_code == 403
    assert cross_list.get_json() == {
        "error": "Access denied for this warehouse"
    }
    cross_detail = _detail(
        client, other_warehouse_manager, target["exception_id"]
    )
    assert cross_detail.status_code == 403
    cross_process = _process(
        client,
        other_warehouse_manager,
        target["exception_id"],
        handling_method="QUARANTINE",
        note="跨仓处置",
    )
    assert cross_process.status_code == 403

    invalid_queries = (
        {},
        {"warehouse_id": "bad"},
        {"warehouse_id": 1, "limit": "0"},
        {"warehouse_id": 1, "limit": "201"},
        {"warehouse_id": 1, "offset": "-1"},
        {"warehouse_id": 1, "status": "UNKNOWN"},
        {"warehouse_id": 1, "exception_type": "UNKNOWN"},
    )
    expected_errors = (
        "invalid_warehouse_id",
        "invalid_warehouse_id",
        "invalid_limit",
        "invalid_limit",
        "invalid_offset",
        "invalid_status",
        "invalid_exception_type",
    )
    for params, error in zip(invalid_queries, expected_errors):
        response = _list(client, auth_headers, **params)
        assert response.status_code == 400, params
        assert response.get_json()["error"] == error

    missing_id = str(uuid.uuid4())
    missing_detail = _detail(client, auth_headers, missing_id)
    assert missing_detail.status_code == 404
    assert missing_detail.get_json()["error"] == "inbound_exception_not_found"
    missing_process = _process(
        client,
        auth_headers,
        missing_id,
        handling_method="QUARANTINE",
        note="不存在",
    )
    assert missing_process.status_code == 404


def test_note_validation_unknown_fields_and_future_methods(
    client,
    auth_headers,
    monkeypatch,
):
    created = _make_exception(
        client, auth_headers, monkeypatch, "UNQUALIFIED"
    )
    target = _exception_by_type(created, "UNQUALIFIED")
    url = f"{EXCEPTIONS_URL}/{target['exception_id']}/process"

    invalid_bodies = (
        {"handling_method": "QUARANTINE"},
        {"handling_method": "QUARANTINE", "note": "   "},
        {"handling_method": "QUARANTINE", "note": "x" * 501},
        {
            "handling_method": "QUARANTINE",
            "note": "ok",
            "unexpected": "field",
        },
        {"handling_method": "UNKNOWN_METHOD", "note": "非法方式"},
        {"handling_method": "DESTROY", "note": "非法方式"},
        {"handling_method": "CLAIM_NO_TICKET", "note": "缺少目标票货"},
    )
    for body in invalid_bodies:
        response = client.post(url, json=body, headers=auth_headers)
        assert response.status_code == 400, body
        assert response.get_json()["error"] == "validation_error"
        current = _detail(
            client, auth_headers, target["exception_id"]
        ).get_json()
        assert current["status"] == "OPEN"

    boundary_note = "备" * 500
    processed = _process(
        client,
        auth_headers,
        target["exception_id"],
        handling_method="QUARANTINE",
        note=boundary_note,
    )
    assert processed.status_code == 200, processed.get_json()
    assert processed.get_json()["note"] == boundary_note
    audit_note = _sql_one(
        """
        SELECT details->>'note'
          FROM audit_log
         WHERE action_type = %s
           AND details->>'exception_id' = %s
        """,
        (PROCESS_ACTION, target["exception_id"]),
    )
    assert audit_note[0] == boundary_note


def _process_audit_count(exception_id):
    return _sql_one(
        """
        SELECT COUNT(*)
          FROM audit_log
         WHERE action_type = %s
           AND details->>'exception_id' = %s
        """,
        (PROCESS_ACTION, exception_id),
    )[0]


def _stock_action_audit(exception_id):
    row = _sql_one(
        """
        SELECT details
          FROM audit_log
         WHERE action_type = %s
           AND details->>'exception_id' = %s
         ORDER BY created_at DESC, log_id DESC
         LIMIT 1
        """,
        (PROCESS_ACTION, exception_id),
    )
    assert row is not None
    return row[0]


def _other_active_bin(bin_id):
    row = _sql_one(
        """
        SELECT bin_id
          FROM bins
         WHERE warehouse_id = 1
           AND COALESCE(is_active, TRUE) = TRUE
           AND bin_id <> %s
         ORDER BY bin_id
         LIMIT 1
        """,
        (bin_id,),
    )
    assert row is not None
    return row[0]


def test_normal_finalization_still_rejects_over_without_exception_action(
    client,
    auth_headers,
    monkeypatch,
):
    ship_no = f"H{uuid.uuid4().hex[:8].upper()}"
    manifest_id, ticket = _prepare_manifest(
        client, auth_headers, ship_no, quantity=4
    )
    batch = _create_batch(client, auth_headers, manifest_id=manifest_id)
    monkeypatch.setattr(
        inbound_registration_service,
        "recognize_label_image",
        _fake_ocr("1-1", {"ship_no": ship_no}),
    )
    scan = _upload_scan(
        client,
        auth_headers,
        batch["batch_id"],
        suffix="1-1",
        actual_quantity=6,
        physical_bin_id=_sql_one(
            "SELECT assigned_bin_id FROM shipyard_cargo_tickets"
            " WHERE ticket_id = %s",
            (ticket["ticket_id"],),
        )[0],
    )
    _assign(
        client,
        auth_headers,
        batch["batch_id"],
        scan["scan_id"],
        allocation_type="NORMAL",
        ticket_id=ticket["ticket_id"],
    )
    denied = client.post(
        f"{BATCHES_URL}/{batch['batch_id']}/finalize",
        headers=auth_headers,
    )
    assert denied.status_code == 400, denied.get_json()
    assert denied.get_json()["error"] == "shipyard_validation_error"
    ticket_row = _sql_one(
        "SELECT received_quantity, on_hand_quantity, status"
        " FROM shipyard_cargo_tickets WHERE ticket_id = %s",
        (ticket["ticket_id"],),
    )
    assert (str(ticket_row[0]), str(ticket_row[1])) == ("0.000", "0.000")
    assert _sql_one(
        "SELECT COUNT(*) FROM shipyard_receipts WHERE ticket_id = %s",
        (ticket["ticket_id"],),
    )[0] == 0
    assert _sql_one(
        "SELECT status FROM shipyard_receipt_batches WHERE batch_id = %s",
        (batch["batch_id"],),
    )[0] == "OPEN"


def test_recheck_qualified_creates_stock_audit_and_repeat_conflict(
    client,
    auth_headers,
    monkeypatch,
):
    created = _make_exception(
        client,
        auth_headers,
        monkeypatch,
        "UNQUALIFIED",
        use_ticket_bin=True,
    )
    target = _exception_by_type(created, "UNQUALIFIED")
    scan_id = target["scan_pallet_id"]
    ticket_id = target["ticket_id"]

    response = _process(
        client,
        auth_headers,
        target["exception_id"],
        handling_method="RECHECK_QUALIFIED",
        note="复检合格入库",
    )
    assert response.status_code == 200, response.get_json()
    processed = response.get_json()
    assert processed["status"] == "PROCESSED"
    assert processed["handling_method"] == "RECHECK_QUALIFIED"

    scan_row = _sql_one(
        """
        SELECT quality_status, ticket_id, allocation_type
          FROM shipyard_inbound_scan_pallets
         WHERE scan_id = %s
        """,
        (scan_id,),
    )
    assert (scan_row[0], str(scan_row[1]), scan_row[2]) == (
        "QUALIFIED",
        ticket_id,
        "NORMAL",
    )

    pallets = _sql_one(
        """
        SELECT pallet_id, status, actual_quantity, ticket_id
          FROM shipyard_pallet_units
         WHERE scan_pallet_id = %s
        """,
        (scan_id,),
    )
    assert pallets is not None
    assert pallets[1] == "STORED"
    assert pallets[2] == 3
    assert str(pallets[3]) == ticket_id

    receipt = _sql_one(
        """
        SELECT r.previous_received_quantity, r.received_quantity,
               r.balance_after, r.resulting_ticket_status,
               r.idempotency_key, r.bin_id
          FROM shipyard_receipts r
          JOIN shipyard_receipt_pallets rp ON rp.receipt_id = r.receipt_id
         WHERE rp.pallet_id = %s
        """,
        (str(pallets[0]),),
    )
    assert tuple(str(value) for value in receipt[:3]) == (
        "0.000",
        "3.000",
        "3.000",
    )
    assert receipt[3] == "PARTIAL"
    assert receipt[4] == f"inbound-exception:{target['exception_id']}"

    ledger = _sql_one(
        """
        SELECT source_type, quantity_delta, balance_after, bin_id
          FROM shipyard_stock_ledger
         WHERE source_id = (
             SELECT receipt_id FROM shipyard_receipts
              WHERE idempotency_key = %s
         )
        """,
        (f"inbound-exception:{target['exception_id']}",),
    )
    assert ledger[0] == "RECEIPT"
    assert str(ledger[1]) == "3.000"
    assert str(ledger[2]) == "3.000"

    ticket_row = _sql_one(
        """
        SELECT received_quantity, on_hand_quantity, status, shortage_status
          FROM shipyard_cargo_tickets
         WHERE ticket_id = %s
        """,
        (ticket_id,),
    )
    assert tuple(str(value) for value in ticket_row[:2]) == ("3.000", "3.000")
    assert ticket_row[2] == "PARTIAL"
    assert ticket_row[3] == "PENDING_REPORT"

    shortage = _sql_one(
        """
        SELECT quantity, status
          FROM shipyard_inbound_exceptions
         WHERE ticket_id = %s
           AND exception_type = 'SHORTAGE'
           AND status = 'OPEN'
        """,
        (ticket_id,),
    )
    assert shortage is not None
    assert str(shortage[0]) == "1.000"

    details = _stock_action_audit(target["exception_id"])
    assert details["handling_method"] == "RECHECK_QUALIFIED"
    assert details["scan_quality_before"] == "UNQUALIFIED"
    assert details["scan_quality_after"] == "QUALIFIED"
    receipt_id = _sql_one(
        "SELECT receipt_id FROM shipyard_receipts WHERE idempotency_key = %s",
        (f"inbound-exception:{target['exception_id']}",),
    )[0]
    assert details["receipt_id"] == str(receipt_id)
    assert details["pallet_id"] == str(pallets[0])
    assert details["ticket_received_after"] == "3.000"
    assert details["shortage_status_before"] == "PENDING_REPORT"

    status_item = _find_ticket(
        client, auth_headers, created["ticket"]["ticket_no"]
    )
    pallet_entry = next(
        entry
        for entry in status_item["suffixes"]
        if entry["tag_suffix"] == "1-1"
    )
    assert pallet_entry["record_source"] == "FORMAL_PALLET"
    assert pallet_entry["status"] == "IN_STOCK"
    assert pallet_entry["exception_status"] == "PROCESSED"
    assert pallet_entry["handling_method"] == "RECHECK_QUALIFIED"
    assert "UNQUALIFIED" not in status_item["exception_types"]
    assert "SHORTAGE" in status_item["exception_types"]

    assert _sql_one(
        "SELECT COUNT(*) FROM shipyard_cargo_tickets"
        " WHERE split_from_ticket_id = %s",
        (ticket_id,),
    )[0] == 0

    receipt_count = _sql_one(
        "SELECT COUNT(*) FROM shipyard_receipts WHERE ticket_id = %s",
        (ticket_id,),
    )[0]
    ledger_count = _sql_one(
        "SELECT COUNT(*) FROM shipyard_stock_ledger WHERE ticket_id = %s",
        (ticket_id,),
    )[0]
    audit_count = _process_audit_count(target["exception_id"])
    repeat = _process(
        client,
        auth_headers,
        target["exception_id"],
        handling_method="RECHECK_QUALIFIED",
        note="重复复检",
    )
    assert repeat.status_code == 409
    assert repeat.get_json()["error"] == "inbound_exception_state_conflict"
    assert receipt_count == _sql_one(
        "SELECT COUNT(*) FROM shipyard_receipts WHERE ticket_id = %s",
        (ticket_id,),
    )[0]
    assert ledger_count == _sql_one(
        "SELECT COUNT(*) FROM shipyard_stock_ledger WHERE ticket_id = %s",
        (ticket_id,),
    )[0]
    assert audit_count == _process_audit_count(target["exception_id"])


def test_accept_over_allows_received_above_declared_and_closes_shortage(
    client,
    auth_headers,
    monkeypatch,
):
    created = _make_exception(
        client,
        auth_headers,
        monkeypatch,
        "OVER",
        use_ticket_bin=True,
    )
    target = _exception_by_type(created, "OVER")
    ticket_id = target["ticket_id"]

    response = _process(
        client,
        auth_headers,
        target["exception_id"],
        handling_method="ACCEPT_OVER",
        note="超收部分实物入库",
    )
    assert response.status_code == 200, response.get_json()
    assert response.get_json()["handling_method"] == "ACCEPT_OVER"

    ticket_row = _sql_one(
        """
        SELECT declared_quantity, received_quantity, on_hand_quantity,
               status, shortage_status
          FROM shipyard_cargo_tickets
         WHERE ticket_id = %s
        """,
        (ticket_id,),
    )
    assert str(ticket_row[0]) == "4.000"
    assert str(ticket_row[1]) == "6.000"
    assert str(ticket_row[2]) == "6.000"
    assert ticket_row[3] == "IN_STOCK"
    assert ticket_row[4] == "NONE"

    open_shortages = _sql_one(
        """
        SELECT COUNT(*)
          FROM shipyard_inbound_exceptions
         WHERE ticket_id = %s
           AND exception_type = 'SHORTAGE'
           AND status = 'OPEN'
        """,
        (ticket_id,),
    )[0]
    assert open_shortages == 0
    closed_shortage = _sql_one(
        """
        SELECT status, handling_method
          FROM shipyard_inbound_exceptions
         WHERE ticket_id = %s
           AND exception_type = 'SHORTAGE'
         ORDER BY created_at DESC
         LIMIT 1
        """,
        (ticket_id,),
    )
    assert closed_shortage == ("PROCESSED", "REPLENISHED")

    receipt = _sql_one(
        """
        SELECT received_quantity, balance_after, resulting_ticket_status
          FROM shipyard_receipts
         WHERE ticket_id = %s
        """,
        (ticket_id,),
    )
    assert tuple(str(value) for value in receipt) == (
        "6.000",
        "6.000",
        "IN_STOCK",
    )
    ledger = _sql_one(
        "SELECT quantity_delta, balance_after FROM shipyard_stock_ledger"
        " WHERE ticket_id = %s",
        (ticket_id,),
    )
    assert tuple(str(value) for value in ledger) == ("6.000", "6.000")

    details = _stock_action_audit(target["exception_id"])
    assert details["ticket_received_before"] == "0.000"
    assert details["ticket_received_after"] == "6.000"
    assert details["ticket_status_after"] == "IN_STOCK"

    status_item = _find_ticket(
        client, auth_headers, created["ticket"]["ticket_no"]
    )
    assert status_item["received_quantity"] == "6.000"
    assert status_item["on_hand_quantity"] == "6.000"
    assert status_item["status"] == "IN_STOCK"
    assert "OVER" not in status_item["exception_types"]
    over_entry = next(
        entry
        for entry in status_item["suffixes"]
        if entry["tag_suffix"] == "1-1"
    )
    assert over_entry["record_source"] == "FORMAL_PALLET"
    assert over_entry["status"] == "IN_STOCK"
    assert over_entry["exception_status"] == "PROCESSED"
    assert over_entry["handling_method"] == "ACCEPT_OVER"
    assert _sql_one(
        "SELECT COUNT(*) FROM shipyard_cargo_tickets"
        " WHERE split_from_ticket_id = %s",
        (ticket_id,),
    )[0] == 0


def test_claim_no_ticket_claims_scan_and_creates_stock(
    client,
    auth_headers,
    monkeypatch,
):
    _, target_ticket = _prepare_manifest(
        client, auth_headers, f"H{uuid.uuid4().hex[:8].upper()}", quantity=4
    )
    target_ticket_id = target_ticket["ticket_id"]
    target_bin_id = _sql_one(
        "SELECT assigned_bin_id FROM shipyard_cargo_tickets"
        " WHERE ticket_id = %s",
        (target_ticket_id,),
    )[0]
    created = _make_exception(
        client,
        auth_headers,
        monkeypatch,
        "NO_TICKET",
        physical_bin_id=target_bin_id,
    )
    target = _exception_by_type(created, "NO_TICKET")
    group_id = target["no_ticket_group_id"]
    assert target["ticket_id"] is None
    assert group_id is not None

    candidates = client.get(
        f"/api/shipyard/inbound/exceptions/{target['exception_id']}"
        "/claim-targets",
        headers=auth_headers,
    )
    assert candidates.status_code == 200, candidates.get_json()
    candidate_ids = [item["ticket_id"] for item in candidates.get_json()["items"]]
    assert target_ticket_id in candidate_ids

    response = _process(
        client,
        auth_headers,
        target["exception_id"],
        handling_method="CLAIM_NO_TICKET",
        note="认领到目标票货",
        ticket_id=target_ticket_id,
    )
    assert response.status_code == 200, response.get_json()
    processed = response.get_json()
    assert processed["ticket_id"] == target_ticket_id
    assert processed["handling_method"] == "CLAIM_NO_TICKET"
    assert processed["no_ticket_group_id"] == group_id

    scan_row = _sql_one(
        """
        SELECT ticket_id, allocation_type, quality_status
          FROM shipyard_inbound_scan_pallets
         WHERE scan_id = %s
        """,
        (target["scan_pallet_id"],),
    )
    assert (str(scan_row[0]), scan_row[1], scan_row[2]) == (
        target_ticket_id,
        "NORMAL",
        "QUALIFIED",
    )
    pallet = _sql_one(
        """
        SELECT pallet_id, ticket_id, status, actual_quantity
          FROM shipyard_pallet_units
         WHERE scan_pallet_id = %s
        """,
        (target["scan_pallet_id"],),
    )
    assert str(pallet[1]) == target_ticket_id
    assert pallet[2] == "STORED"
    assert pallet[3] == 2

    receipt = _sql_one(
        """
        SELECT received_quantity, balance_after, resulting_ticket_status
          FROM shipyard_receipts
         WHERE ticket_id = %s
        """,
        (target_ticket_id,),
    )
    assert tuple(str(value) for value in receipt) == (
        "2.000",
        "2.000",
        "PARTIAL",
    )
    ledger = _sql_one(
        "SELECT quantity_delta, balance_after FROM shipyard_stock_ledger"
        " WHERE ticket_id = %s",
        (target_ticket_id,),
    )
    assert tuple(str(value) for value in ledger) == ("2.000", "2.000")
    ticket_row = _sql_one(
        """
        SELECT received_quantity, on_hand_quantity, status, shortage_status
          FROM shipyard_cargo_tickets
         WHERE ticket_id = %s
        """,
        (target_ticket_id,),
    )
    assert tuple(str(value) for value in ticket_row[:2]) == ("2.000", "2.000")
    assert ticket_row[2] == "PARTIAL"
    assert ticket_row[3] == "PENDING_REPORT"
    shortage = _sql_one(
        """
        SELECT quantity
          FROM shipyard_inbound_exceptions
         WHERE ticket_id = %s
           AND exception_type = 'SHORTAGE'
           AND status = 'OPEN'
        """,
        (target_ticket_id,),
    )
    assert shortage is not None
    assert str(shortage[0]) == "2.000"

    details = _stock_action_audit(target["exception_id"])
    assert details["scan_ticket_id_before"] is None
    assert details["scan_ticket_id_after"] == target_ticket_id
    assert details["scan_allocation_type_before"] == "NO_TICKET"
    assert details["scan_allocation_type_after"] == "NORMAL"
    assert details["no_ticket_group_id"] == group_id
    assert details["ticket_id_before"] is None
    assert details["ticket_id"] == target_ticket_id

    status_item = _find_ticket(
        client,
        auth_headers,
        target_ticket["ticket_no"],
    )
    pallet_entry = next(
        entry
        for entry in status_item["suffixes"]
        if entry["tag_suffix"] == "9-1"
    )
    assert pallet_entry["record_source"] == "FORMAL_PALLET"
    assert pallet_entry["status"] == "IN_STOCK"
    assert pallet_entry["exception_types"] == ["NO_TICKET"]
    assert pallet_entry["exception_status"] == "PROCESSED"
    assert pallet_entry["handling_method"] == "CLAIM_NO_TICKET"
    assert "NO_TICKET" not in status_item["exception_types"]


def test_claim_targets_filter_warehouse_bin_status_and_suffix(
    client,
    auth_headers,
    monkeypatch,
):
    _, valid_ticket = _prepare_manifest(
        client, auth_headers, f"H{uuid.uuid4().hex[:8].upper()}", quantity=4
    )
    valid_id = valid_ticket["ticket_id"]
    target_bin_id = _sql_one(
        "SELECT assigned_bin_id FROM shipyard_cargo_tickets"
        " WHERE ticket_id = %s",
        (valid_id,),
    )[0]
    other_bin_id = _other_active_bin(target_bin_id)

    _, conflict_ticket = _prepare_manifest(
        client, auth_headers, f"H{uuid.uuid4().hex[:8].upper()}", quantity=4
    )
    conflict_id = conflict_ticket["ticket_id"]
    _sql_exec(
        "UPDATE shipyard_cargo_tickets SET assigned_bin_id = %s"
        " WHERE ticket_id = %s",
        (target_bin_id, conflict_id),
    )
    _sql_exec(
        "INSERT INTO shipyard_pallet_units (ticket_id, tag_suffix, status)"
        " VALUES (%s, %s, 'STORED')",
        (conflict_id, "9-1"),
    )

    _, wrong_bin_ticket = _prepare_manifest(
        client, auth_headers, f"H{uuid.uuid4().hex[:8].upper()}", quantity=4
    )
    wrong_bin_id = wrong_bin_ticket["ticket_id"]
    _sql_exec(
        "UPDATE shipyard_cargo_tickets SET assigned_bin_id = %s"
        " WHERE ticket_id = %s",
        (other_bin_id, wrong_bin_id),
    )

    _, cancelled_ticket = _prepare_manifest(
        client, auth_headers, f"H{uuid.uuid4().hex[:8].upper()}", quantity=4
    )
    cancelled_id = cancelled_ticket["ticket_id"]
    _sql_exec(
        "UPDATE shipyard_cargo_tickets"
        " SET assigned_bin_id = %s, status = 'CANCELLED'"
        " WHERE ticket_id = %s",
        (target_bin_id, cancelled_id),
    )

    _, outbound_ticket = _prepare_manifest(
        client, auth_headers, f"H{uuid.uuid4().hex[:8].upper()}", quantity=4
    )
    outbound_id = outbound_ticket["ticket_id"]
    _sql_exec(
        "UPDATE shipyard_cargo_tickets"
        " SET assigned_bin_id = %s, status = 'OUTBOUND'"
        " WHERE ticket_id = %s",
        (target_bin_id, outbound_id),
    )

    created = _make_exception(
        client,
        auth_headers,
        monkeypatch,
        "NO_TICKET",
        physical_bin_id=target_bin_id,
    )
    target = _exception_by_type(created, "NO_TICKET")
    response = client.get(
        f"/api/shipyard/inbound/exceptions/{target['exception_id']}"
        "/claim-targets",
        headers=auth_headers,
    )
    assert response.status_code == 200, response.get_json()
    payload = response.get_json()
    ids = [item["ticket_id"] for item in payload["items"]]
    assert valid_id in ids
    assert conflict_id not in ids
    assert wrong_bin_id not in ids
    assert cancelled_id not in ids
    assert outbound_id not in ids
    item = next(entry for entry in payload["items"] if entry["ticket_id"] == valid_id)
    assert item["assigned_bin_id"] == target_bin_id
    assert item["ticket_no"]
    assert item["manufacturer_name"]
    assert item["declared_quantity"] == "4.000"
    assert item["status"] == "EXPECTED"
    assert item["location_path"]
    assert payload["bin_id"] == target_bin_id
    assert payload["tag_suffix"] == "9-1"


def test_stock_action_permissions_and_claim_targets_read_access(
    client,
    auth_headers,
    monkeypatch,
):
    _, target_ticket = _prepare_manifest(
        client, auth_headers, f"H{uuid.uuid4().hex[:8].upper()}", quantity=4
    )
    target_ticket_id = target_ticket["ticket_id"]
    target_bin_id = _sql_one(
        "SELECT assigned_bin_id FROM shipyard_cargo_tickets"
        " WHERE ticket_id = %s",
        (target_ticket_id,),
    )[0]
    created = _make_exception(
        client,
        auth_headers,
        monkeypatch,
        "NO_TICKET",
        physical_bin_id=target_bin_id,
    )
    target = _exception_by_type(created, "NO_TICKET")

    viewer = _create_role_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    candidates = client.get(
        f"/api/shipyard/inbound/exceptions/{target['exception_id']}"
        "/claim-targets",
        headers=viewer,
    )
    assert candidates.status_code == 200, candidates.get_json()
    denied = _process(
        client,
        viewer,
        target["exception_id"],
        handling_method="CLAIM_NO_TICKET",
        note="只读角色不能认领",
        ticket_id=target_ticket_id,
    )
    assert denied.status_code == 403
    assert denied.get_json()["error"] == "role_forbidden"

    receiver = _create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    denied_receiver = _process(
        client,
        receiver,
        target["exception_id"],
        handling_method="CLAIM_NO_TICKET",
        note="收货员不能认领",
        ticket_id=target_ticket_id,
    )
    assert denied_receiver.status_code == 403
    assert denied_receiver.get_json()["error"] == "role_forbidden"

    other_warehouse = _create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["inbound"],
        warehouse_ids=[2],
    )
    cross_candidates = client.get(
        f"/api/shipyard/inbound/exceptions/{target['exception_id']}"
        "/claim-targets",
        headers=other_warehouse,
    )
    assert cross_candidates.status_code == 403
    cross_process = _process(
        client,
        other_warehouse,
        target["exception_id"],
        handling_method="CLAIM_NO_TICKET",
        note="跨仓认领",
        ticket_id=target_ticket_id,
    )
    assert cross_process.status_code == 403

    no_page_manager = _create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["inventory"],
        warehouse_ids=[1],
    )
    no_page = client.get(
        f"/api/shipyard/inbound/exceptions/{target['exception_id']}"
        "/claim-targets",
        headers=no_page_manager,
    )
    assert no_page.status_code == 403


def test_stock_action_rejections_keep_exception_and_inventory_unchanged(
    client,
    auth_headers,
    monkeypatch,
):
    # Bin mismatch.
    created = _make_exception(
        client,
        auth_headers,
        monkeypatch,
        "UNQUALIFIED",
        use_ticket_bin=True,
    )
    target = _exception_by_type(created, "UNQUALIFIED")
    ticket_id = target["ticket_id"]
    other_bin = _other_active_bin(
        _sql_one(
            "SELECT assigned_bin_id FROM shipyard_cargo_tickets"
            " WHERE ticket_id = %s",
            (ticket_id,),
        )[0]
    )
    _sql_exec(
        "UPDATE shipyard_cargo_tickets SET assigned_bin_id = %s"
        " WHERE ticket_id = %s",
        (other_bin, ticket_id),
    )
    denied = _process(
        client,
        auth_headers,
        target["exception_id"],
        handling_method="RECHECK_QUALIFIED",
        note="库位不一致",
    )
    assert denied.status_code == 400, denied.get_json()
    assert denied.get_json()["error"] == "shipyard_validation_error"
    assert _detail(
        client, auth_headers, target["exception_id"]
    ).get_json()["status"] == "OPEN"

    # Target ticket cancelled.
    created = _make_exception(
        client,
        auth_headers,
        monkeypatch,
        "OVER",
        use_ticket_bin=True,
    )
    target = _exception_by_type(created, "OVER")
    _sql_exec(
        "UPDATE shipyard_cargo_tickets SET status = 'CANCELLED'"
        " WHERE ticket_id = %s",
        (target["ticket_id"],),
    )
    denied = _process(
        client,
        auth_headers,
        target["exception_id"],
        handling_method="ACCEPT_OVER",
        note="目标票货已取消",
    )
    assert denied.status_code == 409, denied.get_json()
    assert denied.get_json()["error"] == "ticket_state_conflict"

    # Suffix conflict.
    created = _make_exception(
        client,
        auth_headers,
        monkeypatch,
        "UNQUALIFIED",
        use_ticket_bin=True,
    )
    target = _exception_by_type(created, "UNQUALIFIED")
    _sql_exec(
        "INSERT INTO shipyard_pallet_units (ticket_id, tag_suffix, status)"
        " VALUES (%s, %s, 'STORED')",
        (target["ticket_id"], "1-1"),
    )
    denied = _process(
        client,
        auth_headers,
        target["exception_id"],
        handling_method="RECHECK_QUALIFIED",
        note="后缀冲突",
    )
    assert denied.status_code == 400, denied.get_json()
    assert denied.get_json()["error"] == "shipyard_validation_error"
    assert _detail(
        client, auth_headers, target["exception_id"]
    ).get_json()["status"] == "OPEN"

    # No-ticket scan quality is not qualified.
    _, claim_ticket = _prepare_manifest(
        client, auth_headers, f"H{uuid.uuid4().hex[:8].upper()}", quantity=4
    )
    claim_ticket_id = claim_ticket["ticket_id"]
    claim_bin_id = _sql_one(
        "SELECT assigned_bin_id FROM shipyard_cargo_tickets"
        " WHERE ticket_id = %s",
        (claim_ticket_id,),
    )[0]
    created = _make_exception(
        client,
        auth_headers,
        monkeypatch,
        "NO_TICKET",
        physical_bin_id=claim_bin_id,
    )
    target = _exception_by_type(created, "NO_TICKET")
    _sql_exec(
        "UPDATE shipyard_inbound_scan_pallets"
        " SET quality_status = 'UNQUALIFIED' WHERE scan_id = %s",
        (target["scan_pallet_id"],),
    )
    denied = _process(
        client,
        auth_headers,
        target["exception_id"],
        handling_method="CLAIM_NO_TICKET",
        note="质量不合格不能认领",
        ticket_id=claim_ticket_id,
    )
    assert denied.status_code == 400, denied.get_json()
    assert denied.get_json()["error"] == "shipyard_validation_error"
    assert _detail(
        client, auth_headers, target["exception_id"]
    ).get_json()["status"] == "OPEN"

    # Nonexistent claim target.
    created = _make_exception(
        client,
        auth_headers,
        monkeypatch,
        "NO_TICKET",
        physical_bin_id=claim_bin_id,
    )
    target = _exception_by_type(created, "NO_TICKET")
    denied = _process(
        client,
        auth_headers,
        target["exception_id"],
        handling_method="CLAIM_NO_TICKET",
        note="目标不存在",
        ticket_id=str(uuid.uuid4()),
    )
    assert denied.status_code == 404, denied.get_json()
    assert denied.get_json()["error"] == "ticket_not_found"

    # Scan already linked to a formal pallet.
    created = _make_exception(
        client,
        auth_headers,
        monkeypatch,
        "UNQUALIFIED",
        use_ticket_bin=True,
    )
    target = _exception_by_type(created, "UNQUALIFIED")
    _sql_exec(
        "INSERT INTO shipyard_pallet_units"
        " (ticket_id, tag_suffix, status, scan_pallet_id)"
        " VALUES (%s, %s, 'STORED', %s)",
        (target["ticket_id"], "2-2", target["scan_pallet_id"]),
    )
    denied = _process(
        client,
        auth_headers,
        target["exception_id"],
        handling_method="RECHECK_QUALIFIED",
        note="扫描已入账",
    )
    assert denied.status_code == 409, denied.get_json()
    assert denied.get_json()["error"] == "inbound_scan_state_conflict"

    # Non-no-ticket exception cannot query claim targets; claim needs target.
    created = _make_exception(
        client,
        auth_headers,
        monkeypatch,
        "UNQUALIFIED",
        use_ticket_bin=True,
    )
    target = _exception_by_type(created, "UNQUALIFIED")
    wrong_type = client.get(
        f"/api/shipyard/inbound/exceptions/{target['exception_id']}"
        "/claim-targets",
        headers=auth_headers,
    )
    assert wrong_type.status_code == 400
    assert wrong_type.get_json()["error"] == "shipyard_validation_error"
    missing_target = client.post(
        f"{EXCEPTIONS_URL}/{target['exception_id']}/process",
        json={"handling_method": "CLAIM_NO_TICKET", "note": "缺少目标"},
        headers=auth_headers,
    )
    assert missing_target.status_code == 400
    assert missing_target.get_json()["error"] == "validation_error"

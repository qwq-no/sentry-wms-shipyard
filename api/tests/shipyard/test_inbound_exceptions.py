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


def _make_exception(client, headers, monkeypatch, kind):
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
        {"handling_method": "RECHECK_QUALIFIED", "note": "后续批次"},
        {"handling_method": "ACCEPT_OVER", "note": "后续批次"},
        {"handling_method": "CLAIM_NO_TICKET", "note": "后续批次"},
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

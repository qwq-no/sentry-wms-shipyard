"""Shipyard workbench summary endpoint (B99)."""

from __future__ import annotations

import uuid
from datetime import datetime

from db_test_context import get_raw_connection
from shipyard.helpers import (
    confirm_manifest,
    create_binding,
    create_zone_mapping,
    manifest_bytes,
    upload_manifest,
)

SUMMARY_URL = "/api/shipyard/workbench/summary"

EXPECTED_KEYS = {
    "warehouse_id",
    "generated_at",
    "pending_receiving_tickets",
    "pending_outbound_tickets",
    "shortage_tickets",
    "open_inbound_exceptions",
    "active_reversals",
    "open_exception_total",
    "overdue_receiving_tickets",
}


def _execute(sql, params=None):
    connection = get_raw_connection()
    cursor = connection.cursor()
    cursor.execute(sql, params)
    cursor.close()
    return cursor


def _insert_returning(sql, params=None):
    connection = get_raw_connection()
    cursor = connection.cursor()
    cursor.execute(sql, params)
    row = cursor.fetchone()
    cursor.close()
    return row[0]


def _sql_one(sql, params=None):
    connection = get_raw_connection()
    cursor = connection.cursor()
    cursor.execute(sql, params)
    row = cursor.fetchone()
    cursor.close()
    return row


def _prepare_ship(client, headers, ship_no, drawings=("D-001", "D-002")):
    for drawing in drawings:
        create_binding(client, headers, ship_no, drawing=drawing)
    create_zone_mapping(client, headers, ship_no)


def _upload_confirmed(client, headers, ship_no, *, expected_arrival_date=None):
    _prepare_ship(client, headers, ship_no)
    preview = upload_manifest(
        client,
        headers,
        manifest_bytes(ship_no),
        manifest_no=f"IN-WB-{uuid.uuid4().hex[:10]}",
        expected_arrival_date=expected_arrival_date,
    )
    assert preview.status_code == 201, preview.get_json()
    manifest_id = preview.get_json()["manifest"]["manifest_id"]
    confirmed = confirm_manifest(client, headers, manifest_id)
    assert len(confirmed["tickets"]) == 2
    return manifest_id, confirmed["tickets"]


def _insert_exception(manifest_id, warehouse_id, status="OPEN"):
    batch_id = _insert_returning(
        """
        INSERT INTO shipyard_receipt_batches
            (warehouse_id, manifest_id, source, status, created_by)
        VALUES (%s, %s, 'MANIFEST', 'OPEN', 'test')
        RETURNING batch_id
        """,
        (warehouse_id, manifest_id),
    )
    if status == "OPEN":
        return _insert_returning(
            """
            INSERT INTO shipyard_inbound_exceptions
                (batch_id, warehouse_id, exception_type, quantity, created_by)
            VALUES (%s, %s, 'SHORTAGE', 1, 'test')
            RETURNING exception_id
            """,
            (batch_id, warehouse_id),
        )
    return _insert_returning(
        """
        INSERT INTO shipyard_inbound_exceptions
            (batch_id, warehouse_id, exception_type, quantity, status,
             handling_method, created_by, processed_by, processed_at)
        VALUES (%s, %s, 'SHORTAGE', 1, 'PROCESSED', 'CLOSE', 'test',
                'test', NOW())
        RETURNING exception_id
        """,
        (batch_id, warehouse_id),
    )


def _insert_reversal(ticket_id, warehouse_id, *, status="ACTIVE"):
    suffix = uuid.uuid4().hex[:12]
    sha = uuid.uuid4().hex + uuid.uuid4().hex
    outbound_manifest_id = _insert_returning(
        """
        INSERT INTO shipyard_outbound_manifests
            (warehouse_id, manifest_no, factory_shipment_no,
             source_file_name, source_file_sha256, status, created_by)
        VALUES (%s, %s, %s, 'test.xlsx', %s, 'CONFIRMED', 'test')
        RETURNING manifest_id
        """,
        (warehouse_id, f"OUTM-{suffix}", f"FS-{suffix}", sha),
    )
    manifest_line_id = _insert_returning(
        """
        INSERT INTO shipyard_outbound_manifest_lines
            (manifest_id, source_row_no, ship_no, engineering_no,
             production_drawing_no, material_code, item_name,
             demand_quantity, unit, status)
        VALUES (%s, '1', 'H99OUT', 'H99OUT', 'D-001', 'MAT-99',
                'item', 4, '件', 'OUTBOUND')
        RETURNING line_id
        """,
        (outbound_manifest_id,),
    )
    order_id = _insert_returning(
        """
        INSERT INTO shipyard_outbound_orders
            (warehouse_id, outbound_order_no, manifest_id,
             factory_shipment_no, status, confirmed_by)
        VALUES (%s, %s, %s, %s, 'OUTBOUND', 'test')
        RETURNING outbound_order_id
        """,
        (warehouse_id, f"OUTO-{suffix}", outbound_manifest_id, f"FS-{suffix}"),
    )
    order_line_id = _insert_returning(
        """
        INSERT INTO shipyard_outbound_order_lines
            (outbound_order_id, manifest_line_id, source_row_no, ship_no,
             engineering_no, production_drawing_no, material_code,
             item_name, demand_quantity, unit, allocated_quantity,
             fulfilled_quantity, status)
        VALUES (%s, %s, '1', 'H99OUT', 'H99OUT', 'D-001', 'MAT-99',
                'item', 4, '件', 4, 4, 'OUTBOUND')
        RETURNING order_line_id
        """,
        (order_id, manifest_line_id),
    )
    task_status = "OUTBOUND" if status == "ACTIVE" else "REVERSED"
    task_id = _insert_returning(
        """
        INSERT INTO shipyard_outbound_tasks
            (task_no, outbound_order_id, order_line_id, ticket_id,
             planned_quantity, expected_pallet_count, expected_tag_suffixes,
             location_path_snapshot, status)
        VALUES (%s, %s, %s, %s, 4, 1, ARRAY['1-1']::TEXT[], 'W/B', %s)
        RETURNING task_id
        """,
        (f"OUTT-{suffix}", order_id, order_line_id, ticket_id, task_status),
    )
    if status == "ACTIVE":
        return _insert_returning(
            """
            INSERT INTO shipyard_outbound_reversals
                (warehouse_id, ticket_id, task_id, outbound_order_id,
                 reason, reversed_by, status)
            VALUES (%s, %s, %s, %s, 'test', 'test', 'ACTIVE')
            RETURNING reversal_id
            """,
            (warehouse_id, ticket_id, task_id, order_id),
        )
    return _insert_returning(
        """
        INSERT INTO shipyard_outbound_reversals
            (warehouse_id, ticket_id, task_id, outbound_order_id,
             reason, reversed_by, status, resolved_by, resolved_at)
        VALUES (%s, %s, %s, %s, 'test', 'test', %s, 'test', NOW())
        RETURNING reversal_id
        """,
        (warehouse_id, ticket_id, task_id, order_id, status),
    )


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
    username = f"wb-{uuid.uuid4().hex[:12]}"
    password = "RoleDemo2026!"
    response = client.post(
        "/api/admin/users",
        json={
            "username": username,
            "password": password,
            "full_name": f"{role} workbench",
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


def test_workbench_summary_is_zero_on_empty_warehouse(client, auth_headers):
    audit_before = _sql_one("SELECT COUNT(*) FROM audit_log")[0]
    response = client.get(SUMMARY_URL + "?warehouse_id=1", headers=auth_headers)
    assert response.status_code == 200, response.get_json()
    payload = response.get_json()

    assert set(payload) == EXPECTED_KEYS
    assert payload["warehouse_id"] == 1
    datetime.fromisoformat(payload["generated_at"])
    for key in EXPECTED_KEYS - {"warehouse_id", "generated_at"}:
        assert payload[key] == 0, (key, payload)
    assert _sql_one("SELECT COUNT(*) FROM audit_log")[0] == audit_before


def test_workbench_summary_counts_all_statuses_and_excludes_void(
    client,
    auth_headers,
):
    manifest1, tickets1 = _upload_confirmed(
        client,
        auth_headers,
        "H99WB1",
        expected_arrival_date="2020-01-01",
    )
    ticket_partial, ticket_allocated = tickets1
    _execute(
        """
        UPDATE shipyard_cargo_tickets
           SET status = 'PARTIAL', shortage_status = 'PENDING_REPORT'
         WHERE ticket_id = %s
        """,
        (ticket_partial["ticket_id"],),
    )
    _execute(
        "UPDATE shipyard_cargo_tickets SET status = 'ALLOCATED' WHERE ticket_id = %s",
        (ticket_allocated["ticket_id"],),
    )

    manifest2, tickets2 = _upload_confirmed(
        client,
        auth_headers,
        "H99WB2",
        expected_arrival_date="2099-01-01",
    )
    _execute(
        "UPDATE shipyard_cargo_tickets SET status = 'CANCELLED' WHERE ticket_id = %s",
        (tickets2[0]["ticket_id"],),
    )
    _execute(
        "UPDATE shipyard_cargo_tickets SET status = 'IN_STOCK' WHERE ticket_id = %s",
        (tickets2[1]["ticket_id"],),
    )

    manifest3, tickets3 = _upload_confirmed(
        client,
        auth_headers,
        "H99WB3",
        expected_arrival_date="2099-01-01",
    )
    _execute(
        "UPDATE shipyard_cargo_tickets SET status = 'IN_STOCK' WHERE ticket_id = %s",
        (tickets3[0]["ticket_id"],),
    )
    _execute(
        "UPDATE shipyard_cargo_tickets SET status = 'IN_STOCK' WHERE ticket_id = %s",
        (tickets3[1]["ticket_id"],),
    )
    _insert_reversal(tickets3[0]["ticket_id"], 1, status="ACTIVE")
    _insert_reversal(tickets3[1]["ticket_id"], 1, status="RESTOCKED")

    _insert_exception(manifest1, 1, "OPEN")
    _insert_exception(manifest2, 1, "CLOSED")

    # A VOID manifest with every counted state must not leak into the totals.
    manifest4, tickets4 = _upload_confirmed(
        client,
        auth_headers,
        "H99WB4",
        expected_arrival_date="2020-01-01",
    )
    _execute(
        """
        UPDATE shipyard_cargo_tickets
           SET status = 'PARTIAL', shortage_status = 'REPORTED'
         WHERE ticket_id = %s
        """,
        (tickets4[0]["ticket_id"],),
    )
    _execute(
        "UPDATE shipyard_cargo_tickets SET status = 'CANCELLED' WHERE ticket_id = %s",
        (tickets4[1]["ticket_id"],),
    )
    _insert_reversal(tickets4[0]["ticket_id"], 1, status="ACTIVE")
    _execute(
        "UPDATE shipyard_inbound_manifests SET status = 'VOID' WHERE manifest_id = %s",
        (manifest4,),
    )

    audit_before = _sql_one("SELECT COUNT(*) FROM audit_log")[0]
    response = client.get(SUMMARY_URL + "?warehouse_id=1", headers=auth_headers)
    assert response.status_code == 200, response.get_json()
    payload = response.get_json()

    assert set(payload) == EXPECTED_KEYS
    assert payload["warehouse_id"] == 1
    datetime.fromisoformat(payload["generated_at"])
    assert payload["pending_receiving_tickets"] == 1
    assert payload["pending_outbound_tickets"] == 1
    assert payload["shortage_tickets"] == 1
    assert payload["open_inbound_exceptions"] == 1
    assert payload["active_reversals"] == 1
    assert payload["open_exception_total"] == 2
    assert payload["overdue_receiving_tickets"] == 1
    assert _sql_one("SELECT COUNT(*) FROM audit_log")[0] == audit_before

    # Warehouse scoping: another warehouse sees nothing from warehouse 1.
    foreign = client.get(SUMMARY_URL + "?warehouse_id=2", headers=auth_headers)
    assert foreign.status_code == 200, foreign.get_json()
    foreign_payload = foreign.get_json()
    assert foreign_payload["warehouse_id"] == 2
    for key in EXPECTED_KEYS - {"warehouse_id", "generated_at"}:
        assert foreign_payload[key] == 0, (key, foreign_payload)


def test_workbench_summary_requires_inventory_page_and_manager_role(
    client,
    auth_headers,
):
    manager_ok = _create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["dashboard", "inventory"],
    )
    ok = client.get(SUMMARY_URL + "?warehouse_id=1", headers=manager_ok)
    assert ok.status_code == 200, ok.get_json()

    manager_no_page = _create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["dashboard"],
    )
    denied = client.get(SUMMARY_URL + "?warehouse_id=1", headers=manager_no_page)
    assert denied.status_code == 403
    assert denied.get_json() == {
        "error": "Permission denied",
        "page_key": "inventory",
    }

    for role in ("RECEIVER", "VIEWER"):
        wrong_role = _create_role_user(
            client,
            auth_headers,
            role=role,
            page_keys=["dashboard", "inventory"],
        )
        forbidden = client.get(
            SUMMARY_URL + "?warehouse_id=1",
            headers=wrong_role,
        )
        assert forbidden.status_code == 403, (role, forbidden.get_json())
        assert forbidden.get_json()["error"] == "role_forbidden"


def test_workbench_summary_rejects_cross_warehouse_and_invalid(
    client,
    auth_headers,
):
    scoped = _create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["dashboard", "inventory"],
        warehouse_ids=[2],
    )
    denied = client.get(SUMMARY_URL + "?warehouse_id=1", headers=scoped)
    assert denied.status_code == 403
    assert denied.get_json() == {"error": "Access denied for this warehouse"}

    missing = client.get(SUMMARY_URL, headers=auth_headers)
    assert missing.status_code == 400
    assert missing.get_json()["error"] == "warehouse_id must be an integer"

    non_integer = client.get(SUMMARY_URL + "?warehouse_id=abc", headers=auth_headers)
    assert non_integer.status_code == 400
    assert non_integer.get_json()["error"] == "warehouse_id must be an integer"

    unknown = client.get(SUMMARY_URL + "?warehouse_id=9999", headers=auth_headers)
    assert unknown.status_code == 404
    assert unknown.get_json()["error"] == "warehouse_not_found"

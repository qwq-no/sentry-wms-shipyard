"""B194 prewarehouse daily needs, delivery masters and approval workflow."""

from __future__ import annotations

from datetime import datetime, timezone
import os
from pathlib import Path
import threading
import time
import uuid

import psycopg2
import pytest
from sqlalchemy.orm import sessionmaker

import models.database as database
from services.shipyard import prewarehouse_daily_need_service as service
from services.shipyard.errors import PreWarehouseDailyNeedConflictError
from tests.shipyard import test_prewarehouse_drawing_counting as drawing
from tests.shipyard import test_prewarehouse_outbound as outbound


ROOT = Path(__file__).resolve().parents[3]
MIGRATION_130 = ROOT / "db" / "migrations" / "130_shipyard_prewarehouse_daily_needs.sql"
BASE = "/api/shipyard/prewarehouse"
RESOURCES = f"{BASE}/delivery-resources"
WORKERS = f"{BASE}/delivery-workers"
NEEDS = f"{BASE}/daily-needs"

NEW_TABLES = {
    "shipyard_prewarehouse_delivery_resources",
    "shipyard_prewarehouse_delivery_workers",
    "shipyard_prewarehouse_daily_needs",
    "shipyard_prewarehouse_daily_need_assignments",
    "shipyard_prewarehouse_daily_need_applications",
    "shipyard_prewarehouse_daily_need_application_assignments",
    "shipyard_prewarehouse_daily_need_history",
}


def _apply_migration():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    try:
        with connection.cursor() as cursor:
            cursor.execute(MIGRATION_130.read_text(encoding="utf-8"))
    finally:
        connection.close()


if MIGRATION_130.is_file():
    _apply_migration()


@pytest.fixture(scope="module", autouse=True)
def _daily_need_schema():
    if MIGRATION_130.is_file():
        _apply_migration()
    yield


def _sql_one(sql, params=None):
    return drawing._sql_one(sql, params)


def _create_user(client, admin_headers, *, role, page_keys, warehouse_ids=(1,)):
    token = uuid.uuid4().hex[:8]
    username = f"b194-{role.lower()}-{token}"
    password = f"B194-{token}-Zz1!"
    created = client.post(
        "/api/admin/users",
        json={
            "username": username,
            "password": password,
            "full_name": f"B194 {role}",
            "role": role,
            "warehouse_ids": list(warehouse_ids),
        },
        headers=admin_headers,
    )
    assert created.status_code == 201, created.get_json()
    user_id = created.get_json()["user_id"]
    permissions = client.put(
        f"/api/admin/users/{user_id}/permissions",
        json={"page_keys": list(page_keys)},
        headers=admin_headers,
    )
    assert permissions.status_code == 200, permissions.get_json()
    login = client.post("/api/auth/login", json={"username": username, "password": password})
    assert login.status_code == 200, login.get_json()
    return {"Authorization": f"Bearer {login.get_json()['token']}"}, username, user_id


def _master_create(client, headers, kind, name, *, warehouse_id=1, **extra):
    body = {"warehouse_id": warehouse_id, "name": name, **extra}
    return client.post(f"{BASE}/{kind}", json=body, headers=headers)


def _master_ok(client, headers, kind, name, *, warehouse_id=1, **extra):
    response = _master_create(
        client, headers, kind, name, warehouse_id=warehouse_id, **extra
    )
    assert response.status_code == 201, response.get_json()
    return response.get_json()


def _pair(client, headers, label, *, warehouse_id=1):
    resource = _master_ok(
        client, headers, "delivery-resources", f"资源-{label}", warehouse_id=warehouse_id
    )
    worker = _master_ok(
        client, headers, "delivery-workers", f"配送员-{label}", warehouse_id=warehouse_id
    )
    return resource["id"], worker["id"]


def _post_need(client, headers, *, warehouse_id=1, **overrides):
    body = {"warehouse_id": warehouse_id, "ship_no": "H-B194", "pallet_no": "P-B194"}
    body.update(overrides)
    return client.post(NEEDS, json=body, headers=headers)


def _new_need(client, headers, *, warehouse_id=1, **overrides):
    response = _post_need(
        client, headers, warehouse_id=warehouse_id, **overrides
    )
    assert response.status_code == 201, response.get_json()
    return response.get_json()


def _assign_body(pairs):
    return {
        "assignments": [
            {"resource_id": resource_id, "worker_id": worker_id}
            for resource_id, worker_id in pairs
        ]
    }


def _put_assignments(client, headers, need_id, pairs):
    return client.put(
        f"{NEEDS}/{need_id}/assignments", json=_assign_body(pairs), headers=headers
    )


def _assign_ok(client, headers, need_id, pairs):
    response = _put_assignments(client, headers, need_id, pairs)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _submit(client, headers, need_id, body=None):
    return client.post(
        f"{NEEDS}/{need_id}/application/submit",
        json={} if body is None else body,
        headers=headers,
    )


def _approve(client, headers, need_id, body=None):
    return client.post(
        f"{NEEDS}/{need_id}/application/approve",
        json={} if body is None else body,
        headers=headers,
    )


def _reject(client, headers, need_id, reason):
    return client.post(
        f"{NEEDS}/{need_id}/application/reject",
        json={"reason": reason},
        headers=headers,
    )


def _detail(client, headers, need_id):
    return client.get(f"{NEEDS}/{need_id}", headers=headers)


def _history(client, headers, need_id):
    response = client.get(f"{NEEDS}/{need_id}/history", headers=headers)
    assert response.status_code == 200, response.get_json()
    return response.get_json()["items"]


def _expect(response, status, code=None, reason=None):
    assert response.status_code == status, response.get_json()
    body = response.get_json()
    if code is not None:
        assert body["error"] == code
    if reason is not None:
        assert body["reason"] == reason
    return body


def _non_daily_table_digests():
    table_rows = _sql_one(
        """
        SELECT array_agg(tablename ORDER BY tablename)
          FROM pg_tables
         WHERE schemaname = 'public'
           AND tablename NOT IN (
               'audit_log', 'audit_log_chain_head',
               'shipyard_prewarehouse_delivery_resources',
               'shipyard_prewarehouse_delivery_workers',
               'shipyard_prewarehouse_daily_needs',
               'shipyard_prewarehouse_daily_need_assignments',
               'shipyard_prewarehouse_daily_need_applications',
               'shipyard_prewarehouse_daily_need_application_assignments',
               'shipyard_prewarehouse_daily_need_history'
           )
        """
    )[0]
    digests = {}
    for table in table_rows:
        row = _sql_one(
            f"""
            SELECT md5(coalesce(string_agg(t::text, chr(10) ORDER BY t::text), ''))
              FROM "{table}" t
            """  # noqa: S608 - names come from pg_tables, not request input
        )
        digests[table] = row[0]
    return digests


def test_migration_130_is_repeatable_and_uses_separate_tables():
    _apply_migration()
    _apply_migration()
    tables = {
        row[0]
        for row in drawing._sql_all(
            "SELECT tablename FROM pg_tables WHERE schemaname = 'public'"
        )
    }
    assert NEW_TABLES <= tables
    daily_columns = {
        row[0]
        for row in drawing._sql_all(
            "SELECT column_name FROM information_schema.columns "
            "WHERE table_name = 'shipyard_prewarehouse_daily_needs'"
        )
    }
    assert {
        "need_id", "warehouse_id", "version", "ship_no", "section_no",
        "pallet_no", "pallet_name", "work_order_status", "applicant_name",
        "department", "delivery_address", "contact_name", "contact_phone",
        "demand_window_text", "arrival_status", "confirmation_status",
        "confirmed_by", "completed_at", "application_status", "submitted_by",
        "submitted_at", "decided_by", "decided_at", "rejection_reason",
        "created_by", "updated_by", "created_at", "updated_at",
    } <= daily_columns
    assert not any("quantity" in column for column in daily_columns)
    for table in (
        "shipyard_prewarehouse_delivery_resources",
        "shipyard_prewarehouse_delivery_workers",
    ):
        columns = {
            row[0]
            for row in drawing._sql_all(
                "SELECT column_name FROM information_schema.columns WHERE table_name = %s",
                (table,),
            )
        }
        assert {"warehouse_id", "name", "remark", "is_active", "created_at", "updated_at"} <= columns
    assert outbound.ORDERS_URL.endswith("/outbound-orders")


def test_delivery_masters_crud_soft_inactive_validation_and_scope(
    client, auth_headers
):
    first = _master_create(
        client, auth_headers, "delivery-resources", "  叉车甲  ", remark="  备注甲  "
    )
    assert first.status_code == 201, first.get_json()
    resource = first.get_json()
    assert resource["name"] == "叉车甲" and resource["remark"] == "备注甲"
    assert resource["is_active"] is True and resource["warehouse_id"] == 1
    assert {"id", "created_at", "updated_at"} <= set(resource)
    duplicate_name = _master_ok(client, auth_headers, "delivery-resources", "叉车甲")
    assert duplicate_name["id"] != resource["id"]
    worker = _master_ok(client, auth_headers, "delivery-workers", "司机甲", remark="司机备注")
    assert worker["name"] == "司机甲" and worker["is_active"] is True

    for body in (
        {"warehouse_id": 1, "name": "   "},
        {"warehouse_id": 1, "name": "x" * 101},
        {"warehouse_id": 1, "name": "ok", "remark": "x" * 501},
        {"warehouse_id": 1, "name": "ok", "is_active": "false"},
        {"warehouse_id": 1, "name": "ok", "unknown": 1},
        {"warehouse_id": True, "name": "ok"},
        {"warehouse_id": 1, "name": 123},
    ):
        response = client.post(RESOURCES, json=body, headers=auth_headers)
        assert response.status_code == 422, response.get_json()

    patched = client.patch(
        f"{RESOURCES}/{resource['id']}",
        json={"name": "  叉车甲乙  ", "remark": "  新备注  ", "is_active": False},
        headers=auth_headers,
    )
    assert patched.status_code == 200, patched.get_json()
    updated = patched.get_json()
    assert updated["name"] == "叉车甲乙" and updated["remark"] == "新备注"
    assert updated["is_active"] is False and updated["warehouse_id"] == 1
    assert updated["updated_at"] >= resource["updated_at"]
    default = client.get(RESOURCES, query_string={"warehouse_id": 1}, headers=auth_headers)
    assert default.status_code == 200
    assert [item["id"] for item in default.get_json()["items"]] == [duplicate_name["id"]]
    all_items = client.get(
        RESOURCES,
        query_string={"warehouse_id": 1, "include_inactive": 1},
        headers=auth_headers,
    ).get_json()
    assert {item["id"] for item in all_items["items"]} == {resource["id"], duplicate_name["id"]}
    assert all_items["total"] == 2
    worker_patch = client.patch(
        f"{WORKERS}/{worker['id']}",
        json={"is_active": False, "remark": None},
        headers=auth_headers,
    )
    assert worker_patch.status_code == 200 and worker_patch.get_json()["is_active"] is False
    assert worker_patch.get_json()["remark"] is None
    assert client.get(
        WORKERS, query_string={"warehouse_id": 1}, headers=auth_headers
    ).get_json()["items"] == []
    assert len(client.get(
        WORKERS,
        query_string={"warehouse_id": 1, "include_inactive": "true"},
        headers=auth_headers,
    ).get_json()["items"]) == 1
    for body in ({}, {"unknown": 1}, {"name": " "}, {"name": "x" * 101}):
        bad = client.patch(f"{RESOURCES}/{resource['id']}", json=body, headers=auth_headers)
        assert bad.status_code == 422, bad.get_json()
    missing = client.patch(
        f"{RESOURCES}/{uuid.uuid4()}", json={"name": "不存在"}, headers=auth_headers
    )
    _expect(missing, 404, "prewarehouse_daily_need_not_found")
    assert client.delete(
        f"{RESOURCES}/{resource['id']}", headers=auth_headers
    ).status_code == 405

    other = _master_ok(
        client, auth_headers, "delivery-resources", "二仓资源", warehouse_id=2
    )
    outbound_headers, _username, _user_id = _create_user(
        client,
        auth_headers,
        role="OUTBOUND",
        page_keys=["shipyard-outbound"],
        warehouse_ids=(1,),
    )
    _expect(
        client.post(
            RESOURCES,
            json={"warehouse_id": 2, "name": "越权资源"},
            headers=outbound_headers,
        ),
        403,
    )
    _expect(
        client.get(
            RESOURCES, query_string={"warehouse_id": 2}, headers=outbound_headers
        ),
        403,
    )
    _expect(
        client.get(
            WORKERS, query_string={"warehouse_id": 2}, headers=outbound_headers
        ),
        403,
    )
    _expect(
        client.patch(
            f"{RESOURCES}/{other['id']}",
            json={"name": "越权改名"},
            headers=outbound_headers,
        ),
        403,
    )
    _expect(
        client.get(RESOURCES, query_string={"warehouse_id": 1, "include_inactive": "x"}),
        422,
    )
    assert len(client.get(
        RESOURCES, query_string={"warehouse_id": 2}, headers=auth_headers
    ).get_json()["items"]) == 1


def test_daily_need_create_fields_validation_list_filters_and_pagination(
    client, auth_headers
):
    minimal = _new_need(client, auth_headers)
    assert minimal["application_status"] == "DRAFT" and minimal["version"] == 1
    assert minimal["attempt_no"] == 0 and minimal["assignments"] == []
    assert minimal["applications"] == []
    assert minimal["created_by"] == "admin" and minimal["updated_by"] == "admin"
    assert minimal["completed_at"] is None and minimal["applicant_name"] is None
    assert minimal["ship_no"] == "H-B194" and minimal["pallet_no"] == "P-B194"
    for field in (
        "section_no", "pallet_name", "work_order_status", "applicant_name",
        "department", "delivery_address", "contact_name", "contact_phone",
        "demand_window_text", "arrival_status", "confirmation_status",
        "confirmed_by", "completed_at", "submitted_by", "submitted_at",
        "decided_by", "decided_at", "decision_note", "rejection_reason",
        "created_at", "updated_at",
    ):
        assert field in minimal
    created_events = _history(client, auth_headers, minimal["id"])
    assert [event["type"] for event in created_events] == ["CREATED"]
    assert created_events[0]["from_status"] is None
    assert created_events[0]["to_status"] == "DRAFT"
    assert created_events[0]["actor_name"] == "admin"

    full = _new_need(
        client,
        auth_headers,
        ship_no="  H-B194-FULL  ",
        pallet_no=" P-FULL ",
        section_no=" S-01 ",
        pallet_name="托盘名",
        work_order_status="  现场原始态X  ",
        applicant_name="王申请",
        department="Quality Dept",
        delivery_address="上海市某路 1 号",
        contact_name="联系人",
        contact_phone="13800000000",
        demand_window_text="上午 8-10 点",
        arrival_status="原始到货态",
        confirmation_status="原始确认态",
        confirmed_by="现场确认人",
        completed_at="2026-12-28T10:15:30+08:00",
    )
    assert full["ship_no"] == "H-B194-FULL" and full["pallet_no"] == "P-FULL"
    assert full["section_no"] == "S-01"
    assert full["work_order_status"] == "现场原始态X"
    assert full["department"] == "Quality Dept"
    assert datetime.fromisoformat(full["completed_at"]) == datetime(
        2026, 12, 28, 2, 15, 30, tzinfo=timezone.utc
    )
    assert full["applicant_name"] == "王申请"
    assert full["created_by"] == "admin" and full["submitted_by"] is None

    bad_payloads = [
        {},
        {"warehouse_id": 1, "ship_no": "H"},
        {"warehouse_id": 1, "ship_no": " ", "pallet_no": "P"},
        {"warehouse_id": 1, "ship_no": "H", "pallet_no": " "},
        {"warehouse_id": 1, "ship_no": "x" * 256, "pallet_no": "P"},
        {"warehouse_id": 1, "ship_no": "H", "pallet_no": "P", "section_no": "x" * 256},
        {"warehouse_id": 1, "ship_no": "H", "pallet_no": "P", "completed_at": "not-a-date"},
        {"warehouse_id": 1, "ship_no": "H", "pallet_no": "P", "completed_at": "2026-12-28"},
        {
            "warehouse_id": 1, "ship_no": "H", "pallet_no": "P",
            "completed_at": "2026-12-28T10:00:00",
        },
        {"warehouse_id": 1, "ship_no": "H", "pallet_no": "P", "application_status": "APPROVED"},
        {"warehouse_id": 1, "ship_no": "H", "pallet_no": "P", "quantity": 5},
        {"warehouse_id": 1, "ship_no": "H", "pallet_no": "P", "applicant_name": "x" * 101},
        {"warehouse_id": 1, "ship_no": "H", "pallet_no": "P", "contact_name": 5},
    ]
    for body in bad_payloads:
        response = client.post(NEEDS, json=body, headers=auth_headers)
        assert response.status_code == 422, (body, response.get_json())
    assert client.post(
        NEEDS,
        json={"warehouse_id": 2147483647, "ship_no": "H", "pallet_no": "P"},
        headers=auth_headers,
    ).status_code == 404

    ids = [minimal["id"], full["id"]]
    for index in range(2):
        time.sleep(0.003)
        item = _new_need(
            client,
            auth_headers,
            ship_no="H-FILTER" if index == 0 else "H-OTHER",
            pallet_no="P-FILTER" if index == 0 else "P-OTHER",
            applicant_name="筛选专用" if index == 0 else "另一人",
        )
        ids.append(item["id"])
    listed = client.get(
        NEEDS, query_string={"warehouse_id": 1}, headers=auth_headers
    )
    assert listed.status_code == 200, listed.get_json()
    assert listed.get_json()["total"] == 4
    assert [item["id"] for item in listed.get_json()["items"]] == list(reversed(ids))
    assert all(
        item["assignments"] == [] for item in listed.get_json()["items"]
    )

    def query(**params):
        return client.get(
            NEEDS, query_string={"warehouse_id": 1, **params}, headers=auth_headers
        )

    assert [x["id"] for x in query(application_status="DRAFT").get_json()["items"]] == list(reversed(ids))
    assert query(application_status="PENDING").get_json() == {"items": [], "total": 0}
    assert [x["id"] for x in query(ship_no="H-FILTER").get_json()["items"]] == [ids[2]]
    assert [x["id"] for x in query(pallet_no="P-FULL").get_json()["items"]] == [full["id"]]
    assert [x["id"] for x in query(q="王申请").get_json()["items"]] == [full["id"]]
    assert [x["id"] for x in query(q="quality").get_json()["items"]] == [full["id"]]
    assert [x["id"] for x in query(q="现场原始态x").get_json()["items"]] == [full["id"]]
    assert [x["id"] for x in query(q="筛选专用").get_json()["items"]] == [ids[2]]
    assert query(q="%").get_json()["total"] == 0
    assert query(q=ids[2]).get_json()["total"] == 0
    assert query(q="' OR 1=1 --").get_json()["total"] == 0
    page1 = query(limit=2, offset=0).get_json()
    page2 = query(limit=2, offset=2).get_json()
    assert page1["total"] == page2["total"] == 4
    assert [x["id"] for x in page1["items"]] == list(reversed(ids))[:2]
    assert [x["id"] for x in page2["items"]] == list(reversed(ids))[2:]
    for params in (
        {"application_status": "NOPE"},
        {"limit": 0},
        {"limit": 201},
        {"limit": "x"},
        {"offset": -1},
    ):
        assert query(**params).status_code == 422, params
    assert query(q="a\x00b").status_code == 422
    assert query(ship_no="H\x00B194").status_code == 422
    assert client.get(NEEDS, headers=auth_headers).status_code == 422


def test_draft_rejected_editable_pending_approved_locked_and_site_manual_history(
    client, auth_headers
):
    need = _new_need(client, auth_headers)
    need_id = need["id"]
    dynamic_statuses = {
        "work_order_status": "未知工序-保留",
        "arrival_status": "现场自定义到货",
        "confirmation_status": "队部手填确认",
        "confirmed_by": "手填确认人",
        "completed_at": None,
    }
    patched = client.patch(
        f"{NEEDS}/{need_id}",
        json={
            "section_no": "  S-1  ",
            "pallet_no": " P-NEW ",
            "applicant_name": "申请人甲",
            "work_order_status": "未知状态A",
        },
        headers=auth_headers,
    )
    assert patched.status_code == 200, patched.get_json()
    assert patched.get_json()["version"] == 2
    assert patched.get_json()["section_no"] == "S-1"
    assert patched.get_json()["pallet_no"] == "P-NEW"
    for body in (
        {"unknown": "x"},
        {"ship_no": " "},
        {"section_no": "x" * 256},
        {"completed_at": "bad"},
        {"completed_at": "2026-12-28T10:00:00"},
        {},
        {"application_status": "APPROVED"},
    ):
        assert client.patch(
            f"{NEEDS}/{need_id}", json=body, headers=auth_headers
        ).status_code == 422, body
    unchanged = _detail(client, auth_headers, need_id).get_json()
    assert unchanged["version"] == 2 and unchanged["section_no"] == "S-1"

    site = client.patch(
        f"{NEEDS}/{need_id}/site-status",
        json={"work_order_status": " 现场自定义态 ", "arrival_status": " 未到? "},
        headers=auth_headers,
    )
    assert site.status_code == 200, site.get_json()
    body = site.get_json()
    assert body["application_status"] == "DRAFT" and body["version"] == 3
    assert body["work_order_status"] == "现场自定义态"
    assert body["arrival_status"] == "未到?"
    assert body["confirmation_status"] is None and body["confirmed_by"] is None
    assert body["assignments"] == [] and body["submitted_by"] is None
    events = _history(client, auth_headers, need_id)
    last = events[-1]
    assert last["type"] == "SITE_STATUS_UPDATED"
    assert last["from_status"] == last["to_status"] == "DRAFT"
    assert last["changes"]["work_order_status"] == {
        "from": "未知状态A", "to": "现场自定义态"
    }
    assert last["changes"]["arrival_status"] == {"from": None, "to": "未到?"}

    site2 = client.patch(
        f"{NEEDS}/{need_id}/site-status",
        json={"completed_at": "2026-12-28T10:15:30+08:00", "confirmation_status": "队部手填"},
        headers=auth_headers,
    )
    assert site2.status_code == 200
    assert site2.get_json()["version"] == 4
    assert datetime.fromisoformat(site2.get_json()["completed_at"]) == datetime(
        2026, 12, 28, 2, 15, 30, tzinfo=timezone.utc
    )
    assert site2.get_json()["arrival_status"] == "未到?"
    assert site2.get_json()["confirmed_by"] is None
    assert site2.get_json()["application_status"] == "DRAFT"
    assert client.patch(
        f"{NEEDS}/{need_id}/site-status",
        json={"completed_at": "2026-12-28T10:00:00"},
        headers=auth_headers,
    ).status_code == 422
    assert client.patch(
        f"{NEEDS}/{need_id}/site-status", json={"application_status": "APPROVED"}, headers=auth_headers
    ).status_code == 422
    assert _detail(client, auth_headers, need_id).get_json()["version"] == 4

    pair = _pair(client, auth_headers, "锁定测试")
    assigned = _assign_ok(client, auth_headers, need_id, [pair])
    assert assigned["version"] == 5
    submitted = _submit(client, auth_headers, need_id)
    assert submitted.status_code == 200, submitted.get_json()
    assert submitted.get_json()["version"] == 6
    assert submitted.get_json()["application_status"] == "PENDING"
    locked_patch = client.patch(
        f"{NEEDS}/{need_id}", json={"ship_no": "LOCKED"}, headers=auth_headers
    )
    _expect(locked_patch, 409, "prewarehouse_daily_need_conflict", "APPLICATION_LOCKED")
    _expect(
        _put_assignments(client, auth_headers, need_id, []),
        409,
        "prewarehouse_daily_need_conflict",
        "APPLICATION_LOCKED",
    )
    pending_site = client.patch(
        f"{NEEDS}/{need_id}/site-status",
        json={"arrival_status": "待审期间现场手改", "completed_at": None},
        headers=auth_headers,
    )
    assert pending_site.status_code == 200
    assert pending_site.get_json()["version"] == 7
    assert pending_site.get_json()["application_status"] == "PENDING"
    assert pending_site.get_json()["assignments"][0]["resource_id"] == pair[0]
    assert pending_site.get_json()["completed_at"] is None
    assert pending_site.get_json()["confirmed_by"] is None
    assert pending_site.get_json()["ship_no"] == "H-B194"

    manager_headers, manager_name, _manager_id = _create_user(
        client, auth_headers, role="SHIPYARD_MANAGER", page_keys=["shipyard-outbound"]
    )
    approved = _approve(client, manager_headers, need_id, {"note": " 同意安排 "})
    assert approved.status_code == 200, approved.get_json()
    assert approved.get_json()["version"] == 8
    assert approved.get_json()["application_status"] == "APPROVED"
    assert approved.get_json()["decided_by"] == manager_name
    assert approved.get_json()["decision_note"] == "同意安排"
    _expect(
        client.patch(f"{NEEDS}/{need_id}", json={"section_no": "X"}, headers=auth_headers),
        409,
        "prewarehouse_daily_need_conflict",
        "APPLICATION_LOCKED",
    )
    after_approved_site = client.patch(
        f"{NEEDS}/{need_id}/site-status",
        json={"work_order_status": "批准后现场手改"},
        headers=auth_headers,
    )
    assert after_approved_site.status_code == 200
    assert after_approved_site.get_json()["version"] == 9
    assert after_approved_site.get_json()["application_status"] == "APPROVED"
    assert after_approved_site.get_json()["assignments"][0]["resource_id"] == pair[0]

    events = _history(client, auth_headers, need_id)
    assert [event["type"] for event in events] == [
        "CREATED",
        "UPDATED",
        "SITE_STATUS_UPDATED",
        "SITE_STATUS_UPDATED",
        "ASSIGNMENTS_UPDATED",
        "SUBMITTED",
        "SITE_STATUS_UPDATED",
        "APPROVED",
        "SITE_STATUS_UPDATED",
    ]
    assert [event["id"] for event in events] == sorted(event["id"] for event in events)
    assert [event["at"] for event in events] == sorted(event["at"] for event in events)
    site_events = [event for event in events if event["type"] == "SITE_STATUS_UPDATED"]
    assert len(site_events) == 4
    for event in site_events:
        assert event["from_status"] == event["to_status"]
        assert set(event["changes"]) <= set(dynamic_statuses)
        for field_change in event["changes"].values():
            assert set(field_change) == {"from", "to"}
    assert events[1]["changes"]["section_no"] == {"from": None, "to": "S-1"}
    assert events[4]["changes"]["from"] == []
    assert events[4]["changes"]["to"][0]["resource_id"] == pair[0]
    assert events[5]["changes"]["assignments"][0]["resource_id"] == pair[0]
    assert events[7]["changes"]["note"] == "同意安排"
    assert events[7]["actor_name"] == manager_name
    assert all(event["actor_id"] > 0 and event["actor_name"] for event in events)


def test_assignments_multi_group_order_dedupe_active_and_cross_warehouse(
    client, auth_headers
):
    need = _new_need(client, auth_headers)
    need_id = need["id"]
    pairs = [
        _pair(client, auth_headers, f"多组-{index}") for index in range(7)
    ]
    assigned = _assign_ok(client, auth_headers, need_id, pairs)
    assert len(assigned["assignments"]) == 7
    assert assigned["version"] == 2
    assert [item["resource_id"] for item in assigned["assignments"]] == [p[0] for p in pairs]
    assert [item["worker_id"] for item in assigned["assignments"]] == [p[1] for p in pairs]
    assert [item["resource_name"] for item in assigned["assignments"]] == [
        f"资源-多组-{index}" for index in range(7)
    ]
    assert [item["worker_name"] for item in assigned["assignments"]] == [
        f"配送员-多组-{index}" for index in range(7)
    ]
    reordered = list(reversed(pairs[:5]))
    reassigned = _assign_ok(client, auth_headers, need_id, reordered)
    assert reassigned["version"] == 3
    assert [item["resource_id"] for item in reassigned["assignments"]] == [p[0] for p in reordered]
    before_invalid = _detail(client, auth_headers, need_id).get_json()

    other_resource = _master_ok(
        client, auth_headers, "delivery-resources", "二仓资源2", warehouse_id=2
    )
    other_worker = _master_ok(
        client, auth_headers, "delivery-workers", "二仓配送员2", warehouse_id=2
    )
    inactive_resource = _master_ok(
        client, auth_headers, "delivery-resources", "停用资源2", is_active=False
    )
    inactive_worker = _master_ok(
        client, auth_headers, "delivery-workers", "停用配送员2", is_active=False
    )
    invalid_bodies = [
        {"assignments": []},
        {"assignments": [pairs[0], pairs[0]]},
        {"assignments": [{"resource_id": pairs[0][0], "worker_id": pairs[0][1], "x": 1}]},
        {"assignments": [{"resource_id": str(uuid.uuid4()), "worker_id": pairs[0][1]}]},
        {"assignments": [{"resource_id": pairs[0][0], "worker_id": str(uuid.uuid4())}]},
        {"assignments": [{"resource_id": pairs[0][1], "worker_id": pairs[0][0]}]},
        {"assignments": [{"resource_id": inactive_resource["id"], "worker_id": pairs[0][1]}]},
        {"assignments": [{"resource_id": pairs[0][0], "worker_id": inactive_worker["id"]}]},
        {"assignments": [{"resource_id": other_resource["id"], "worker_id": pairs[0][1]}]},
        {"assignments": [{"resource_id": pairs[0][0], "worker_id": other_worker["id"]}]},
        {"assignments": [{"resource_id": "not-a-uuid", "worker_id": pairs[0][1]}]},
        {"assignments": "not-a-list"},
        {"assignments": [pairs[0]], "other": 1},
        {},
    ]
    for body in invalid_bodies:
        response = client.put(f"{NEEDS}/{need_id}/assignments", json=body, headers=auth_headers)
        assert response.status_code == 422, (body, response.get_json())
    after_invalid = _detail(client, auth_headers, need_id).get_json()
    assert after_invalid == before_invalid

    no_assignment = _new_need(client, auth_headers, ship_no="H-NO-ASSIGN")
    response = _submit(client, auth_headers, no_assignment["id"])
    _expect(response, 409, "prewarehouse_daily_need_conflict", "ASSIGNMENTS_REQUIRED")
    assert _detail(client, auth_headers, no_assignment["id"]).get_json()["version"] == 1
    assert _detail(client, auth_headers, no_assignment["id"]).get_json()["applications"] == []
    assert [event["type"] for event in _history(client, auth_headers, no_assignment["id"])] == ["CREATED"]

    disabled_need = _new_need(client, auth_headers, ship_no="H-DISABLED")
    resource_for_disable, worker_for_disable = _pair(client, auth_headers, "停用前选择")
    _assign_ok(client, auth_headers, disabled_need["id"], [(resource_for_disable, worker_for_disable)])
    off = client.patch(
        f"{RESOURCES}/{resource_for_disable}", json={"is_active": False}, headers=auth_headers
    )
    assert off.status_code == 200
    _expect(
        _submit(client, auth_headers, disabled_need["id"]),
        422,
        "prewarehouse_daily_need_invalid",
    )
    disabled_detail = _detail(client, auth_headers, disabled_need["id"]).get_json()
    assert disabled_detail["application_status"] == "DRAFT"
    assert disabled_detail["version"] == 2 and disabled_detail["applications"] == []
    assert [event["type"] for event in _history(client, auth_headers, disabled_need["id"])] == [
        "CREATED", "ASSIGNMENTS_UPDATED"
    ]


def test_submit_snapshot_rename_deactivate_reject_and_approve_once(client, auth_headers):
    outbound_headers, outbound_name, outbound_id = _create_user(
        client, auth_headers, role="OUTBOUND", page_keys=["shipyard-outbound"]
    )
    manager_headers, manager_name, manager_id = _create_user(
        client, auth_headers, role="SHIPYARD_MANAGER", page_keys=["shipyard-outbound"]
    )
    resource_id, worker_id = _pair(client, auth_headers, "快照")
    need = _new_need(
        client,
        outbound_headers,
        ship_no="H-SNAPSHOT",
        applicant_name="只是申请人不是操作人",
    )
    need_id = need["id"]
    assert need["created_by"] == outbound_name
    assert need["submitted_by"] is None
    assigned = _assign_ok(client, outbound_headers, need_id, [(resource_id, worker_id)])
    assert assigned["assignments"] == [
        {
            "resource_id": resource_id,
            "worker_id": worker_id,
            "resource_name": "资源-快照",
            "worker_name": "配送员-快照",
        }
    ]
    submitted_response = _submit(client, outbound_headers, need_id)
    assert submitted_response.status_code == 200, submitted_response.get_json()
    submitted = submitted_response.get_json()
    assert submitted["application_status"] == "PENDING"
    assert submitted["attempt_no"] == 1
    assert submitted["submitted_by"] == outbound_name
    assert submitted["created_by"] == outbound_name
    assert submitted["applicant_name"] == "只是申请人不是操作人"
    assert submitted["decided_by"] is None
    assert submitted["applications"][0]["status"] == "PENDING"
    assert submitted["applications"][0]["submitted_by"] == outbound_name
    assert submitted["applications"][0]["assignments"][0]["resource_name"] == "资源-快照"
    submission_event = _history(client, outbound_headers, need_id)[-1]
    assert submission_event["type"] == "SUBMITTED"
    assert submission_event["actor_id"] == outbound_id
    assert submission_event["actor_name"] == outbound_name
    assert submission_event["to_status"] == "PENDING"
    assert submission_event["changes"]["attempt_no"] == 1
    pending_version = submitted["version"]
    _expect(
        _submit(client, outbound_headers, need_id),
        409,
        "prewarehouse_daily_need_conflict",
        "NOT_EDITABLE",
    )

    renamed_resource = client.patch(
        f"{RESOURCES}/{resource_id}", json={"name": "资源-后来改名", "is_active": False}, headers=auth_headers
    )
    assert renamed_resource.status_code == 200
    renamed_worker = client.patch(
        f"{WORKERS}/{worker_id}", json={"name": "配送员-后来改名", "is_active": False}, headers=auth_headers
    )
    assert renamed_worker.status_code == 200
    frozen = _detail(client, outbound_headers, need_id).get_json()
    assert frozen["version"] == pending_version
    assert frozen["assignments"][0]["resource_name"] == "资源-快照"
    assert frozen["assignments"][0]["worker_name"] == "配送员-快照"
    assert frozen["applications"][0]["assignments"][0]["resource_name"] == "资源-快照"
    _expect(
        _put_assignments(client, outbound_headers, need_id, []),
        409,
        "prewarehouse_daily_need_conflict",
        "APPLICATION_LOCKED",
    )

    approved = _approve(client, manager_headers, need_id, {"note": "  同意发放  "})
    assert approved.status_code == 200, approved.get_json()
    approved_body = approved.get_json()
    assert approved_body["application_status"] == "APPROVED"
    assert approved_body["decided_by"] == manager_name
    assert approved_body["decision_note"] == "同意发放"
    assert approved_body["rejection_reason"] is None
    assert approved_body["assignments"][0]["resource_name"] == "资源-快照"
    assert approved_body["applications"][0]["status"] == "APPROVED"
    assert approved_body["applications"][0]["decided_by"] == manager_name
    assert approved_body["applications"][0]["decision_note"] == "同意发放"
    assert approved_body["applications"][0]["assignments"][0]["worker_name"] == "配送员-快照"
    assert _approve(client, manager_headers, need_id).status_code == 409
    _expect(_reject(client, manager_headers, need_id, "重复决定"), 409)
    _expect(_submit(client, outbound_headers, need_id), 409)
    events = _history(client, outbound_headers, need_id)
    assert [event["type"] for event in events] == [
        "CREATED", "ASSIGNMENTS_UPDATED", "SUBMITTED", "APPROVED"
    ]
    assert events[0]["actor_id"] == outbound_id
    assert events[2]["actor_id"] == outbound_id
    assert events[3]["actor_id"] == manager_id
    assert events[3]["from_status"] == "PENDING"
    assert events[3]["to_status"] == "APPROVED"
    assert events[3]["changes"]["note"] == "同意发放"


def test_reject_modify_resubmit_approve_keeps_old_attempts_and_reasons(
    client, auth_headers
):
    outbound_headers, outbound_name, _ = _create_user(
        client, auth_headers, role="OUTBOUND", page_keys=["shipyard-outbound"]
    )
    manager_headers, manager_name, _ = _create_user(
        client, auth_headers, role="SHIPYARD_MANAGER", page_keys=["shipyard-outbound"]
    )
    first_pair = _pair(client, auth_headers, "驳回旧")
    second_pair = _pair(client, auth_headers, "再提交新")
    need = _new_need(client, outbound_headers, ship_no="H-REJECT")
    need_id = need["id"]
    _assign_ok(client, outbound_headers, need_id, [first_pair])
    first_submit = _submit(client, outbound_headers, need_id)
    assert first_submit.status_code == 200
    first_submitted_at = first_submit.get_json()["submitted_at"]
    first_app_id = first_submit.get_json()["applications"][0]["id"]

    rejected_response = _reject(client, manager_headers, need_id, "  资料不足，请补充  ")
    assert rejected_response.status_code == 200, rejected_response.get_json()
    rejected = rejected_response.get_json()
    assert rejected["application_status"] == "REJECTED"
    assert rejected["rejection_reason"] == "资料不足，请补充"
    assert rejected["decided_by"] == manager_name and rejected["decided_at"]
    assert rejected["decision_note"] is None
    assert rejected["submitted_by"] == outbound_name
    assert rejected["submitted_at"] == first_submitted_at
    assert rejected["applications"][0]["status"] == "REJECTED"
    assert rejected["applications"][0]["rejection_reason"] == "资料不足，请补充"
    assert rejected["applications"][0]["decided_by"] == manager_name
    assert rejected["applications"][0]["assignments"][0]["resource_name"] == "资源-驳回旧"
    _expect(_reject(client, manager_headers, need_id, "重复驳回"), 409)
    _expect(_approve(client, manager_headers, need_id), 409)

    rename = client.patch(
        f"{RESOURCES}/{first_pair[0]}", json={"name": "资源-驳回旧-已改名"}, headers=auth_headers
    )
    assert rename.status_code == 200
    deactivate = client.patch(
        f"{WORKERS}/{first_pair[1]}", json={"is_active": False}, headers=auth_headers
    )
    assert deactivate.status_code == 200
    rejected_live = _detail(client, outbound_headers, need_id).get_json()
    assert rejected_live["assignments"][0]["resource_name"] == "资源-驳回旧-已改名"
    assert rejected_live["assignments"][0]["worker_name"] == "配送员-驳回旧"
    assert rejected_live["applications"][0]["assignments"][0]["resource_name"] == "资源-驳回旧"

    modified = client.patch(
        f"{NEEDS}/{need_id}",
        json={"pallet_name": "驳回后修改", "section_no": "S-REJECT-2"},
        headers=outbound_headers,
    )
    assert modified.status_code == 200, modified.get_json()
    assert modified.get_json()["application_status"] == "REJECTED"
    assert modified.get_json()["rejection_reason"] == "资料不足，请补充"
    assert modified.get_json()["attempt_no"] == 1
    _expect(
        _submit(client, outbound_headers, need_id),
        422,
        "prewarehouse_daily_need_invalid",
    )
    assert _detail(client, outbound_headers, need_id).get_json()["application_status"] == "REJECTED"
    _assign_ok(client, outbound_headers, need_id, [second_pair])
    second_submit = _submit(client, outbound_headers, need_id)
    assert second_submit.status_code == 200, second_submit.get_json()
    resubmitted = second_submit.get_json()
    assert resubmitted["application_status"] == "PENDING"
    assert resubmitted["attempt_no"] == 2
    assert resubmitted["rejection_reason"] is None
    assert resubmitted["decided_by"] is None and resubmitted["decided_at"] is None
    assert resubmitted["decision_note"] is None
    assert [a["status"] for a in resubmitted["applications"]] == ["REJECTED", "PENDING"]
    old_attempt, new_attempt = resubmitted["applications"]
    assert old_attempt["id"] == first_app_id
    assert old_attempt["submitted_by"] == outbound_name
    assert old_attempt["submitted_at"] == first_submitted_at
    assert old_attempt["rejection_reason"] == "资料不足，请补充"
    assert old_attempt["decided_by"] == manager_name
    assert old_attempt["assignments"][0]["resource_id"] == first_pair[0]
    assert old_attempt["assignments"][0]["resource_name"] == "资源-驳回旧"
    assert new_attempt["attempt_no"] == 2 and new_attempt["assignments"][0]["resource_id"] == second_pair[0]
    assert resubmitted["assignments"][0]["resource_id"] == second_pair[0]
    assert resubmitted["assignments"][0]["resource_name"] == "资源-再提交新"

    approved = _approve(client, manager_headers, need_id, {"note": "第二次通过"})
    assert approved.status_code == 200, approved.get_json()
    final = approved.get_json()
    assert final["application_status"] == "APPROVED"
    assert final["decision_note"] == "第二次通过"
    assert final["applications"][0]["status"] == "REJECTED"
    assert final["applications"][0]["rejection_reason"] == "资料不足，请补充"
    assert final["applications"][1]["status"] == "APPROVED"
    events = _history(client, manager_headers, need_id)
    assert [event["type"] for event in events] == [
        "CREATED", "ASSIGNMENTS_UPDATED", "SUBMITTED", "REJECTED",
        "UPDATED", "ASSIGNMENTS_UPDATED", "SUBMITTED", "APPROVED"
    ]
    rejected_event = next(event for event in events if event["type"] == "REJECTED")
    assert rejected_event["from_status"] == "PENDING"
    assert rejected_event["to_status"] == "REJECTED"
    assert rejected_event["changes"]["reason"] == "资料不足，请补充"
    assert rejected_event["actor_name"] == manager_name
    submit_events = [event for event in events if event["type"] == "SUBMITTED"]
    assert [event["changes"]["attempt_no"] for event in submit_events] == [1, 2]
    assert [event["from_status"] for event in submit_events] == ["DRAFT", "REJECTED"]
    assert submit_events[0]["changes"]["assignments"][0]["resource_name"] == "资源-驳回旧"
    assert submit_events[1]["changes"]["assignments"][0]["resource_name"] == "资源-再提交新"


def test_permissions_roles_page_warehouse_scope_and_unknowns(client, auth_headers):
    pair = _pair(client, auth_headers, "权限")
    pending = _new_need(client, auth_headers, ship_no="H-PERMISSION")
    _assign_ok(client, auth_headers, pending["id"], [pair])
    assert _submit(client, auth_headers, pending["id"]).status_code == 200
    master = _master_ok(client, auth_headers, "delivery-resources", "权限修改对象")
    draft = _new_need(client, auth_headers, ship_no="H-PERM-DRAFT")
    need_url = f"{NEEDS}/{pending['id']}"
    history_url = f"{need_url}/history"

    manager, manager_name, _ = _create_user(
        client, auth_headers, role="SHIPYARD_MANAGER", page_keys=["shipyard-outbound"]
    )
    outbound, outbound_name, _ = _create_user(
        client, auth_headers, role="OUTBOUND", page_keys=["shipyard-outbound"]
    )
    viewer, _viewer_name, _ = _create_user(
        client, auth_headers, role="VIEWER", page_keys=["shipyard-outbound"]
    )
    receiver, _receiver_name, _ = _create_user(
        client, auth_headers, role="RECEIVER", page_keys=["shipyard-outbound"]
    )
    no_page, _no_name, _ = _create_user(
        client, auth_headers, role="OUTBOUND", page_keys=[]
    )
    wrong_page, _wrong_name, _ = _create_user(
        client, auth_headers, role="OUTBOUND", page_keys=["inbound"]
    )
    wrong_warehouse, _wrong_wh_name, _ = _create_user(
        client, auth_headers, role="OUTBOUND", page_keys=["shipyard-outbound"], warehouse_ids=(2,)
    )
    manager_no_page, _manager_np_name, _ = _create_user(
        client, auth_headers, role="SHIPYARD_MANAGER", page_keys=[]
    )

    for reader in (manager, outbound, viewer, receiver):
        for response in (
            client.get(NEEDS, query_string={"warehouse_id": 1}, headers=reader),
            client.get(need_url, headers=reader),
            client.get(history_url, headers=reader),
            client.get(RESOURCES, query_string={"warehouse_id": 1}, headers=reader),
            client.get(WORKERS, query_string={"warehouse_id": 1}, headers=reader),
        ):
            assert response.status_code == 200, response.get_json()

    for denied in (viewer, receiver):
        for response in (
            client.post(RESOURCES, json={"warehouse_id": 1, "name": "不应成功"}, headers=denied),
            client.post(WORKERS, json={"warehouse_id": 1, "name": "不应成功"}, headers=denied),
            client.patch(f"{RESOURCES}/{master['id']}", json={"name": "不应成功"}, headers=denied),
            client.post(NEEDS, json={"warehouse_id": 1, "ship_no": "H-X", "pallet_no": "P-X"}, headers=denied),
            client.patch(f"{NEEDS}/{draft['id']}", json={"section_no": "不应成功"}, headers=denied),
            client.patch(f"{NEEDS}/{draft['id']}/site-status", json={"arrival_status": "不应成功"}, headers=denied),
            _put_assignments(client, denied, draft["id"], [pair]),
            _submit(client, denied, draft["id"]),
            _approve(client, denied, pending["id"]),
            _reject(client, denied, pending["id"], "不应成功"),
        ):
            body = _expect(response, 403)
            assert body.get("error") in ("role_forbidden", "Permission denied"), body

    changed = client.patch(
        f"{RESOURCES}/{master['id']}", json={"name": "OUTBOUND 可写"}, headers=outbound
    )
    assert changed.status_code == 200
    created_worker = _master_create(client, outbound, "delivery-workers", "OUTBOUND 可建")
    assert created_worker.status_code == 201
    created_need = client.post(
        NEEDS,
        json={"warehouse_id": 1, "ship_no": "H-OUTBOUND-WRITE", "pallet_no": "P-OUTBOUND-WRITE"},
        headers=outbound,
    )
    assert created_need.status_code == 201
    created_id = created_need.get_json()["id"]
    assert created_need.get_json()["created_by"] == outbound_name
    assert client.patch(
        f"{NEEDS}/{created_id}", json={"section_no": "OUTBOUND 改"}, headers=outbound
    ).status_code == 200
    assert client.patch(
        f"{NEEDS}/{created_id}/site-status", json={"arrival_status": "OUTBOUND 手改"}, headers=outbound
    ).status_code == 200
    _assign_ok(client, outbound, created_id, [pair])
    assert _submit(client, outbound, created_id).status_code == 200

    for blocked in (auth_headers, viewer, receiver, outbound):
        for response in (
            _approve(client, blocked, pending["id"]),
            _reject(client, blocked, pending["id"], "不应成功"),
        ):
            body = _expect(response, 403)
            assert body["error"] == "role_forbidden"
            assert body["required_roles"] == ["SHIPYARD_MANAGER"]
    admin_write = client.patch(
        f"{RESOURCES}/{master['id']}", json={"name": "ADMIN 管理写"}, headers=auth_headers
    )
    assert admin_write.status_code == 200, admin_write.get_json()

    for blocked in (no_page, wrong_page, manager_no_page):
        for response in (
            client.get(NEEDS, query_string={"warehouse_id": 1}, headers=blocked),
            client.get(need_url, headers=blocked),
            client.get(history_url, headers=blocked),
            client.get(RESOURCES, query_string={"warehouse_id": 1}, headers=blocked),
            client.post(RESOURCES, json={"warehouse_id": 1, "name": "无页不应成功"}, headers=blocked),
            client.patch(f"{NEEDS}/{draft['id']}", json={"section_no": "无页不应成功"}, headers=blocked),
        ):
            body = _expect(response, 403)
            assert body["error"] == "Permission denied"
            assert body["page_key"] == "shipyard-outbound"
    body = _expect(_approve(client, manager_no_page, pending["id"]), 403)
    assert body["error"] == "Permission denied"
    assert body["page_key"] == "shipyard-outbound"
    _expect(_approve(client, no_page, pending["id"]), 403, "role_forbidden")
    _expect(_approve(client, wrong_page, pending["id"]), 403, "role_forbidden")

    for response in (
        client.get(NEEDS, query_string={"warehouse_id": 1}, headers=wrong_warehouse),
        client.get(need_url, headers=wrong_warehouse),
        client.get(history_url, headers=wrong_warehouse),
        client.patch(f"{NEEDS}/{draft['id']}", json={"section_no": "越权"}, headers=wrong_warehouse),
        client.patch(f"{RESOURCES}/{master['id']}", json={"name": "越权"}, headers=wrong_warehouse),
        client.get(RESOURCES, query_string={"warehouse_id": 1}, headers=wrong_warehouse),
    ):
        _expect(response, 403)
    assert client.get(
        NEEDS, query_string={"warehouse_id": 2}, headers=wrong_warehouse
    ).status_code == 200

    approved = _approve(client, manager, pending["id"])
    assert approved.status_code == 200 and approved.get_json()["decided_by"] == manager_name
    missing_id = uuid.uuid4()
    for response in (
        client.get(f"{NEEDS}/{missing_id}", headers=auth_headers),
        client.get(f"{NEEDS}/{missing_id}/history", headers=auth_headers),
        client.patch(f"{NEEDS}/{missing_id}", json={"section_no": "X"}, headers=auth_headers),
        client.patch(f"{NEEDS}/{missing_id}/site-status", json={"arrival_status": "X"}, headers=auth_headers),
        _put_assignments(client, auth_headers, missing_id, [pair]),
        _submit(client, auth_headers, missing_id),
        _approve(client, manager, missing_id),
        _reject(client, manager, missing_id, "不存在"),
    ):
        _expect(response, 404, "prewarehouse_daily_need_not_found")
    client._cookies.clear()
    for method, url, body in (
        ("get", NEEDS, None),
        ("get", need_url, None),
        ("get", history_url, None),
        ("get", RESOURCES, None),
        ("get", WORKERS, None),
        ("post", RESOURCES, {"warehouse_id": 1, "name": "匿名"}),
        ("post", WORKERS, {"warehouse_id": 1, "name": "匿名"}),
        ("post", NEEDS, {"warehouse_id": 1, "ship_no": "H", "pallet_no": "P"}),
        ("patch", f"{NEEDS}/{draft['id']}", {"section_no": "匿名"}),
        ("patch", f"{NEEDS}/{draft['id']}/site-status", {"arrival_status": "匿名"}),
        ("put", f"{NEEDS}/{draft['id']}/assignments", _assign_body([pair])),
        ("post", f"{NEEDS}/{draft['id']}/application/submit", {}),
        ("post", f"{NEEDS}/{pending['id']}/application/approve", {}),
        ("post", f"{NEEDS}/{pending['id']}/application/reject", {"reason": "匿名"}),
    ):
        kwargs = {"query_string": {"warehouse_id": 1}} if method == "get" and url in (NEEDS, RESOURCES, WORKERS) else {}
        if body is not None:
            kwargs["json"] = body
        response = getattr(client, method)(url, **kwargs)
        assert response.status_code == 401, (method, url)


def test_validation_audit_failure_rolls_back_all_business_writes(
    client, auth_headers, monkeypatch
):
    manager_headers, _manager_name, _manager_id = _create_user(
        client, auth_headers, role="SHIPYARD_MANAGER", page_keys=["shipyard-outbound"]
    )
    need = _new_need(client, auth_headers, ship_no="H-ROLLBACK")
    need_id = need["id"]
    pair = _pair(client, auth_headers, "回滚")
    _assign_ok(client, auth_headers, need_id, [pair])
    pending = _new_need(client, auth_headers, ship_no="H-ROLLBACK-PENDING")
    _assign_ok(client, auth_headers, pending["id"], [pair])
    assert _submit(client, auth_headers, pending["id"]).status_code == 200
    master = _master_ok(client, auth_headers, "delivery-resources", "回滚前名称")
    for response in (
        _reject(client, manager_headers, pending["id"], "   "),
        _reject(client, manager_headers, pending["id"], "x" * 501),
        client.post(
            f"{NEEDS}/{pending['id']}/application/reject",
            json={"reason": "ok", "extra": 1},
            headers=manager_headers,
        ),
        _approve(client, manager_headers, pending["id"], {"note": "x" * 501}),
        _approve(client, manager_headers, pending["id"], {"note": "ok", "extra": 1}),
        _approve(client, manager_headers, pending["id"], []),
    ):
        assert response.status_code == 422, response.get_json()
    assert _detail(client, auth_headers, pending["id"]).get_json()["application_status"] == "PENDING"

    def fail_audit(*args, **kwargs):
        raise RuntimeError("B194 synthetic audit failure")

    counts_before = {
        table: _sql_one(f"SELECT count(*) FROM {table}")[0]
        for table in NEW_TABLES
    }
    audit_before = _sql_one("SELECT count(*) FROM audit_log")[0]
    original = _detail(client, auth_headers, need_id).get_json()
    original_pending = _detail(client, auth_headers, pending["id"]).get_json()
    monkeypatch.setattr(service, "write_audit_log", fail_audit)
    with pytest.raises(RuntimeError, match="B194 synthetic audit failure"):
        client.patch(f"{NEEDS}/{need_id}", json={"ship_no": "H-SHOULD-ROLLBACK"}, headers=auth_headers)
    with pytest.raises(RuntimeError, match="B194 synthetic audit failure"):
        client.post(NEEDS, json={"warehouse_id": 1, "ship_no": "H-NEW-ROLLBACK", "pallet_no": "P"}, headers=auth_headers)
    with pytest.raises(RuntimeError, match="B194 synthetic audit failure"):
        client.patch(
            f"{RESOURCES}/{master['id']}", json={"name": "回滚后不应留"}, headers=auth_headers
        )
    with pytest.raises(RuntimeError, match="B194 synthetic audit failure"):
        _master_create(client, auth_headers, "delivery-resources", "回滚新建资料")
    with pytest.raises(RuntimeError, match="B194 synthetic audit failure"):
        client.patch(
            f"{NEEDS}/{need_id}/site-status",
            json={"arrival_status": "审计失败不应留"},
            headers=auth_headers,
        )
    with pytest.raises(RuntimeError, match="B194 synthetic audit failure"):
        client.put(
            f"{NEEDS}/{need_id}/assignments",
            json=_assign_body([pair]),
            headers=auth_headers,
        )
    with pytest.raises(RuntimeError, match="B194 synthetic audit failure"):
        _submit(client, auth_headers, need_id)
    with pytest.raises(RuntimeError, match="B194 synthetic audit failure"):
        _approve(client, manager_headers, pending["id"], {"note": "不应通过"})
    with pytest.raises(RuntimeError, match="B194 synthetic audit failure"):
        _reject(client, manager_headers, pending["id"], "不应驳回")

    def fail_history(*args, **kwargs):
        raise RuntimeError("B194 synthetic history failure")

    monkeypatch.setattr(service, "_append_history", fail_history)
    with pytest.raises(RuntimeError, match="B194 synthetic history failure"):
        client.patch(
            f"{NEEDS}/{need_id}/site-status",
            json={"arrival_status": "历史失败不应留"},
            headers=auth_headers,
        )
    with pytest.raises(RuntimeError, match="B194 synthetic history failure"):
        client.post(
            NEEDS,
            json={"warehouse_id": 1, "ship_no": "H-HISTORY-ROLLBACK", "pallet_no": "P"},
            headers=auth_headers,
        )

    assert _detail(client, auth_headers, need_id).get_json() == original
    assert _detail(client, auth_headers, pending["id"]).get_json() == original_pending
    master_after = client.get(
        RESOURCES, query_string={"warehouse_id": 1, "include_inactive": 1}, headers=auth_headers
    ).get_json()["items"]
    assert next(item for item in master_after if item["id"] == master["id"])["name"] == "回滚前名称"
    counts_after = {
        table: _sql_one(f"SELECT count(*) FROM {table}")[0]
        for table in NEW_TABLES
    }
    assert counts_after == counts_before
    assert _sql_one("SELECT count(*) FROM audit_log")[0] == audit_before


def test_daily_need_workflow_does_not_change_outbound_legacy_or_inventory_tables(
    client, auth_headers
):
    outbound._create_ok(
        client,
        auth_headers,
        lines=[outbound._line(ship_no="H-EXISTING", pallet_no="P-EXISTING")],
        source_document_no="EXISTING-BEFORE-B194",
    )
    manager, _manager_name, _ = _create_user(
        client, auth_headers, role="SHIPYARD_MANAGER", page_keys=["shipyard-outbound"]
    )
    before = _non_daily_table_digests()
    assert "shipyard_prewarehouse_outbound_orders" in before
    assert "shipyard_outbound_orders" in before
    assert "inventory" in before
    assert any(table.startswith("shipyard_receipt") for table in before)
    audit_before = _sql_one("SELECT count(*) FROM audit_log")[0]

    pair = _pair(client, auth_headers, "无副作用")
    need = _new_need(client, auth_headers, ship_no="H-NO-SIDE-EFFECT")
    need_id = need["id"]
    client.patch(f"{NEEDS}/{need_id}", json={"section_no": "S-NO-SIDE"}, headers=auth_headers)
    client.patch(
        f"{NEEDS}/{need_id}/site-status", json={"arrival_status": "手改"}, headers=auth_headers
    )
    _assign_ok(client, auth_headers, need_id, [pair])
    assert _submit(client, auth_headers, need_id).status_code == 200
    assert _approve(client, manager, need_id, {"note": "ok"}).status_code == 200
    after = _non_daily_table_digests()
    assert after == before
    audit_after = _sql_one("SELECT count(*) FROM audit_log")[0]
    assert audit_after > audit_before
    actions = {
        row[0]
        for row in drawing._sql_all(
            "SELECT DISTINCT action_type FROM audit_log WHERE details->>'id' = %s",
            (need_id,),
        )
    }
    assert {
        "SHIPYARD_PREWAREHOUSE_DAILY_NEED_CREATED",
        "SHIPYARD_PREWAREHOUSE_DAILY_NEED_UPDATED",
        "SHIPYARD_PREWAREHOUSE_DAILY_NEED_SITE_UPDATED",
        "SHIPYARD_PREWAREHOUSE_DAILY_NEED_ASSIGNED",
        "SHIPYARD_PREWAREHOUSE_DAILY_NEED_SUBMITTED",
        "SHIPYARD_PREWAREHOUSE_DAILY_NEED_APPROVED",
    } <= actions


def test_concurrent_approve_and_reject_only_one_succeeds():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    resource_id = worker_id = need_id = application_id = None
    try:
        with connection.cursor() as cursor:
            cursor.execute(
                """
                INSERT INTO shipyard_prewarehouse_delivery_resources
                    (warehouse_id, name, is_active)
                VALUES (1, 'B194并发资源', TRUE) RETURNING resource_id
                """
            )
            resource_id = cursor.fetchone()[0]
            cursor.execute(
                """
                INSERT INTO shipyard_prewarehouse_delivery_workers
                    (warehouse_id, name, is_active)
                VALUES (1, 'B194并发配送员', TRUE) RETURNING worker_id
                """
            )
            worker_id = cursor.fetchone()[0]
            cursor.execute(
                """
                INSERT INTO shipyard_prewarehouse_daily_needs
                    (warehouse_id, ship_no, pallet_no, application_status,
                     attempt_no, submitted_by, submitted_at, created_by, updated_by)
                VALUES (1, 'H-B194-CONCURRENT', 'P-B194-CONCURRENT', 'PENDING',
                        1, 'admin', clock_timestamp(), 'admin', 'admin')
                RETURNING need_id
                """
            )
            need_id = cursor.fetchone()[0]
            cursor.execute(
                """
                INSERT INTO shipyard_prewarehouse_daily_need_assignments
                    (need_id, line_no, resource_id, worker_id)
                VALUES (%s, 1, %s, %s)
                """,
                (need_id, resource_id, worker_id),
            )
            cursor.execute(
                """
                INSERT INTO shipyard_prewarehouse_daily_need_applications
                    (need_id, attempt_no, status, submitted_by)
                VALUES (%s, 1, 'PENDING', 'admin') RETURNING application_id
                """,
                (need_id,),
            )
            application_id = cursor.fetchone()[0]
            cursor.execute(
                """
                INSERT INTO shipyard_prewarehouse_daily_need_application_assignments
                    (application_id, line_no, resource_id, worker_id,
                     resource_name, worker_name)
                VALUES (%s, 1, %s, %s, 'B194并发资源', 'B194并发配送员')
                """,
                (application_id, resource_id, worker_id),
            )
    finally:
        connection.close()
    assert resource_id and worker_id and need_id and application_id

    barrier = threading.Barrier(4)
    successes = []
    conflicts = []
    unexpected = []
    lock = threading.Lock()

    def worker(index, action):
        session = sessionmaker(bind=database.engine, expire_on_commit=False)()
        try:
            barrier.wait(timeout=10)
            try:
                if action == "approve":
                    detail = service.approve_daily_need_application(
                        session, need_id=str(need_id), payload={"note": f"并发同意-{index}"},
                        actor_id=1, actor_name="B194并发经理",
                    )
                else:
                    detail = service.reject_daily_need_application(
                        session, need_id=str(need_id), payload={"reason": f"并发驳回-{index}"},
                        actor_id=1, actor_name="B194并发经理",
                    )
                with lock:
                    successes.append(detail)
            except PreWarehouseDailyNeedConflictError as exc:
                with lock:
                    conflicts.append(exc)
            except Exception as exc:  # pragma: no cover - assertion below reports it
                with lock:
                    unexpected.append(exc)
        finally:
            session.close()

    threads = [
        threading.Thread(target=worker, args=(index, action))
        for index, action in enumerate(("approve", "approve", "reject", "reject"))
    ]
    try:
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=25)
        assert all(not thread.is_alive() for thread in threads)
        assert unexpected == []
        assert len(successes) == 1 and len(conflicts) == 3
        assert all(exc.details.get("reason") == "NOT_PENDING" for exc in conflicts)
        assert successes[0]["application_status"] in ("APPROVED", "REJECTED")
        check = psycopg2.connect(os.environ["DATABASE_URL"])
        try:
            with check.cursor() as cursor:
                cursor.execute(
                    "SELECT application_status, decided_by FROM shipyard_prewarehouse_daily_needs WHERE need_id = %s",
                    (need_id,),
                )
                final_status, decided_by = cursor.fetchone()
                assert final_status == successes[0]["application_status"]
                assert decided_by == "B194并发经理"
                cursor.execute(
                    "SELECT status FROM shipyard_prewarehouse_daily_need_applications WHERE application_id = %s",
                    (application_id,),
                )
                assert cursor.fetchone()[0] == final_status
                cursor.execute(
                    "SELECT count(*) FROM shipyard_prewarehouse_daily_need_history WHERE need_id = %s AND type IN ('APPROVED','REJECTED')",
                    (need_id,),
                )
                assert cursor.fetchone()[0] == 1
                cursor.execute(
                    "SELECT count(*) FROM audit_log WHERE details->>'id' = %s AND action_type IN ('SHIPYARD_PREWAREHOUSE_DAILY_NEED_APPROVED','SHIPYARD_PREWAREHOUSE_DAILY_NEED_REJECTED')",
                    (str(need_id),),
                )
                assert cursor.fetchone()[0] == 1
        finally:
            check.close()
    finally:
        cleanup = psycopg2.connect(os.environ["DATABASE_URL"])
        cleanup.autocommit = True
        try:
            with cleanup.cursor() as cursor:
                if need_id:
                    cursor.execute(
                        "DELETE FROM shipyard_prewarehouse_daily_need_application_assignments "
                        "WHERE application_id = %s",
                        (application_id,),
                    )
                    for table in (
                        "shipyard_prewarehouse_daily_need_history",
                        "shipyard_prewarehouse_daily_need_applications",
                        "shipyard_prewarehouse_daily_need_assignments",
                    ):
                        cursor.execute(f"DELETE FROM {table} WHERE need_id = %s", (need_id,))
                    cursor.execute(
                        "DELETE FROM shipyard_prewarehouse_daily_needs WHERE need_id = %s",
                        (need_id,),
                    )
                if resource_id:
                    cursor.execute("DELETE FROM shipyard_prewarehouse_delivery_resources WHERE resource_id = %s", (resource_id,))
                if worker_id:
                    cursor.execute("DELETE FROM shipyard_prewarehouse_delivery_workers WHERE worker_id = %s", (worker_id,))
        finally:
            cleanup.close()

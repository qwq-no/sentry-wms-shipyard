"""B221: company-wide prewarehouse manufacturer master data."""

from __future__ import annotations

import os
import threading
import uuid
from pathlib import Path

import psycopg2
import pytest
from sqlalchemy.orm import sessionmaker

import models.database as database
from constants import (
    ACTION_SHIPYARD_PREWAREHOUSE_MANUFACTURER_CREATED,
    ACTION_SHIPYARD_PREWAREHOUSE_MANUFACTURER_UPDATED,
)
from services.shipyard import prewarehouse_manufacturer_service as service
from services.shipyard.errors import PreWarehouseManufacturerConflictError
from tests.shipyard import test_prewarehouse_drawing_counting as drawing


ROOT = Path(__file__).resolve().parents[3]
MIGRATION_134 = (
    ROOT / "db" / "migrations" / "134_shipyard_manufacturers.sql"
)
TABLE = "shipyard_manufacturers"
URL = "/api/shipyard/prewarehouse/manufacturers"

INVALID = "prewarehouse_manufacturer_invalid"
CONFLICT = "prewarehouse_manufacturer_conflict"
NOT_FOUND = "prewarehouse_manufacturer_not_found"
CREATED_ACTION = ACTION_SHIPYARD_PREWAREHOUSE_MANUFACTURER_CREATED
UPDATED_ACTION = ACTION_SHIPYARD_PREWAREHOUSE_MANUFACTURER_UPDATED
PAYLOAD_FIELDS = {
    "manufacturer_id",
    "name",
    "contact_name",
    "phone",
    "address",
    "is_active",
    "created_at",
    "updated_at",
}
AUDIT_DETAIL_FIELDS = {"manufacturer_id", "id", "name", "is_active"}


def _apply_migration():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    try:
        with connection.cursor() as cursor:
            cursor.execute(MIGRATION_134.read_text(encoding="utf-8"))
    finally:
        connection.close()


if MIGRATION_134.is_file():
    _apply_migration()


@pytest.fixture(scope="module", autouse=True)
def _manufacturer_schema():
    if MIGRATION_134.is_file():
        _apply_migration()
    yield


def _sql_all(sql, params=None):
    return drawing._sql_all(sql, params)


def _sql_one(sql, params=None):
    return drawing._sql_one(sql, params)


def _sql_exec(sql, params=None):
    return drawing._sql_exec(sql, params)


def _create_user(client, admin_headers, *, role, page_keys):
    token = uuid.uuid4().hex[:8]
    username = f"b221-{role.lower()}-{token}"
    password = f"B221-{token}-Zz1!"
    created = client.post(
        "/api/admin/users",
        json={
            "username": username,
            "password": password,
            "full_name": f"B221 {role}",
            "role": role,
            "warehouse_ids": [1],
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
    login = client.post(
        "/api/auth/login", json={"username": username, "password": password}
    )
    assert login.status_code == 200, login.get_json()
    return {"Authorization": f"Bearer {login.get_json()['token']}"}


def _post(client, headers, body):
    return client.post(URL, json=body, headers=headers)


def _create_ok(client, headers, body):
    response = _post(client, headers, body)
    assert response.status_code == 201, response.get_json()
    return response.get_json()


def _list(client, headers, **query):
    return client.get(URL, query_string=query, headers=headers)


def _list_ok(client, headers, **query):
    response = _list(client, headers, **query)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _find(client, headers, manufacturer_id, **query):
    items = _list_ok(
        client, headers, include_inactive=1, **query
    )["items"]
    return next(item for item in items if item["manufacturer_id"] == manufacturer_id)


def _expect_error(response, status, code, *, field=None, reason=None):
    assert response.status_code == status, response.get_json()
    body = response.get_json()
    assert isinstance(body, dict), body
    assert body.get("error") == code, body
    if field is not None:
        assert body.get("field") == field, body
    if reason is not None:
        assert body.get("reason") == reason, body
    if status == 422:
        assert isinstance(body.get("message"), str) and body["message"], body
    return body


def _audits(action, manufacturer_id):
    return _sql_all(
        "SELECT action_type, entity_type, user_id, warehouse_id, details "
        "FROM audit_log WHERE action_type = %s "
        "AND details->>'manufacturer_id' = %s ORDER BY log_id",
        (action, manufacturer_id),
    )


def _manufacturer_audit_count():
    return _sql_one(
        "SELECT count(*) FROM audit_log WHERE entity_type = %s",
        ("shipyard_prewarehouse_manufacturer",),
    )[0]


def _audit_count():
    return _sql_one("SELECT count(*) FROM audit_log")[0]


def _table_snapshot(table):
    return [
        row[0]
        for row in _sql_all(
            f"SELECT row_to_json(t)::text FROM {table} AS t "  # noqa: S608
            "ORDER BY row_to_json(t)::text"
        )
    ]


def test_migration_134_is_repeatable_and_enforces_constraints():
    _apply_migration()
    _apply_migration()

    columns = {
        row[0]: (row[1], row[2], row[3])
        for row in _sql_all(
            "SELECT column_name, data_type, is_nullable, column_default "
            "FROM information_schema.columns WHERE table_name = %s",
            (TABLE,),
        )
    }
    assert set(columns) == {
        "manufacturer_id",
        "name",
        "contact_name",
        "phone",
        "address",
        "is_active",
        "created_at",
        "updated_at",
    }
    assert columns["manufacturer_id"][0] == "uuid"
    assert columns["name"][0] == "character varying"
    assert columns["contact_name"][0] == "character varying"
    assert columns["phone"][0] == "character varying"
    assert columns["address"][0] == "character varying"
    assert columns["is_active"][0] == "boolean"
    assert columns["created_at"][0] == "timestamp with time zone"
    assert columns["updated_at"][0] == "timestamp with time zone"
    for required in ("manufacturer_id", "name", "is_active", "created_at", "updated_at"):
        assert columns[required][1] == "NO", required
    for optional in ("contact_name", "phone", "address"):
        assert columns[optional][1] == "YES", optional
    assert "gen_random_uuid()" in (columns["manufacturer_id"][2] or "")
    assert columns["is_active"][2] == "true"
    for stamp in ("created_at", "updated_at"):
        assert "clock_timestamp()" in (columns[stamp][2] or "")

    indexes = {
        row[0]: row[1]
        for row in _sql_all(
            "SELECT indexname, indexdef FROM pg_indexes WHERE tablename = %s",
            (TABLE,),
        )
    }
    assert "uq_shipyard_manufacturers_name_lower" in indexes
    unique_def = indexes["uq_shipyard_manufacturers_name_lower"]
    assert "UNIQUE INDEX" in unique_def
    assert "lower(" in unique_def and "name" in unique_def
    assert "ix_shipyard_manufacturers_active_name" in indexes
    ordered_def = indexes["ix_shipyard_manufacturers_active_name"]
    assert "is_active DESC" in ordered_def
    assert "manufacturer_id" in ordered_def

    constraints = {
        row[0]
        for row in _sql_all(
            "SELECT conname FROM pg_constraint "
            "WHERE conrelid = 'shipyard_manufacturers'::regclass"
        )
    }
    assert {
        "ck_shipyard_manufacturers_name",
        "ck_shipyard_manufacturers_contact_name",
        "ck_shipyard_manufacturers_phone",
        "ck_shipyard_manufacturers_address",
    } <= constraints

    # Stay inside the per-test transaction; recover from intentional SQL
    # errors with savepoints.
    connection = drawing.get_raw_connection()
    cursor = connection.cursor()
    try:
        bad_rows = [
            ("blank_name", "INSERT INTO shipyard_manufacturers (name) VALUES ('   ')"),
            ("empty_name", "INSERT INTO shipyard_manufacturers (name) VALUES ('')"),
            (
                "leading_name_space",
                "INSERT INTO shipyard_manufacturers (name) VALUES (' B221')",
            ),
            (
                "trailing_name_space",
                "INSERT INTO shipyard_manufacturers (name) VALUES ('B221 ')",
            ),
            (
                "long_name",
                "INSERT INTO shipyard_manufacturers (name) VALUES (%s)",
                ("x" * 256,),
            ),
            (
                "empty_contact",
                "INSERT INTO shipyard_manufacturers (name, contact_name) "
                "VALUES ('B221-C', '')",
            ),
            (
                "long_contact",
                "INSERT INTO shipyard_manufacturers (name, contact_name) "
                "VALUES ('B221-C2', %s)",
                ("x" * 101,),
            ),
            (
                "empty_phone",
                "INSERT INTO shipyard_manufacturers (name, phone) "
                "VALUES ('B221-P', '')",
            ),
            (
                "long_phone",
                "INSERT INTO shipyard_manufacturers (name, phone) "
                "VALUES ('B221-P2', %s)",
                ("x" * 51,),
            ),
            (
                "empty_address",
                "INSERT INTO shipyard_manufacturers (name, address) "
                "VALUES ('B221-A', '')",
            ),
            (
                "long_address",
                "INSERT INTO shipyard_manufacturers (name, address) "
                "VALUES ('B221-A2', %s)",
                ("x" * 501,),
            ),
            (
                "null_active",
                "INSERT INTO shipyard_manufacturers (name, is_active) "
                "VALUES ('B221-N', NULL)",
            ),
        ]
        for index, item in enumerate(bad_rows):
            name, sql = item[0], item[1]
            params = item[2] if len(item) > 2 else None
            cursor.execute(f"SAVEPOINT sp134_bad_{index}")
            with pytest.raises(psycopg2.Error):
                cursor.execute(sql, params)
            cursor.execute(f"ROLLBACK TO SAVEPOINT sp134_bad_{index}")
            cursor.execute(f"RELEASE SAVEPOINT sp134_bad_{index}")

        cursor.execute("SAVEPOINT sp134_ok")
        cursor.execute(
            "INSERT INTO shipyard_manufacturers "
            "(name, contact_name, phone, address) "
            "VALUES ('B221迁移厂家', '联系人', '13800000000', '地址甲') "
            "RETURNING is_active, created_at, updated_at"
        )
        is_active, created_at, updated_at = cursor.fetchone()
        assert is_active is True
        assert created_at is not None and updated_at is not None
        cursor.execute("SAVEPOINT sp134_dup_name")
        with pytest.raises(psycopg2.errors.UniqueViolation):
            cursor.execute(
                "INSERT INTO shipyard_manufacturers (name) "
                "VALUES ('b221迁移厂家')"
            )
        cursor.execute("ROLLBACK TO SAVEPOINT sp134_dup_name")
        cursor.execute("RELEASE SAVEPOINT sp134_dup_name")
        cursor.execute("ROLLBACK TO SAVEPOINT sp134_ok")
        cursor.execute("RELEASE SAVEPOINT sp134_ok")
    finally:
        cursor.close()


def test_permissions_anonymous_readers_and_writers(client, auth_headers):
    assert client.get(URL).status_code == 401
    assert client.post(URL, json={"name": "匿名厂家"}).status_code == 401
    assert (
        client.patch(
            f"{URL}/{uuid.uuid4()}", json={"name": "匿名厂家"}
        ).status_code
        == 401
    )

    created = _create_ok(client, auth_headers, {"name": "B221权限厂家"})
    manufacturer_id = created["manufacturer_id"]

    for role in ("VIEWER", "RECEIVER", "OUTBOUND", "USER"):
        reader = _create_user(client, auth_headers, role=role, page_keys=[])
        listed = client.get(URL, headers=reader)
        assert listed.status_code == 200, listed.get_json()
        assert any(
            item["manufacturer_id"] == manufacturer_id
            for item in listed.get_json()["items"]
        )
        assert (
            client.get(URL, query_string={"include_inactive": 1}, headers=reader).status_code
            == 200
        )
        denied_create = client.post(
            URL, json={"name": f"B221-{role}-禁止创建"}, headers=reader
        )
        _expect_error(denied_create, 403, "role_forbidden")
        assert denied_create.get_json()["required_roles"] == ["SHIPYARD_MANAGER"]
        denied_patch = client.patch(
            f"{URL}/{manufacturer_id}",
            json={"name": f"B221-{role}-禁止修改"},
            headers=reader,
        )
        _expect_error(denied_patch, 403, "role_forbidden")

    manager = _create_user(
        client, auth_headers, role="SHIPYARD_MANAGER", page_keys=[]
    )
    manager_created = client.post(
        URL, json={"name": "B221经理创建"}, headers=manager
    )
    assert manager_created.status_code == 201, manager_created.get_json()
    manager_id = manager_created.get_json()["manufacturer_id"]
    manager_patched = client.patch(
        f"{URL}/{manager_id}",
        json={"name": "B221经理修改", "is_active": False},
        headers=manager,
    )
    assert manager_patched.status_code == 200, manager_patched.get_json()
    assert manager_patched.get_json()["name"] == "B221经理修改"
    assert manager_patched.get_json()["is_active"] is False

    assert client.delete(f"{URL}/{manufacturer_id}", headers=auth_headers).status_code == 405
    assert _find(client, auth_headers, manufacturer_id)["name"] == "B221权限厂家"


def test_create_defaults_trim_validation_and_audit(client, auth_headers):
    minimal = _create_ok(client, auth_headers, {"name": "  B221厂家甲  "})
    assert set(minimal) == PAYLOAD_FIELDS
    assert minimal["name"] == "B221厂家甲"
    assert minimal["contact_name"] is None
    assert minimal["phone"] is None
    assert minimal["address"] is None
    assert minimal["is_active"] is True
    uuid.UUID(minimal["manufacturer_id"])
    assert minimal["created_at"] == minimal["updated_at"]
    assert minimal["created_at"]

    audit_rows = _audits(CREATED_ACTION, minimal["manufacturer_id"])
    assert len(audit_rows) == 1
    action, entity_type, user_id, warehouse_id, details = audit_rows[0]
    assert action == CREATED_ACTION
    assert entity_type == "shipyard_prewarehouse_manufacturer"
    assert user_id == "admin"
    assert warehouse_id is None
    assert set(details) == AUDIT_DETAIL_FIELDS
    assert details["manufacturer_id"] == minimal["manufacturer_id"]
    assert details["id"] == minimal["manufacturer_id"]
    assert details["name"] == "B221厂家甲"
    assert details["is_active"] is True
    for forbidden in ("contact_name", "phone", "address"):
        assert forbidden not in details

    full = _create_ok(
        client,
        auth_headers,
        {
            "name": "  B221厂家乙  ",
            "contact_name": "  联系人乙  ",
            "phone": "  13800000001  ",
            "address": "  地址乙  ",
            "is_active": False,
        },
    )
    assert full["name"] == "B221厂家乙"
    assert full["contact_name"] == "联系人乙"
    assert full["phone"] == "13800000001"
    assert full["address"] == "地址乙"
    assert full["is_active"] is False
    audit_full = _audits(CREATED_ACTION, full["manufacturer_id"])
    assert len(audit_full) == 1
    assert set(audit_full[0][4]) == AUDIT_DETAIL_FIELDS
    assert audit_full[0][4]["is_active"] is False

    cleared = _create_ok(
        client,
        auth_headers,
        {
            "name": "B221厂家丙",
            "contact_name": None,
            "phone": "   ",
            "address": "",
        },
    )
    assert cleared["contact_name"] is None
    assert cleared["phone"] is None
    assert cleared["address"] is None

    audit_before = _audit_count()
    row_count_before = _sql_one(f"SELECT count(*) FROM {TABLE}")[0]
    invalid_cases = [
        ([], "body"),
        ("text", "body"),
        (123, "body"),
        (True, "body"),
        ({}, "name"),
        ({"name": 123}, "name"),
        ({"name": True}, "name"),
        ({"name": ["a"]}, "name"),
        ({"name": "   "}, "name"),
        ({"name": "\t\n"}, "name"),
        ({"name": "x" * 256}, "name"),
        ({"name": "a\x00b"}, "name"),
        ({"name": "B221-未知字段", "created_by": "x"}, "created_by"),
        ({"name": "B221-类型", "contact_name": 123}, "contact_name"),
        ({"name": "B221-类型2", "contact_name": []}, "contact_name"),
        ({"name": "B221-长联系人", "contact_name": "x" * 101}, "contact_name"),
        ({"name": "B221-空联系人", "contact_name": "a\x00b"}, "contact_name"),
        ({"name": "B221-电话类型", "phone": 123}, "phone"),
        ({"name": "B221-电话长", "phone": "x" * 51}, "phone"),
        ({"name": "B221-电话NUL", "phone": "1\x002"}, "phone"),
        ({"name": "B221-地址类型", "address": 123}, "address"),
        ({"name": "B221-地址长", "address": "x" * 501}, "address"),
        ({"name": "B221-地址NUL", "address": "a\x00b"}, "address"),
        ({"name": "B221-启停字符串", "is_active": "true"}, "is_active"),
        ({"name": "B221-启停数字", "is_active": 1}, "is_active"),
        ({"name": "B221-启停空", "is_active": None}, "is_active"),
    ]
    for index, (body, field) in enumerate(invalid_cases):
        response = _post(client, auth_headers, body)
        body_json = _expect_error(response, 422, INVALID, field=field)
        if isinstance(body, dict):
            for value in body.values():
                if isinstance(value, str) and len(value) > 30:
                    assert value not in body_json["message"], index

    # Invalid raw JSON and a missing body take the same JSON error shell.
    raw_response = client.post(
        URL,
        data="{not-json",
        content_type="application/json",
        headers=auth_headers,
    )
    _expect_error(raw_response, 422, INVALID, field="body")
    empty_response = client.post(URL, headers=auth_headers)
    _expect_error(empty_response, 422, INVALID, field="body")

    assert _audit_count() == audit_before
    assert _sql_one(f"SELECT count(*) FROM {TABLE}")[0] == row_count_before


def test_duplicate_name_is_case_insensitive_including_inactive(
    client, auth_headers
):
    original = _create_ok(
        client,
        auth_headers,
        {"name": "B221-Duplicate-厂家", "contact_name": "联系人"},
    )
    manufacturer_id = original["manufacturer_id"]
    audit_count = _manufacturer_audit_count()
    total_rows = _sql_one(f"SELECT count(*) FROM {TABLE}")[0]

    for duplicate_name in (
        "B221-Duplicate-厂家",
        "b221-duplicate-厂家",
        "B221-DUPLICATE-厂家",
        "  b221-duplicate-厂家  ",
    ):
        response = _post(
            client, auth_headers, {"name": duplicate_name}
        )
        _expect_error(response, 409, CONFLICT, reason="NAME_EXISTS")

    # Deactivating the original does not free the name.
    disabled = client.patch(
        f"{URL}/{manufacturer_id}",
        json={"is_active": False},
        headers=auth_headers,
    )
    assert disabled.status_code == 200, disabled.get_json()
    _expect_error(
        _post(client, auth_headers, {"name": "B221-DUPLICATE-厂家"}),
        409,
        CONFLICT,
        reason="NAME_EXISTS",
    )
    assert _manufacturer_audit_count() == audit_count + 1
    assert _sql_one(f"SELECT count(*) FROM {TABLE}")[0] == total_rows

    # Renaming an existing record onto another record's name (including an
    # inactive one) conflicts and leaves both records and audit untouched.
    other = _create_ok(client, auth_headers, {"name": "B221-Other-厂家"})
    inactive_target = _create_ok(
        client,
        auth_headers,
        {"name": "B221-Inactive-Target", "is_active": False},
    )
    for target_name in (
        "B221-DUPLICATE-厂家",
        "b221-duplicate-厂家",
        "B221-inactive-target",
    ):
        before = _find(client, auth_headers, other["manufacturer_id"])
        audit_before = _manufacturer_audit_count()
        response = client.patch(
            f"{URL}/{other['manufacturer_id']}",
            json={"name": target_name, "phone": "不应保存"},
            headers=auth_headers,
        )
        _expect_error(response, 409, CONFLICT, reason="NAME_EXISTS")
        assert _find(client, auth_headers, other["manufacturer_id"]) == before
        assert _manufacturer_audit_count() == audit_before
    assert inactive_target["is_active"] is False

    # A new distinct name still works after the conflicts.
    distinct = _create_ok(client, auth_headers, {"name": "B221-Distinct-厂家"})
    assert distinct["manufacturer_id"] not in (
        original["manufacturer_id"],
        other["manufacturer_id"],
        inactive_target["manufacturer_id"],
    )


def test_list_default_include_inactive_order_search_literal_and_read_only(
    client, auth_headers
):
    assert _list_ok(client, auth_headers) == {"items": [], "total": 0}
    audit_before = _manufacturer_audit_count()

    alpha = _create_ok(
        client,
        auth_headers,
        {
            "name": "alpha",
            "contact_name": "ContactX",
            "phone": "13800001234",
            "address": "AddrY",
        },
    )
    beta = _create_ok(client, auth_headers, {"name": "Beta"})
    gamma = _create_ok(client, auth_headers, {"name": "gamma"})
    pct = _create_ok(client, auth_headers, {"name": "Pct%Name"})
    pctx = _create_ok(client, auth_headers, {"name": "PctXName"})
    underscore = _create_ok(client, auth_headers, {"name": "Und_Score"})
    delta_inactive = _create_ok(
        client, auth_headers, {"name": "Delta", "is_active": False}
    )
    zeta_inactive = _create_ok(
        client, auth_headers, {"name": "Zeta", "is_active": False}
    )

    default = _list_ok(client, auth_headers)
    assert default["total"] == len(default["items"]) == 6
    assert [item["name"] for item in default["items"]] == [
        "alpha",
        "Beta",
        "gamma",
        "Pct%Name",
        "PctXName",
        "Und_Score",
    ]
    assert default["items"][0] == alpha
    assert set(default["items"][0]) == PAYLOAD_FIELDS
    assert all(item["is_active"] is True for item in default["items"])
    assert all(isinstance(item["manufacturer_id"], str) for item in default["items"])

    # Explicit false/empty values behave as the default; 1/true include inactive.
    for value in ("0", "false", "FALSE", "", "  "):
        body = _list_ok(client, auth_headers, include_inactive=value)
        assert [item["name"] for item in body["items"]] == [
            "alpha",
            "Beta",
            "gamma",
            "Pct%Name",
            "PctXName",
            "Und_Score",
        ], value
    for value in ("1", "true", "TRUE"):
        body = _list_ok(client, auth_headers, include_inactive=value)
        assert body["total"] == 8
        assert [item["name"] for item in body["items"]] == [
            "alpha",
            "Beta",
            "gamma",
            "Pct%Name",
            "PctXName",
            "Und_Score",
            "Delta",
            "Zeta",
        ], value
        assert body["items"][-2]["manufacturer_id"] == delta_inactive["manufacturer_id"]
        assert body["items"][-1]["manufacturer_id"] == zeta_inactive["manufacturer_id"]

    for value in ("2", "yes", "01", "on"):
        _expect_error(
            _list(client, auth_headers, include_inactive=value),
            422,
            INVALID,
            field="include_inactive",
        )

    # q matches all four text fields case-insensitively; results keep the
    # fixed active/name order and still default to active only.
    for term in ("ALPHA", "contactx", "00001234", "addry", "  AdDrY  "):
        body = _list_ok(client, auth_headers, q=term)
        assert [item["manufacturer_id"] for item in body["items"]] == [
            alpha["manufacturer_id"]
        ], term
        assert body["total"] == 1
    inactive_hit = _list_ok(
        client, auth_headers, q="zeta", include_inactive=1
    )
    assert [item["manufacturer_id"] for item in inactive_hit["items"]] == [
        zeta_inactive["manufacturer_id"]
    ]
    assert _list_ok(client, auth_headers, q="zeta")["items"] == []

    # % and _ are literal, not SQL wildcards.
    percent_hit = _list_ok(client, auth_headers, q="  %  ")
    assert [item["name"] for item in percent_hit["items"]] == ["Pct%Name"]
    underscore_hit = _list_ok(client, auth_headers, q="_")
    assert [item["name"] for item in underscore_hit["items"]] == ["Und_Score"]
    assert _list_ok(client, auth_headers, q="not-a-manufacturer") == {
        "items": [],
        "total": 0,
    }
    assert _list_ok(client, auth_headers, q="   ")["total"] == 6
    assert _list_ok(client, auth_headers, unknown="ignored")["total"] == 6

    _expect_error(
        _list(client, auth_headers, q="x" * 201), 422, INVALID, field="q"
    )
    _expect_error(
        _list(client, auth_headers, q="a\x00b"), 422, INVALID, field="q"
    )

    # All the reads above are read-only: no audit entries appear.
    assert _manufacturer_audit_count() == audit_before + 8


def test_patch_single_multi_clear_reenable_timestamp_validation_and_audit(
    client, auth_headers
):
    created = _create_ok(
        client,
        auth_headers,
        {
            "name": "B221-Patch",
            "contact_name": "联系人",
            "phone": "13800000002",
            "address": "原地址",
            "is_active": True,
        },
    )
    manufacturer_id = created["manufacturer_id"]

    # Backdate both timestamps so the refreshed updated_at is deterministic.
    _sql_exec(
        "UPDATE shipyard_manufacturers SET "
        "created_at = clock_timestamp() - interval '10 minutes', "
        "updated_at = clock_timestamp() - interval '10 minutes' "
        "WHERE manufacturer_id = %s",
        (manufacturer_id,),
    )
    before = _find(client, auth_headers, manufacturer_id)

    single = client.patch(
        f"{URL}/{manufacturer_id}",
        json={"phone": "  13800000003  "},
        headers=auth_headers,
    )
    assert single.status_code == 200, single.get_json()
    single_body = single.get_json()
    assert single_body["phone"] == "13800000003"
    assert single_body["name"] == before["name"]
    assert single_body["contact_name"] == before["contact_name"]
    assert single_body["address"] == before["address"]
    assert single_body["is_active"] is True
    assert single_body["created_at"] == before["created_at"]
    assert single_body["updated_at"] > before["updated_at"]
    assert len(_audits(UPDATED_ACTION, manufacturer_id)) == 1
    updated_audit = _audits(UPDATED_ACTION, manufacturer_id)[0]
    assert updated_audit[1] == "shipyard_prewarehouse_manufacturer"
    assert updated_audit[2] == "admin"
    assert updated_audit[3] is None
    assert set(updated_audit[4]) == AUDIT_DETAIL_FIELDS
    assert updated_audit[4]["manufacturer_id"] == manufacturer_id
    assert updated_audit[4]["id"] == manufacturer_id
    assert updated_audit[4]["name"] == "B221-Patch"
    assert updated_audit[4]["is_active"] is True

    # Multi-field update including disabling.
    multi = client.patch(
        f"{URL}/{manufacturer_id}",
        json={
            "name": " B221-Patch-Renamed ",
            "contact_name": " 新联系人 ",
            "phone": " 13800000004 ",
            "address": " 新地址 ",
            "is_active": False,
        },
        headers=auth_headers,
    )
    assert multi.status_code == 200, multi.get_json()
    multi_body = multi.get_json()
    assert multi_body["name"] == "B221-Patch-Renamed"
    assert multi_body["contact_name"] == "新联系人"
    assert multi_body["phone"] == "13800000004"
    assert multi_body["address"] == "新地址"
    assert multi_body["is_active"] is False
    assert multi_body["updated_at"] > single_body["updated_at"]
    assert len(_audits(UPDATED_ACTION, manufacturer_id)) == 2
    assert _audits(UPDATED_ACTION, manufacturer_id)[-1][4]["is_active"] is False

    # Omitted optional fields stay; explicit null/empty clears them.
    cleared = client.patch(
        f"{URL}/{manufacturer_id}",
        json={"contact_name": None, "phone": "", "address": "   "},
        headers=auth_headers,
    )
    assert cleared.status_code == 200, cleared.get_json()
    cleared_body = cleared.get_json()
    assert cleared_body["contact_name"] is None
    assert cleared_body["phone"] is None
    assert cleared_body["address"] is None
    assert cleared_body["name"] == "B221-Patch-Renamed"
    assert cleared_body["is_active"] is False

    # Re-enable and change only the case of its own name (self is not a conflict).
    reenabled = client.patch(
        f"{URL}/{manufacturer_id}",
        json={"is_active": True, "name": "  b221-patch-renamed  "},
        headers=auth_headers,
    )
    assert reenabled.status_code == 200, reenabled.get_json()
    reenabled_body = reenabled.get_json()
    assert reenabled_body["is_active"] is True
    assert reenabled_body["name"] == "b221-patch-renamed"
    same_name = client.patch(
        f"{URL}/{manufacturer_id}",
        json={"name": "b221-patch-renamed"},
        headers=auth_headers,
    )
    assert same_name.status_code == 200, same_name.get_json()

    snapshot = _find(client, auth_headers, manufacturer_id)
    audit_count = _manufacturer_audit_count()
    invalid_cases = [
        (None, "body"),
        ([], "body"),
        ("text", "body"),
        ({}, "body"),
        ({"name": "   "}, "name"),
        ({"name": "x" * 256}, "name"),
        ({"name": "a\x00b"}, "name"),
        ({"name": 123}, "name"),
        ({"name": "B221-未知", "unknown": 1}, "unknown"),
        ({"contact_name": 123}, "contact_name"),
        ({"contact_name": "x" * 101}, "contact_name"),
        ({"phone": 123}, "phone"),
        ({"phone": "x" * 51}, "phone"),
        ({"address": 123}, "address"),
        ({"address": "x" * 501}, "address"),
        ({"is_active": "true"}, "is_active"),
        ({"is_active": 1}, "is_active"),
        ({"is_active": None}, "is_active"),
    ]
    for body, field in invalid_cases:
        if body is None:
            response = client.patch(
                f"{URL}/{manufacturer_id}", headers=auth_headers
            )
        else:
            response = client.patch(
                f"{URL}/{manufacturer_id}", json=body, headers=auth_headers
            )
        _expect_error(response, 422, INVALID, field=field)
    raw_response = client.patch(
        f"{URL}/{manufacturer_id}",
        data="{bad",
        content_type="application/json",
        headers=auth_headers,
    )
    _expect_error(raw_response, 422, INVALID, field="body")
    assert _find(client, auth_headers, manufacturer_id) == snapshot
    assert _manufacturer_audit_count() == audit_count

    missing = client.patch(
        f"{URL}/{uuid.uuid4()}",
        json={"name": "B221-不存在"},
        headers=auth_headers,
    )
    _expect_error(missing, 404, NOT_FOUND)
    missing_empty = client.patch(
        f"{URL}/{uuid.uuid4()}", headers=auth_headers
    )
    _expect_error(missing_empty, 404, NOT_FOUND)
    assert _manufacturer_audit_count() == audit_count

    # No DELETE endpoint and no submission of DELETE to deactivate.
    deleted = client.delete(f"{URL}/{manufacturer_id}", headers=auth_headers)
    assert deleted.status_code == 405
    assert _find(client, auth_headers, manufacturer_id)["is_active"] is True


def test_audit_failure_rolls_back_create_and_update(
    client, auth_headers, monkeypatch
):
    baseline = _create_ok(
        client,
        auth_headers,
        {"name": "B221-审计回滚", "contact_name": "原联系人", "phone": "原电话"},
    )
    manufacturer_id = baseline["manufacturer_id"]
    audit_before = _audit_count()
    rows_before = _table_snapshot(TABLE)

    def fail_audit(*args, **kwargs):
        raise RuntimeError("B221 synthetic audit failure")

    monkeypatch.setattr(service, "write_audit_log", fail_audit)
    with pytest.raises(RuntimeError, match="B221 synthetic audit failure"):
        _post(client, auth_headers, {"name": "B221-审计失败不应留"})
    with pytest.raises(RuntimeError, match="B221 synthetic audit failure"):
        client.patch(
            f"{URL}/{manufacturer_id}",
            json={"name": "B221-审计失败不应改名", "phone": "不应保存"},
            headers=auth_headers,
        )

    assert _table_snapshot(TABLE) == rows_before
    assert _audit_count() == audit_before
    assert _find(client, auth_headers, manufacturer_id) == baseline


def test_manufacturer_writes_do_not_touch_vendors_import_supplier_or_bindings(
    client, auth_headers
):
    _sql_exec(
        "INSERT INTO vendors (vendor_name, contact_name, phone, is_active) "
        "VALUES ('B221-旧供应商', '旧联系人', '123', TRUE)"
    )
    _sql_exec(
        "INSERT INTO shipyard_project_bindings "
        "(ship_no, engineering_no, production_drawing_no, manufacturer_name) "
        "VALUES ('H-B221-OLD', 'E-B221-OLD', 'D-B221-OLD', 'B221-旧绑定厂家')"
    )
    drawing._import_rows(
        client,
        auth_headers,
        [
            drawing._row(
                送货单号="DN-B221-OLD",
                ship_no="H-B221-OLD",
                托盘号="P-B221-OLD",
                托盘描述="旧规格",
                图号="D-B221-OLD",
                物资名称="旧导入物资",
                供应商="B221-旧导入供应商文本",
                到货数量=5,
            )
        ],
        filename="B221-legacy.xlsx",
    )
    watched = (
        "vendors",
        "shipyard_prewarehouse_items",
        "shipyard_project_bindings",
    )
    before = {table: _table_snapshot(table) for table in watched}
    assert before["vendors"] and before["shipyard_prewarehouse_items"]
    assert before["shipyard_project_bindings"]
    assert any(
        "B221-旧导入供应商文本" in row
        for row in before["shipyard_prewarehouse_items"]
    )

    created = _create_ok(
        client, auth_headers, {"name": "B221-不联动厂家", "phone": "13800000005"}
    )
    patched = client.patch(
        f"{URL}/{created['manufacturer_id']}",
        json={"name": "B221-不联动厂家改", "is_active": False},
        headers=auth_headers,
    )
    assert patched.status_code == 200, patched.get_json()
    assert _list_ok(client, auth_headers, include_inactive=1)["total"] == 1
    assert _list_ok(client, auth_headers, q="旧供应商") == {"items": [], "total": 0}

    after = {table: _table_snapshot(table) for table in watched}
    assert after == before
    supplier_row = _sql_one(
        "SELECT supplier FROM shipyard_prewarehouse_items "
        "WHERE supplier = %s LIMIT 1",
        ("B221-旧导入供应商文本",),
    )
    assert supplier_row is not None
    binding_row = _sql_one(
        "SELECT manufacturer_name FROM shipyard_project_bindings "
        "WHERE ship_no = %s",
        ("H-B221-OLD",),
    )
    assert binding_row == ("B221-旧绑定厂家",)
    vendor_row = _sql_one(
        "SELECT vendor_name FROM vendors WHERE vendor_name = %s",
        ("B221-旧供应商",),
    )
    assert vendor_row == ("B221-旧供应商",)


def _run_concurrently(actions):
    barrier = threading.Barrier(len(actions))
    successes = []
    conflicts = []
    unexpected = []
    lock = threading.Lock()

    def worker(action):
        session = sessionmaker(bind=database.engine, expire_on_commit=False)()
        try:
            barrier.wait(timeout=10)
            try:
                result = action(session)
                with lock:
                    successes.append(result)
            except PreWarehouseManufacturerConflictError as exc:
                with lock:
                    conflicts.append(exc)
            except Exception as exc:  # pragma: no cover - assertion reports it
                with lock:
                    unexpected.append(exc)
        finally:
            session.close()

    threads = [threading.Thread(target=worker, args=(action,)) for action in actions]
    try:
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=30)
        assert all(not thread.is_alive() for thread in threads)
        return successes, conflicts, unexpected
    finally:
        for thread in threads:
            if thread.is_alive():
                thread.join(timeout=5)


def _committed_session():
    return sessionmaker(bind=database.engine, expire_on_commit=False)()


def test_concurrent_duplicate_create_and_update_only_one_succeeds():
    token = uuid.uuid4().hex[:8]
    create_name = f"B221-Concurrent-{token}"
    update_a_name = f"B221-Concurrent-A-{token}"
    update_b_name = f"B221-Concurrent-B-{token}"
    target_name = f"B221-Concurrent-Target-{token}"
    manufacturer_ids = set()
    cleanup = None
    try:
        successes, conflicts, unexpected = _run_concurrently(
            [
                lambda session: service.create_manufacturer(
                    session,
                    payload={"name": create_name},
                    actor="b221-thread",
                ),
                lambda session: service.create_manufacturer(
                    session,
                    payload={"name": create_name.upper()},
                    actor="b221-thread",
                ),
            ]
        )
        assert unexpected == []
        assert len(successes) == 1 and len(conflicts) == 1
        assert conflicts[0].details.get("reason") == "NAME_EXISTS"
        created = successes[0]
        manufacturer_ids.add(created["manufacturer_id"])
        assert _sql_one(
            "SELECT count(*) FROM shipyard_manufacturers "
            "WHERE lower(name) = lower(%s)",
            (create_name,),
        )[0] == 1
        assert len(_audits(CREATED_ACTION, created["manufacturer_id"])) == 1

        session = _committed_session()
        try:
            a = service.create_manufacturer(
                session, payload={"name": update_a_name}, actor="b221-thread"
            )
            b = service.create_manufacturer(
                session, payload={"name": update_b_name}, actor="b221-thread"
            )
        finally:
            session.close()
        manufacturer_ids.update({a["manufacturer_id"], b["manufacturer_id"]})

        successes, conflicts, unexpected = _run_concurrently(
            [
                lambda session: service.update_manufacturer(
                    session,
                    manufacturer_id=a["manufacturer_id"],
                    payload={"name": target_name},
                    actor="b221-thread",
                ),
                lambda session: service.update_manufacturer(
                    session,
                    manufacturer_id=b["manufacturer_id"],
                    payload={"name": target_name.upper()},
                    actor="b221-thread",
                ),
            ]
        )
        assert unexpected == []
        assert len(successes) == 1 and len(conflicts) == 1
        assert conflicts[0].details.get("reason") == "NAME_EXISTS"
        winner = successes[0]
        winner_id = winner["manufacturer_id"]
        assert winner["name"].lower() == target_name.lower()
        loser_id = b["manufacturer_id"] if winner_id == a["manufacturer_id"] else a["manufacturer_id"]
        original_loser_name = (
            update_b_name if winner_id == a["manufacturer_id"] else update_a_name
        )
        rows = {
            str(row[0]): row[1]
            for row in _sql_all(
                "SELECT manufacturer_id, name FROM shipyard_manufacturers "
                "WHERE manufacturer_id = ANY(%s::uuid[])",
                (
                    [a["manufacturer_id"], b["manufacturer_id"]],
                ),
            )
        }
        assert rows[winner_id] == winner["name"]
        assert rows[loser_id] == original_loser_name
        assert _sql_one(
            "SELECT count(*) FROM shipyard_manufacturers "
            "WHERE lower(name) = lower(%s)",
            (target_name,),
        )[0] == 1
        assert len(_audits(UPDATED_ACTION, winner_id)) == 1
        assert _audits(UPDATED_ACTION, loser_id) == []
    finally:
        if manufacturer_ids:
            cleanup = psycopg2.connect(os.environ["DATABASE_URL"])
            cleanup.autocommit = True
            try:
                with cleanup.cursor() as cursor:
                    cursor.execute(
                        "DELETE FROM shipyard_manufacturers "
                        "WHERE manufacturer_id = ANY(%s::uuid[])",
                        (sorted(manufacturer_ids),),
                    )
            finally:
                cleanup.close()

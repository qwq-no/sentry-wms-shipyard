"""B146: pallet-less delivery rows enter same-name pending pools (read-only)."""

from __future__ import annotations

import os
import uuid
from datetime import date, datetime
from io import BytesIO
from pathlib import Path

import psycopg2
import pytest
from openpyxl import Workbook

from db_test_context import get_raw_connection


IMPORT_URL = "/api/shipyard/prewarehouse/imports"
GROUPS_URL = "/api/shipyard/prewarehouse/pallet-groups"
OBJECTS_URL = "/api/shipyard/prewarehouse/in-stock-objects"
LOCATIONS_URL = "/api/shipyard/prewarehouse/in-stock-locations"
POOLS_URL = "/api/shipyard/prewarehouse/pools"
ROOT = Path(__file__).resolve().parents[3]
MIGRATION_PATH = (
    ROOT / "db" / "migrations" / "118_shipyard_prewarehouse_pools.sql"
)
MIGRATION_PATHS = (
    ROOT / "db" / "migrations" / "114_shipyard_prewarehouse_core.sql",
    ROOT / "db" / "migrations" / "115_shipyard_prewarehouse_receipts.sql",
    ROOT / "db" / "migrations" / "116_shipyard_prewarehouse_actual_location.sql",
    ROOT / "db" / "migrations" / "117_shipyard_prewarehouse_exceptions.sql",
    MIGRATION_PATH,
    ROOT / "db" / "migrations" / "122_shipyard_prewarehouse_item_description.sql",
)
HEADERS = [
    "工程号（船号）",
    "托盘号",
    "托盘描述",
    "图号",
    "物资名称",
    "单位",
    "重量(kg)",
    "到货数量",
    "送货单号",
    "PO号",
    "PO行号",
    "改单号",
    "供应商",
    "收货日期",
    "存放位置",
    "备注",
]
POOL_FIELDS = {
    "pool_id",
    "warehouse_id",
    "ship_no",
    "item_name",
    "specification",
    "line_count",
    "listed_quantity_total",
    "import_count",
    "created_at",
    "updated_at",
}
LINE_FIELDS = {
    "line_id",
    "pool_id",
    "import_id",
    "source_row_no",
    "drawing_no",
    "item_name",
    "unit",
    "weight_kg",
    "listed_quantity",
    "delivery_note_no",
    "po_no",
    "po_line_no",
    "change_order_no",
    "supplier",
    "receipt_date",
    "storage_location",
    "remark",
    "raw_data",
    "created_at",
}
FORBIDDEN_FIELD_PREFIXES = (
    "actual",
    "inventory",
    "outbound",
    "difference",
)


def _ensure_prewarehouse_schema():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    try:
        cursor = connection.cursor()
        for migration_path in MIGRATION_PATHS:
            cursor.execute(migration_path.read_text(encoding="utf-8"))
        cursor.close()
    finally:
        connection.close()


_ensure_prewarehouse_schema()


def _row(**overrides):
    row = {
        "工程号（船号）": "H-B146",
        "托盘号": "/",
        "托盘描述": "规格-146",
        "图号": "D-146",
        "物资名称": "物资-146",
        "单位": "件",
        "重量(kg)": 12.5,
        "到货数量": 5,
        "送货单号": "DN-146",
        "PO号": "PO-146",
        "PO行号": "10",
        "改单号": "CO-146",
        "供应商": "供应商-146",
        "收货日期": date(2026, 12, 24),
        "存放位置": "来源位-146",
        "备注": "备注-146",
    }
    row.update(overrides)
    return row


def _xlsx(rows):
    workbook = Workbook()
    worksheet = workbook.active
    worksheet.title = "交货明细"
    worksheet.append(HEADERS)
    for row in rows:
        worksheet.append([row.get(label) for label in HEADERS])
    stream = BytesIO()
    workbook.save(stream)
    workbook.close()
    return stream.getvalue()


def _upload_bytes(
    client,
    headers,
    content,
    *,
    filename="B146-同名货池.xlsx",
    warehouse_id=1,
):
    return client.post(
        IMPORT_URL,
        data={
            "warehouse_id": str(warehouse_id),
            "file": (BytesIO(content), filename),
        },
        headers=headers,
        content_type="multipart/form-data",
    )


def _upload(
    client,
    headers,
    rows,
    *,
    filename="B146-同名货池.xlsx",
    warehouse_id=1,
):
    return _upload_bytes(
        client,
        headers,
        _xlsx(rows),
        filename=filename,
        warehouse_id=warehouse_id,
    )


def _import_ok(client, headers, rows, *, warehouse_id=1, filename="B146-同名货池.xlsx"):
    response = _upload(
        client,
        headers,
        rows,
        warehouse_id=warehouse_id,
        filename=filename,
    )
    assert response.status_code == 201, response.get_json()
    return response.get_json()


def _sql_all(sql, params=None):
    connection = get_raw_connection()
    cursor = connection.cursor()
    cursor.execute(sql, params)
    rows = cursor.fetchall()
    cursor.close()
    return rows


def _sql_one(sql, params=None):
    rows = _sql_all(sql, params)
    return rows[0] if rows else None


def _sql_exec(sql, params=None):
    connection = get_raw_connection()
    cursor = connection.cursor()
    cursor.execute(sql, params)
    cursor.close()


def _count(table):
    return _sql_one(f"SELECT COUNT(*) FROM {table}")[0]  # noqa: S608


def _list_response(client, headers, **query):
    return client.get(POOLS_URL, query_string=query, headers=headers)


def _list(client, headers, **query):
    query.setdefault("warehouse_id", 1)
    response = _list_response(client, headers, **query)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _detail_response(client, headers, pool_id):
    return client.get(f"{POOLS_URL}/{pool_id}", headers=headers)


def _detail(client, headers, pool_id):
    response = _detail_response(client, headers, pool_id)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _by_key(payload):
    return {
        (pool["ship_no"], pool["item_name"], pool["specification"]): pool
        for pool in payload["pools"]
    }


def _all_keys(value):
    if isinstance(value, dict):
        for key, child in value.items():
            yield key
            yield from _all_keys(child)
    elif isinstance(value, list):
        for child in value:
            yield from _all_keys(child)


def _assert_pool_read_model_has_no_stock_fields(payload):
    offending = {
        key
        for key in _all_keys(payload)
        if key.startswith(FORBIDDEN_FIELD_PREFIXES)
    }
    assert offending == set()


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
    warehouse_ids,
):
    token = uuid.uuid4().hex[:8]
    username = f"prewarehouse-b146-{token}"
    password = f"B146-{token}-Zz1!"
    created = client.post(
        "/api/admin/users",
        json={
            "username": username,
            "password": password,
            "full_name": f"B146 {role} pool reader",
            "role": role,
            "warehouse_ids": warehouse_ids,
        },
        headers=admin_headers,
    )
    assert created.status_code == 201, created.get_json()
    user_id = created.get_json()["user_id"]
    permissions = client.put(
        f"/api/admin/users/{user_id}/permissions",
        json={"page_keys": page_keys},
        headers=admin_headers,
    )
    assert permissions.status_code == 200, permissions.get_json()
    return _login(client, username, password)


def test_migration_118_is_repeatable_and_matches_pool_schema():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    try:
        cursor = connection.cursor()
        sql = MIGRATION_PATH.read_text(encoding="utf-8")
        cursor.execute(sql)
        cursor.execute(sql)
        cursor.close()
    finally:
        connection.close()

    def columns(table):
        return {
            row[0]: row[1:]
            for row in _sql_all(
                """
                SELECT column_name, data_type, is_nullable, column_default
                  FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = %s
                """,
                (table,),
            )
        }

    pools = columns("shipyard_prewarehouse_pools")
    lines = columns("shipyard_prewarehouse_pool_lines")
    imports = columns("shipyard_prewarehouse_imports")
    assert set(pools) == {
        "pool_id",
        "warehouse_id",
        "ship_no",
        "item_name",
        "specification",
        "created_at",
        "updated_at",
    }
    assert set(lines) == {
        "line_id",
        "pool_id",
        "import_id",
        "source_row_no",
        "drawing_no",
        "unit",
        "weight_kg",
        "listed_quantity",
        "delivery_note_no",
        "po_no",
        "po_line_no",
        "change_order_no",
        "supplier",
        "receipt_date",
        "storage_location",
        "remark",
        "raw_data",
        "created_at",
    }
    for forbidden in ("pallet_no", "actual_quantity", "inventory_quantity"):
        assert forbidden not in pools and forbidden not in lines
    assert pools["specification"][:2] == ("character varying", "NO")
    assert lines["raw_data"][:2] == ("jsonb", "NO")
    for name in ("pool_count", "pool_line_count"):
        assert imports[name][0] == "integer"
        assert imports[name][1] == "NO"
        assert imports[name][2] is not None and "0" in imports[name][2]

    names = {
        row[0]
        for row in _sql_all(
            """
            SELECT conname
              FROM pg_constraint
             WHERE conrelid IN (
                 'shipyard_prewarehouse_pools'::regclass,
                 'shipyard_prewarehouse_pool_lines'::regclass,
                 'shipyard_prewarehouse_imports'::regclass
             )
            """
        )
    }
    assert {
        "uq_shipyard_prewarehouse_pool_key",
        "ck_shipyard_prewarehouse_pool_keys",
        "ck_shipyard_prewarehouse_pool_specification",
        "uq_shipyard_prewarehouse_pool_line_source",
        "ck_shipyard_prewarehouse_pool_line_row",
        "ck_shipyard_prewarehouse_pool_line_listed",
        "ck_shipyard_prewarehouse_pool_line_weight",
        "ck_shipyard_prewarehouse_pool_line_raw_object",
        "ck_shipyard_prewarehouse_import_pool_counts",
    } <= names

    indexes = {
        row[0]
        for row in _sql_all(
            """
            SELECT indexname FROM pg_indexes
             WHERE schemaname = 'public'
               AND tablename IN (
                   'shipyard_prewarehouse_pools',
                   'shipyard_prewarehouse_pool_lines'
               )
            """
        )
    }
    assert {
        "ix_shipyard_prewarehouse_pool_warehouse_sort",
        "ix_shipyard_prewarehouse_pool_line_pool",
        "ix_shipyard_prewarehouse_pool_line_import",
    } <= indexes


def test_no_pallet_only_import_stores_trimmed_spec_and_source_rows_without_pallets(
    client, auth_headers
):
    first = _row(
        **{
            "托盘号": "/",
            "托盘描述": "  规格甲  ",
            "物资名称": "ALPHA",
            "图号": "D-ALPHA-1",
            "到货数量": 2.5,
            "收货日期": date(2026, 12, 23),
            "存放位置": "来源-A",
            "备注": "备注一",
        }
    )
    second = _row(
        **{
            "托盘号": "／",
            "托盘描述": "规格甲",
            "物资名称": "ALPHA",
            "图号": "D-ALPHA-2",
            "到货数量": 3.25,
            "送货单号": "DN-146-B",
            "存放位置": "来源-B",
            "备注": "备注二",
        }
    )
    payload = _import_ok(client, auth_headers, [first, second])
    assert payload["accepted_row_count"] == 2
    assert payload["pallet_group_count"] == 0
    assert payload["item_count"] == 0
    assert payload["pool_count"] == 1
    assert payload["pool_line_count"] == 2
    assert payload["skipped_no_pallet"] == {"count": 0, "rows": []}
    assert _count("shipyard_prewarehouse_imports") == 1
    assert _count("shipyard_prewarehouse_pallet_groups") == 0
    assert _count("shipyard_prewarehouse_items") == 0
    assert _count("shipyard_prewarehouse_pools") == 1
    assert _count("shipyard_prewarehouse_pool_lines") == 2

    listed = _list(client, auth_headers)
    assert listed["warehouse_id"] == 1
    assert listed["total"] == 1
    assert listed["limit"] == 50
    assert listed["offset"] == 0
    pool = listed["pools"][0]
    assert set(pool) == POOL_FIELDS
    assert pool["warehouse_id"] == 1
    assert (pool["ship_no"], pool["item_name"], pool["specification"]) == (
        "H-B146",
        "ALPHA",
        "规格甲",
    )
    assert pool["line_count"] == 2
    assert pool["listed_quantity_total"] == "5.7500"
    assert pool["import_count"] == 1
    assert datetime.fromisoformat(pool["created_at"]).tzinfo is not None
    assert datetime.fromisoformat(pool["updated_at"]).tzinfo is not None
    _assert_pool_read_model_has_no_stock_fields(listed)

    detail = _detail(client, auth_headers, pool["pool_id"])
    assert detail["pool"] == pool
    assert len(detail["lines"]) == 2
    assert [_line["source_row_no"] for _line in detail["lines"]] == [2, 3]
    for line in detail["lines"]:
        assert set(line) == LINE_FIELDS
        assert line["pool_id"] == pool["pool_id"]
        assert line["import_id"] == payload["import_id"]
        assert line["item_name"] == "ALPHA"
        assert "pallet_no" not in line
    line_a, line_b = detail["lines"]
    assert line_a["drawing_no"] == "D-ALPHA-1"
    assert line_a["unit"] == "件"
    assert line_a["weight_kg"] == "12.5000"
    assert line_a["listed_quantity"] == "2.5000"
    assert line_a["delivery_note_no"] == "DN-146"
    assert line_a["po_no"] == "PO-146"
    assert line_a["po_line_no"] == "10"
    assert line_a["change_order_no"] == "CO-146"
    assert line_a["supplier"] == "供应商-146"
    assert line_a["receipt_date"] == "2026-12-23"
    assert line_a["storage_location"] == "来源-A"
    assert line_a["remark"] == "备注一"
    assert line_a["raw_data"]["托盘号"] == "/"
    assert line_a["raw_data"]["托盘描述"] == "  规格甲  "
    assert line_a["raw_data"]["物资名称"] == "ALPHA"
    assert line_b["drawing_no"] == "D-ALPHA-2"
    assert line_b["listed_quantity"] == "3.2500"
    assert line_b["delivery_note_no"] == "DN-146-B"
    assert line_b["storage_location"] == "来源-B"
    assert line_b["raw_data"]["托盘号"] == "／"
    assert line_b["raw_data"]["到货数量"] == 3.25
    _assert_pool_read_model_has_no_stock_fields(detail)


def test_append_across_files_and_split_by_specification_and_warehouse(client, auth_headers):
    first_payload = _import_ok(
        client,
        auth_headers,
        [_row(**{"托盘描述": "SPEC-A", "物资名称": "POOL-ITEM", "到货数量": 2})],
        filename="B146-first.xlsx",
    )
    first_pool = _list(client, auth_headers)["pools"][0]
    first_created = datetime.fromisoformat(first_pool["created_at"])
    first_updated = datetime.fromisoformat(first_pool["updated_at"])

    second_payload = _import_ok(
        client,
        auth_headers,
        [
            _row(
                **{
                    "托盘号": None,
                    "托盘描述": "  SPEC-A  ",
                    "物资名称": "POOL-ITEM",
                    "到货数量": 3,
                    "送货单号": "DN-146-SECOND",
                }
            )
        ],
        filename="B146-second.xlsx",
    )
    after_append = _list(client, auth_headers)
    assert after_append["total"] == 1
    appended = after_append["pools"][0]
    assert appended["pool_id"] == first_pool["pool_id"]
    assert appended["line_count"] == 2
    assert appended["listed_quantity_total"] == "5.0000"
    assert appended["import_count"] == 2
    assert appended["created_at"] == first_pool["created_at"]
    assert datetime.fromisoformat(appended["updated_at"]) > first_updated
    assert datetime.fromisoformat(appended["created_at"]) == first_created
    lines = _detail(client, auth_headers, appended["pool_id"])["lines"]
    assert lines == sorted(
        lines, key=lambda line: (line["source_row_no"], line["line_id"])
    )
    assert {
        (line["import_id"], line["delivery_note_no"]) for line in lines
    } == {
        (first_payload["import_id"], "DN-146"),
        (second_payload["import_id"], "DN-146-SECOND"),
    }

    _import_ok(
        client,
        auth_headers,
        [
            _row(**{"托盘描述": "SPEC-B", "物资名称": "POOL-ITEM", "到货数量": 4}),
            _row(
                **{
                    "托盘描述": None,
                    "物资名称": "POOL-ITEM",
                    "到货数量": 5,
                    "图号": "D-EMPTY-SPEC",
                }
            ),
        ],
        filename="B146-third.xlsx",
    )
    warehouse_one = _by_key(_list(client, auth_headers))
    assert set(warehouse_one) == {
        ("H-B146", "POOL-ITEM", "SPEC-A"),
        ("H-B146", "POOL-ITEM", "SPEC-B"),
        ("H-B146", "POOL-ITEM", ""),
    }
    assert warehouse_one[("H-B146", "POOL-ITEM", "SPEC-A")]["pool_id"] == first_pool["pool_id"]
    assert warehouse_one[("H-B146", "POOL-ITEM", "SPEC-A")]["line_count"] == 2
    assert warehouse_one[("H-B146", "POOL-ITEM", "SPEC-B")]["line_count"] == 1
    assert warehouse_one[("H-B146", "POOL-ITEM", "")]["specification"] == ""

    _import_ok(
        client,
        auth_headers,
        [
            _row(
                **{
                    "托盘描述": "SPEC-A",
                    "物资名称": "POOL-ITEM",
                    "到货数量": 7,
                    "送货单号": "DN-146-W2",
                }
            )
        ],
        filename="B146-warehouse-two.xlsx",
        warehouse_id=2,
    )
    warehouse_two = _list(client, auth_headers, warehouse_id=2)
    assert warehouse_two["total"] == 1
    other_warehouse = warehouse_two["pools"][0]
    assert other_warehouse["warehouse_id"] == 2
    assert other_warehouse["pool_id"] != first_pool["pool_id"]
    assert other_warehouse["line_count"] == 1
    assert other_warehouse["listed_quantity_total"] == "7.0000"
    assert _list(client, auth_headers)["total"] == 3


def test_pool_list_has_stable_sort_and_non_overlapping_pagination(client, auth_headers):
    rows = [
        _row(**{"工程号（船号）": ship, "物资名称": item, "托盘描述": spec})
        for ship, item, spec in (
            ("H-C", "ITEM-A", "SPEC-A"),
            ("H-A", "ITEM-B", "SPEC-A"),
            ("H-B", "ITEM-A", "SPEC-A"),
            ("H-A", "ITEM-A", "SPEC-B"),
            ("H-A", "ITEM-A", "SPEC-A"),
        )
    ]
    _import_ok(client, auth_headers, rows, filename="B146-sort.xlsx")
    expected = [
        ("H-A", "ITEM-A", "SPEC-A"),
        ("H-A", "ITEM-A", "SPEC-B"),
        ("H-A", "ITEM-B", "SPEC-A"),
        ("H-B", "ITEM-A", "SPEC-A"),
        ("H-C", "ITEM-A", "SPEC-A"),
    ]
    full = _list(client, auth_headers, limit=200)
    assert full["total"] == 5
    assert full["limit"] == 200
    assert full["offset"] == 0
    assert [
        (pool["ship_no"], pool["item_name"], pool["specification"])
        for pool in full["pools"]
    ] == expected

    observed = []
    for offset in range(0, 6, 2):
        page = _list(
            client, auth_headers, limit=2, offset=offset
        )
        assert page["total"] == 5
        assert page["limit"] == 2
        assert page["offset"] == offset
        observed.extend(pool["pool_id"] for pool in page["pools"])
        if offset == 4:
            assert len(page["pools"]) == 1
        elif offset == 0:
            assert len(page["pools"]) == 2
        else:
            assert len(page["pools"]) == 2
    assert observed == [pool["pool_id"] for pool in full["pools"]]
    assert len(set(observed)) == 5
    assert _list(client, auth_headers, limit=2, offset=1)["pools"][0]["pool_id"] == full["pools"][1]["pool_id"]
    past = _list(client, auth_headers, limit=2, offset=99)
    assert past["total"] == 5
    assert past["pools"] == []


def test_pool_search_is_trimmed_case_insensitive_and_literal(client, auth_headers):
    _import_ok(
        client,
        auth_headers,
        [
            _row(
                **{
                    "工程号（船号）": "CaseShip",
                    "物资名称": "Item_One",
                    "托盘描述": "SpecPercent%",
                    "图号": "D-Q1",
                    "备注": "REMARK-ONLY-146",
                    "送货单号": "DELIVERY-ONLY-146",
                }
            ),
            _row(
                **{
                    "工程号（船号）": "Other",
                    "物资名称": "itemXone",
                    "托盘描述": "spec_under",
                    "图号": "D-Q2",
                    "到货数量": 2,
                }
            ),
            _row(
                **{
                    "工程号（船号）": "CARGO",
                    "物资名称": "混合物资",
                    "托盘描述": "100%纯铜",
                    "图号": "D-Q3",
                    "到货数量": 3,
                }
            ),
            _row(
                **{
                    "工程号（船号）": "ZZZ",
                    "物资名称": "PLAIN",
                    "托盘描述": "NoSpecial",
                    "图号": "D-Q4",
                    "到货数量": 4,
                }
            ),
        ],
        filename="B146-search.xlsx",
    )
    assert _list(client, auth_headers)["total"] == 4
    cases = [
        ("  caseship  ", 1),
        ("item_one", 1),
        ("SPECUNDER", 0),
        ("spec_under", 1),
        ("_", 2),
        ("%", 2),
        ("specpercent%", 1),
        ("100%纯", 1),
        ("混合", 1),
        ("nospecial", 1),
        ("REMARK-ONLY-146", 0),
        ("DELIVERY-ONLY-146", 0),
        ("   ", 4),
        ("不存在的词", 0),
    ]
    for q, expected in cases:
        body = _list(client, auth_headers, q=q)
        assert body["total"] == expected, (q, body)
        assert len(body["pools"]) == expected, (q, body)
    underscored = _list(client, auth_headers, q="_")
    assert {pool["item_name"] for pool in underscored["pools"]} == {
        "Item_One",
        "itemXone",
    }
    percent = _list(client, auth_headers, q="%")
    assert {pool["specification"] for pool in percent["pools"]} == {
        "SpecPercent%",
        "100%纯铜",
    }


def test_mixed_import_records_pool_counts_and_audit_without_changing_legacy_reads(
    client, auth_headers
):
    payload = _import_ok(
        client,
        auth_headers,
        [
            _row(**{"托盘号": "P146-MIX", "物资名称": "托盘物资"}),
            _row(**{"托盘号": "/", "物资名称": "货池物资", "图号": "D-POOL"}),
            _row(**{"托盘号": "／", "物资名称": "货池物资", "图号": "D-POOL-2"}),
        ],
        filename="B146-mixed.xlsx",
    )
    assert payload["accepted_row_count"] == 3
    assert payload["pallet_group_count"] == 1
    assert payload["item_count"] == 1
    assert payload["pool_count"] == 1
    assert payload["pool_line_count"] == 2
    assert payload["skipped_no_pallet"] == {"count": 0, "rows": []}
    assert _count("shipyard_prewarehouse_pallet_groups") == 1
    assert _count("shipyard_prewarehouse_items") == 1
    assert _count("shipyard_prewarehouse_pools") == 1
    assert _count("shipyard_prewarehouse_pool_lines") == 2
    audit = _sql_one(
        """
        SELECT details->>'pool_count', details->>'pool_line_count',
               details->>'accepted_row_count'
          FROM audit_log
         WHERE action_type = 'SHIPYARD_PREWAREHOUSE_IMPORTED'
           AND details->>'import_id' = %s
        """,
        (payload["import_id"],),
    )
    assert audit == ("1", "2", None)

    groups = client.get(
        GROUPS_URL,
        query_string={"warehouse_id": 1},
        headers=auth_headers,
    )
    assert groups.status_code == 200
    assert groups.get_json()["total"] == 1
    assert [group["pallet_no"] for group in groups.get_json()["pallet_groups"]] == [
        "P146-MIX"
    ]

    objects = client.get(
        OBJECTS_URL,
        query_string={"warehouse_id": 1},
        headers=auth_headers,
    )
    assert objects.status_code == 200
    assert objects.get_json()["total"] == 0
    assert objects.get_json()["objects"] == []
    locations = client.get(
        LOCATIONS_URL,
        query_string={"warehouse_id": 1},
        headers=auth_headers,
    )
    assert locations.status_code == 200
    assert locations.get_json()["total"] == 0
    assert locations.get_json()["locations"] == []
    no_pallet = client.get(
        OBJECTS_URL,
        query_string={"warehouse_id": 1, "has_pallet": "false"},
        headers=auth_headers,
    )
    assert no_pallet.status_code == 200
    assert no_pallet.get_json()["total"] == 0


@pytest.mark.parametrize(
    ("overrides", "expected_code"),
    [
        ({"工程号（船号）": None}, "MISSING_SHIP_NO"),
        ({"物资名称": None}, "MISSING_ITEM_NAME"),
        ({"到货数量": None}, "MISSING_LISTED_QUANTITY"),
        ({"到货数量": 0}, "INVALID_LISTED_QUANTITY"),
        ({"重量(kg)": -1}, "INVALID_WEIGHT"),
        ({"收货日期": "不是日期"}, "INVALID_RECEIPT_DATE"),
        ({"图号": "D" * 256}, "FIELD_TOO_LONG"),
    ],
)
def test_invalid_no_pallet_row_rejects_whole_file_and_keeps_existing_data(
    client, auth_headers, overrides, expected_code
):
    _import_ok(client, auth_headers, [_row()], filename="B146-existing.xlsx")
    before_pool = _list(client, auth_headers)["pools"][0]
    before_detail = _detail(client, auth_headers, before_pool["pool_id"])

    bad = _row(**{"物资名称": "BAD-POOL-ROW", "图号": "D-BAD"})
    bad.update(overrides)
    response = _upload(
        client,
        auth_headers,
        [_row(**{"物资名称": "VALID-BUT-UNWRITTEN"}), bad],
        filename=f"B146-invalid-{expected_code}.xlsx",
    )
    assert response.status_code == 422, response.get_json()
    body = response.get_json()
    assert body["error"] == "prewarehouse_import_rejected"
    assert expected_code in {
        diagnostic["code"] for diagnostic in body["diagnostics"]
    }
    assert body["skipped_no_pallet"] == {"count": 0, "rows": []}
    assert _count("shipyard_prewarehouse_imports") == 1
    assert _count("shipyard_prewarehouse_pools") == 1
    assert _count("shipyard_prewarehouse_pool_lines") == 1
    assert _count("shipyard_prewarehouse_pallet_groups") == 0
    assert _count("shipyard_prewarehouse_items") == 0
    assert _list(client, auth_headers)["pools"] == [before_pool]
    assert _detail(client, auth_headers, before_pool["pool_id"]) == before_detail


def test_no_pallet_duplicate_placeholder_rows_are_rejected_by_business_signature(
    client, auth_headers
):
    first = _row(**{"托盘号": "/", "物资名称": "DUP-POOL", "图号": "D-DUP"})
    second = dict(first)
    second["托盘号"] = "／"
    response = _upload(client, auth_headers, [first, second])
    assert response.status_code == 422, response.get_json()
    body = response.get_json()
    duplicates = [
        diagnostic
        for diagnostic in body["diagnostics"]
        if diagnostic["code"] == "DUPLICATE_ROW"
    ]
    assert len(duplicates) == 1
    assert duplicates[0]["row_no"] == 3
    assert duplicates[0]["duplicate_of"] == 2
    assert _count("shipyard_prewarehouse_imports") == 0
    assert _count("shipyard_prewarehouse_pools") == 0
    assert _count("shipyard_prewarehouse_pool_lines") == 0


def test_duplicate_file_hash_does_not_add_pool_lines(client, auth_headers):
    content = _xlsx([_row(**{"物资名称": "HASH-POOL"})])
    first = _upload_bytes(client, auth_headers, content, filename="B146-hash.xlsx")
    assert first.status_code == 201, first.get_json()
    pool_before = _list(client, auth_headers)["pools"][0]
    second = _upload_bytes(
        client, auth_headers, content, filename="B146-hash-renamed.xlsx"
    )
    assert second.status_code == 409, second.get_json()
    assert second.get_json()["error"] == "duplicate_prewarehouse_import"
    assert _count("shipyard_prewarehouse_imports") == 1
    assert _count("shipyard_prewarehouse_pools") == 1
    assert _count("shipyard_prewarehouse_pool_lines") == 1
    assert _count("audit_log WHERE action_type = 'SHIPYARD_PREWAREHOUSE_IMPORTED'") == 1
    assert _list(client, auth_headers)["pools"][0] == pool_before


def test_pallet_conflict_rolls_back_the_new_pool_rows_in_the_same_file(
    client, auth_headers
):
    _import_ok(
        client,
        auth_headers,
        [_row(**{"托盘号": "P146-CONFLICT", "物资名称": "已有托盘物资"})],
        filename="B146-pallet-base.xlsx",
    )
    response = _upload(
        client,
        auth_headers,
        [
            _row(**{"托盘号": "P146-CONFLICT", "物资名称": "冲突物资"}),
            _row(
                **{
                    "托盘号": "/",
                    "物资名称": "不应落池物资",
                    "图号": "D-NO-ORPHAN",
                    "托盘描述": "不应落池规格",
                }
            ),
        ],
        filename="B146-pallet-conflict.xlsx",
    )
    assert response.status_code == 409, response.get_json()
    assert response.get_json()["error"] == "prewarehouse_pallet_conflict"
    assert _count("shipyard_prewarehouse_imports") == 1
    assert _count("shipyard_prewarehouse_pools") == 0
    assert _count("shipyard_prewarehouse_pool_lines") == 0
    assert _count("shipyard_prewarehouse_pallet_groups") == 1
    assert _count("shipyard_prewarehouse_items") == 1


def test_audit_failure_rolls_back_pool_lines_and_import(
    client, auth_headers, monkeypatch
):
    import services.shipyard.prewarehouse_service as prewarehouse_service

    def fail_audit(*args, **kwargs):
        raise RuntimeError("B146 synthetic audit failure")

    monkeypatch.setattr(prewarehouse_service, "write_audit_log", fail_audit)
    with pytest.raises(RuntimeError, match="B146 synthetic audit failure"):
        _upload(
            client,
            auth_headers,
            [_row(**{"物资名称": "审计失败货池"})],
            filename="B146-audit-fail.xlsx",
        )
    assert _count("shipyard_prewarehouse_imports") == 0
    assert _count("shipyard_prewarehouse_pools") == 0
    assert _count("shipyard_prewarehouse_pool_lines") == 0
    assert _count("audit_log WHERE action_type = 'SHIPYARD_PREWAREHOUSE_IMPORTED'") == 0


def test_pool_reads_require_login_permission_warehouse_scope_and_typed_not_found(
    client, auth_headers, app
):
    _import_ok(
        client,
        auth_headers,
        [_row(**{"物资名称": "仓一货池", "托盘描述": "仓一规格"})],
        filename="B146-auth-w1.xlsx",
    )
    _import_ok(
        client,
        auth_headers,
        [_row(**{"物资名称": "仓二货池", "托盘描述": "仓二规格"})],
        filename="B146-auth-w2.xlsx",
        warehouse_id=2,
    )
    w1_pool = _list(client, auth_headers, warehouse_id=1)["pools"][0]
    w2_pool = _list(client, auth_headers, warehouse_id=2)["pools"][0]
    w1_id = w1_pool["pool_id"]
    w2_id = w2_pool["pool_id"]

    anonymous = app.test_client()
    assert anonymous.get(POOLS_URL, query_string={"warehouse_id": 1}).status_code == 401
    assert anonymous.get(f"{POOLS_URL}/{w1_id}").status_code == 401

    no_page = _create_role_user(
        client,
        auth_headers,
        role="USER",
        page_keys=[],
        warehouse_ids=[1],
    )
    denied_list = _list_response(client, no_page, warehouse_id=1)
    assert denied_list.status_code == 403, denied_list.get_json()
    denied_detail = _detail_response(client, no_page, w1_id)
    assert denied_detail.status_code == 403, denied_detail.get_json()

    scoped = _create_role_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    own_list = _list(client, scoped, warehouse_id=1)
    assert own_list["total"] == 1
    assert [pool["pool_id"] for pool in own_list["pools"]] == [w1_id]
    own_detail = _detail(client, scoped, w1_id)
    assert own_detail["pool"]["pool_id"] == w1_id
    assert [line["item_name"] for line in own_detail["lines"]] == ["仓一货池"]

    foreign_list = _list_response(client, scoped, warehouse_id=2)
    assert foreign_list.status_code == 403, foreign_list.get_json()
    assert foreign_list.get_json() == {"error": "Access denied for this warehouse"}
    for pool_id in (w2_id, str(uuid.uuid4())):
        denied = _detail_response(client, scoped, pool_id)
        assert denied.status_code == 403, denied.get_json()
        assert denied.get_json() == {"error": "Access denied for this warehouse"}

    unknown = _detail_response(client, auth_headers, str(uuid.uuid4()))
    assert unknown.status_code == 404, unknown.get_json()
    assert unknown.get_json()["error"] == "prewarehouse_pool_not_found"
    assert _detail_response(client, auth_headers, w2_id).status_code == 200
    assert _list(client, auth_headers, warehouse_id=2)["total"] == 1


def test_pool_list_parameter_validation_and_empty_results(client, auth_headers):
    invalid_queries = [
        {},
        {"warehouse_id": ""},
        {"warehouse_id": "abc"},
        {"warehouse_id": "1.5"},
        {"warehouse_id": 1, "limit": "0"},
        {"warehouse_id": 1, "limit": "201"},
        {"warehouse_id": 1, "limit": "abc"},
        {"warehouse_id": 1, "offset": "-1"},
        {"warehouse_id": 1, "offset": "abc"},
    ]
    for query in invalid_queries:
        response = _list_response(client, auth_headers, **query)
        assert response.status_code == 400, (query, response.get_json())

    empty = _list(client, auth_headers, warehouse_id=1)
    assert empty == {
        "warehouse_id": 1,
        "pools": [],
        "total": 0,
        "limit": 50,
        "offset": 0,
    }
    unknown_q = _list(client, auth_headers, q="没有该货池")
    assert unknown_q["pools"] == []
    assert unknown_q["total"] == 0

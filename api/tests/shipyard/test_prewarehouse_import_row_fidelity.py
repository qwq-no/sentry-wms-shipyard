"""B157: per-row pallet description/location fidelity across import and reads."""

from __future__ import annotations

import os
from io import BytesIO
from pathlib import Path

import psycopg2

from tests.shipyard import test_prewarehouse_drawing_counting as drawing


IMPORT_URL = drawing.IMPORT_URL
GROUPS_URL = "/api/shipyard/prewarehouse/pallet-groups"
OBJECTS_URL = "/api/shipyard/prewarehouse/in-stock-objects"
ROOT = Path(__file__).resolve().parents[3]
MIGRATION_122 = (
    ROOT / "db" / "migrations" / "122_shipyard_prewarehouse_item_description.sql"
)


def _ensure_prewarehouse_schema():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    try:
        cursor = connection.cursor()
        cursor.execute(MIGRATION_122.read_text(encoding="utf-8"))
        cursor.close()
    finally:
        connection.close()


# B157 wiring: apply migration 122 when this test module is run on its own.
_ensure_prewarehouse_schema()


def _post_xlsx(client, headers, content, *, filename):
    return client.post(
        IMPORT_URL,
        data={
            "warehouse_id": "1",
            "file": (BytesIO(content), filename),
        },
        headers=headers,
        content_type="multipart/form-data",
    )


def _row(**overrides):
    return drawing._row(**overrides)


def test_migration_122_is_repeatable_and_adds_nullable_row_description():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    try:
        cursor = connection.cursor()
        for _ in range(2):
            cursor.execute(MIGRATION_122.read_text(encoding="utf-8"))
        cursor.execute(
            """
            SELECT data_type, character_maximum_length, is_nullable
              FROM information_schema.columns
             WHERE table_schema = 'public'
               AND table_name = 'shipyard_prewarehouse_items'
               AND column_name = 'pallet_description'
            """
        )
        assert cursor.fetchone() == ("character varying", 500, "YES")
        cursor.close()
    finally:
        connection.close()


def test_mixed_group_keeps_each_row_values_without_guessing_a_group_summary(
    client, auth_headers
):
    rows = [
        _row(
            送货单号="DN-B157-MIX",
            ship_no="H-B157",
            托盘号="P-MIX",
            托盘描述="描述-B",
            图号="D-B157-B",
            物资名称="物资-B",
            改单号="改单-B",
            存放位置="来源位-B",
            到货数量=2,
        ),
        _row(
            送货单号="DN-B157-MIX",
            ship_no="H-B157",
            托盘号="P-MIX",
            托盘描述="描述-C",
            图号="D-B157-C",
            物资名称="物资-C",
            改单号="改单-C",
            存放位置="来源位-C",
            到货数量=3,
        ),
        _row(
            送货单号="DN-B157-MIX",
            ship_no="H-B157",
            托盘号="P-ONE",
            托盘描述="唯一描述",
            图号="D-B157-ONE",
            物资名称="唯一物资",
            改单号="唯一改单",
            存放位置="唯一来源位",
            到货数量=4,
        ),
    ]
    content = drawing._xlsx(rows)
    response = _post_xlsx(
        client, auth_headers, content, filename="B157-mixed-description.xlsx"
    )
    assert response.status_code == 201, response.get_json()
    imported = response.get_json()
    assert imported["accepted_row_count"] == 3
    assert imported["pallet_group_count"] == 2
    assert imported["item_count"] == 3

    stored = drawing._sql_all(
        """
        SELECT source_row_no, pallet_description, storage_location,
               drawing_no, change_order_no, item_name
          FROM shipyard_prewarehouse_items
         WHERE import_id = %s
         ORDER BY source_row_no
        """,
        (imported["import_id"],),
    )
    assert stored == [
        (2, "描述-B", "来源位-B", "D-B157-B", "改单-B", "物资-B"),
        (3, "描述-C", "来源位-C", "D-B157-C", "改单-C", "物资-C"),
        (4, "唯一描述", "唯一来源位", "D-B157-ONE", "唯一改单", "唯一物资"),
    ]

    listed = client.get(
        GROUPS_URL, query_string={"warehouse_id": 1}, headers=auth_headers
    )
    assert listed.status_code == 200, listed.get_json()
    groups = {group["pallet_no"]: group for group in listed.get_json()["pallet_groups"]}
    assert groups["P-MIX"]["storage_location"] is None
    assert groups["P-ONE"]["storage_location"] == "唯一来源位"
    assert len(groups["P-MIX"]["group_id"]) == 36
    assert len(groups["P-ONE"]["group_id"]) == 36

    mixed = client.get(
        f"{GROUPS_URL}/{groups['P-MIX']['group_id']}", headers=auth_headers
    )
    assert mixed.status_code == 200, mixed.get_json()
    mixed_body = mixed.get_json()
    assert mixed_body["pallet_group"]["pallet_description"] is None
    assert mixed_body["pallet_group"]["storage_location"] is None
    assert [
        (
            item["source_row_no"],
            item["pallet_description"],
            item["storage_location"],
            item["drawing_no"],
            item["change_order_no"],
        )
        for item in mixed_body["items"]
    ] == [
        (2, "描述-B", "来源位-B", "D-B157-B", "改单-B"),
        (3, "描述-C", "来源位-C", "D-B157-C", "改单-C"),
    ]

    uniform = client.get(
        f"{GROUPS_URL}/{groups['P-ONE']['group_id']}", headers=auth_headers
    )
    assert uniform.status_code == 200, uniform.get_json()
    uniform_body = uniform.get_json()
    assert uniform_body["pallet_group"]["pallet_description"] == "唯一描述"
    assert uniform_body["pallet_group"]["storage_location"] == "唯一来源位"
    assert uniform_body["items"][0]["pallet_description"] == "唯一描述"
    assert uniform_body["items"][0]["storage_location"] == "唯一来源位"


def test_b163_receipt_sources_and_in_stock_detail_use_each_row_description(
    client, auth_headers
):
    drawing._import_rows(
        client,
        auth_headers,
        [
            _row(
                送货单号="DN-B157-SNAP",
                ship_no="H-B157-SNAP",
                托盘号="P-SNAP",
                托盘描述="快照描述-B",
                图号="D-B157-SNAP",
                物资名称="快照物资-B",
                到货数量=2,
            ),
            _row(
                送货单号="DN-B157-SNAP",
                ship_no="H-B157-SNAP",
                托盘号="P-SNAP",
                托盘描述="快照描述-C",
                图号="D-B157-SNAP",
                物资名称="快照物资-C",
                到货数量=3,
            ),
        ],
        filename="B157-snapshot-source.xlsx",
    )
    opened = drawing._open_ok(client, auth_headers, "DN-B157-SNAP")
    session_id = opened["session"]["session_id"]
    target = drawing._target(
        opened, "PALLET", "H-B157-SNAP", pallet_no="P-SNAP"
    )
    assert {bucket["material_spec"] for bucket in target["buckets"]} == {
        "快照描述-B",
        "快照描述-C",
    }
    assert {
        bucket["material_spec"]: bucket["item_names"]
        for bucket in target["buckets"]
    } == {
        "快照描述-B": ["快照物资-B"],
        "快照描述-C": ["快照物资-C"],
    }

    registered = drawing._register(
        client,
        auth_headers,
        session_id,
        {
            "entry_mode": "PALLET",
            "ship_no": "H-B157-SNAP",
            "pallet_no": "P-SNAP",
            "reported_quantity": "5",
            "allocations": [
                drawing._allocation(
                    "PALLET",
                    "2",
                    pallet_no="P-SNAP",
                    material_spec="快照描述-B",
                    location="LOC-SNAP-B",
                ),
                drawing._allocation(
                    "PALLET",
                    "3",
                    pallet_no="P-SNAP",
                    material_spec="快照描述-C",
                    location="LOC-SNAP-C",
                ),
            ],
        },
    )
    assert registered.status_code == 201, registered.get_json()
    event_id = registered.get_json()["registration"]["event_id"]
    listed = client.get(
        OBJECTS_URL, query_string={"warehouse_id": 1}, headers=auth_headers
    )
    assert listed.status_code == 200, listed.get_json()
    object_id = listed.get_json()["objects"][0]["object_id"]

    response = client.get(f"{OBJECTS_URL}/{object_id}", headers=auth_headers)
    assert response.status_code == 200, response.get_json()
    detail = response.get_json()
    assert {
        item["item_name"]: item["pallet_description"] for item in detail["items"]
    } == {"快照物资-B": "快照描述-B", "快照物资-C": "快照描述-C"}
    assert detail["object"]["actual_quantity_total"] == "5.0000"
    assert len(detail["specifications"]) == 2
    assert detail["specifications"] == detail["object"]["specifications"]
    assert detail["items"][0]["receipt_id"]
    assert drawing._sql_one(
        "SELECT COUNT(*) FROM shipyard_prewarehouse_drawing_count_events WHERE event_id = %s",
        (event_id,),
    )[0] == 1


def test_b163_uses_row_level_description_without_inventing_a_group_spec(
    client, auth_headers
):
    imported = drawing._import_rows(
        client,
        auth_headers,
        [
            _row(
                送货单号="DN-B157-LEG",
                ship_no="H-B157-LEG",
                托盘号="P-LEG",
                托盘描述="旧组描述",
                图号="D-B157-LEG",
                物资名称="旧物资",
                存放位置="旧来源位",
                到货数量=1,
            )
        ],
        filename="B157-legacy-fallback.xlsx",
    )
    drawing._sql_exec(
        """
        UPDATE shipyard_prewarehouse_items
           SET pallet_description = NULL
         WHERE import_id = %s
        """,
        (imported["import_id"],),
    )
    raw = drawing._sql_one(
        """
        SELECT i.pallet_description, g.pallet_description
          FROM shipyard_prewarehouse_items i
          JOIN shipyard_prewarehouse_pallet_groups g ON g.group_id = i.group_id
         WHERE i.import_id = %s
        """,
        (imported["import_id"],),
    )
    assert raw == (None, "旧组描述")

    opened = drawing._open_ok(client, auth_headers, "DN-B157-LEG")
    target = drawing._target(
        opened, "PALLET", "H-B157-LEG", pallet_no="P-LEG"
    )
    assert len(target["buckets"]) == 1
    assert target["buckets"][0]["material_spec"] is None

    registered = drawing._register(
        client,
        auth_headers,
        opened["session"]["session_id"],
        drawing._pallet_payload(
            "P-LEG",
            "1",
            ship="H-B157-LEG",
            material_spec=None,
            location="LOC-LEG",
        ),
    )
    assert registered.status_code == 201, registered.get_json()
    objects = client.get(
        OBJECTS_URL, query_string={"warehouse_id": 1}, headers=auth_headers
    ).get_json()
    object_id = objects["objects"][0]["object_id"]
    detail = client.get(
        f"{OBJECTS_URL}/{object_id}", headers=auth_headers
    ).get_json()
    assert len(detail["items"]) == 1
    assert detail["items"][0]["pallet_description"] is None
    assert detail["specifications"][0]["material_spec"] is None


def test_bad_row_and_duplicate_file_still_reject_the_whole_import(
    client, auth_headers
):
    bad_content = drawing._xlsx(
        [
            _row(
                送货单号="DN-B157-BAD",
                ship_no="H-B157-BAD",
                托盘号="P-BAD",
                托盘描述="描述-B",
                图号="D-B157-BAD",
                物资名称="合法物资",
                到货数量=1,
            ),
            _row(
                送货单号="DN-B157-BAD",
                ship_no="H-B157-BAD",
                托盘号="P-BAD",
                托盘描述="描述-C",
                图号="D-B157-BAD-C",
                物资名称=None,
                到货数量=2,
            ),
        ]
    )
    rejected = _post_xlsx(client, auth_headers, bad_content, filename="B157-bad.xlsx")
    assert rejected.status_code == 422, rejected.get_json()
    rejected_body = rejected.get_json()
    assert rejected_body["error"] == "prewarehouse_import_rejected"
    assert any(
        item["code"] == "MISSING_ITEM_NAME"
        for item in rejected_body["diagnostics"]
    )
    assert drawing._count("shipyard_prewarehouse_imports") == 0
    assert drawing._count("shipyard_prewarehouse_pallet_groups") == 0
    assert drawing._count("shipyard_prewarehouse_items") == 0

    valid_content = drawing._xlsx(
        [
            _row(
                送货单号="DN-B157-DUP",
                ship_no="H-B157-DUP",
                托盘号="P-DUP",
                托盘描述="描述-B",
                图号="D-B157-DUP-B",
                物资名称="重复物资-B",
                到货数量=1,
            ),
            _row(
                送货单号="DN-B157-DUP",
                ship_no="H-B157-DUP",
                托盘号="P-DUP",
                托盘描述="描述-C",
                图号="D-B157-DUP-C",
                物资名称="重复物资-C",
                到货数量=2,
            ),
        ]
    )
    first = _post_xlsx(client, auth_headers, valid_content, filename="B157-dup.xlsx")
    assert first.status_code == 201, first.get_json()
    import_id = first.get_json()["import_id"]
    duplicate = _post_xlsx(
        client,
        auth_headers,
        valid_content,
        filename="B157-dup-renamed.xlsx",
    )
    assert duplicate.status_code == 409, duplicate.get_json()
    assert duplicate.get_json()["error"] == "duplicate_prewarehouse_import"
    assert duplicate.get_json()["import_id"] == import_id
    assert drawing._count("shipyard_prewarehouse_imports") == 1
    assert drawing._count("shipyard_prewarehouse_pallet_groups") == 1
    assert drawing._count("shipyard_prewarehouse_items") == 2

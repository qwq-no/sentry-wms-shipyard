"""B151: count registrations and legacy receipts in the shared in-stock read model."""

from __future__ import annotations

import uuid
from datetime import datetime, timezone
from decimal import Decimal

from tests.shipyard.test_prewarehouse_counting import (
    _close,
    _create_role_user,
    _import_rows,
    _open_ok,
    _payload_from_object,
    _register,
    _row as _count_row,
    _sql_all,
    _sql_exec,
    _sql_one,
)
from tests.shipyard.test_prewarehouse_in_stock import _group_id, _receive


OBJECTS_URL = "/api/shipyard/prewarehouse/in-stock-objects"
LOCATIONS_URL = "/api/shipyard/prewarehouse/in-stock-locations"


def _row(*, 工程号=None, **overrides):
    if 工程号 is not None:
        overrides["工程号（船号）"] = 工程号
    return _count_row(**overrides)


def _objects(client, headers, **query):
    query.setdefault("warehouse_id", 1)
    response = client.get(OBJECTS_URL, query_string=query, headers=headers)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _locations(client, headers, **query):
    query.setdefault("warehouse_id", 1)
    response = client.get(LOCATIONS_URL, query_string=query, headers=headers)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _detail(client, headers, object_id):
    return client.get(f"{OBJECTS_URL}/{object_id}", headers=headers)


def _session_object(opened, object_type="PALLET_GROUP"):
    matches = [o for o in opened["objects"] if o["object_type"] == object_type]
    assert len(matches) == 1, opened["objects"]
    return matches[0]


def _actuals_for(session_object, by_name):
    return [by_name[line["item_name"]] for line in session_object["lines"]]


def _count_line_ids(record_id):
    return {
        row[0]
        for row in _sql_all(
            "SELECT line_id::text FROM shipyard_prewarehouse_count_lines "
            "WHERE record_id = %s",
            (record_id,),
        )
    }


def _table_digest(table):
    row = _sql_one(
        "SELECT COUNT(*)::int, "
        "COALESCE(md5(string_agg(row_to_json(t)::text, '|' "
        "ORDER BY row_to_json(t)::text)), '') "
        f"FROM {table} t"
    )
    return int(row[0]), row[1]


def test_open_registration_is_immediately_in_stock_and_all_zero_stays_absent_after_close(
    client, auth_headers
):
    imported = _import_rows(
        client,
        auth_headers,
        [
            _row(
                工程号="H-151-OPEN",
                托盘号="P-151-OPEN",
                物资名称="到达物资-A",
                图号="D-151-A",
                到货数量=5,
                送货单号="DN-151-OPEN",
            ),
            _row(
                工程号="H-151-OPEN",
                托盘号="P-151-OPEN",
                物资名称="到达物资-B",
                图号="D-151-B",
                到货数量=5,
                送货单号="DN-151-OPEN",
            ),
            _row(
                工程号="H-151-OPEN",
                托盘号="P-151-ZERO",
                物资名称="全零物资-151",
                图号="D-151-ZERO",
                到货数量=5,
                送货单号="DN-151-OPEN",
            ),
        ],
        filename="B151-open.xlsx",
    )
    opened = _open_ok(client, auth_headers, "DN-151-OPEN")
    session_id = opened["session"]["session_id"]
    pallet = next(
        o for o in opened["objects"] if o["pallet_no"] == "P-151-OPEN"
    )
    zero_pallet = next(
        o for o in opened["objects"] if o["pallet_no"] == "P-151-ZERO"
    )
    assert _objects(client, auth_headers)["total"] == 0

    registered = _register(
        client,
        auth_headers,
        session_id,
        _payload_from_object(
            pallet,
            _actuals_for(pallet, {"到达物资-A": "3", "到达物资-B": "0"}),
            location="LOC-151-OPEN",
        ),
    )
    assert registered.status_code == 201, registered.get_json()
    record_id = next(
        o for o in registered.get_json()["objects"]
        if o["object_type"] == "PALLET_GROUP"
        and o["pallet_no"] == "P-151-OPEN"
    )["registration"]["record_id"]
    count_id = f"count:{record_id}"

    listed = _objects(client, auth_headers)
    assert listed["total"] == 1
    obj = listed["objects"][0]
    assert obj["source_kind"] == "COUNT"
    assert obj["object_type"] == "PALLET_GROUP"
    assert obj["object_id"] == count_id
    assert obj["group_id"] == pallet["object_id"]
    assert obj["pool_id"] is None
    assert obj["has_pallet"] is True
    assert obj["ship_no"] == "H-151-OPEN"
    assert obj["pallet_no"] == "P-151-OPEN"
    assert obj["item_name"] is None and obj["specification"] is None
    assert obj["actual_storage_location"] == "LOC-151-OPEN"
    assert obj["item_count"] == 1
    assert obj["item_names"] == ["到达物资-A"]
    assert obj["actual_quantity_total"] == "3.0000"
    assert obj["received_by"] == "admin"
    assert isinstance(obj["received_at"], str) and obj["received_at"]
    assert obj["import_ids"] == [imported["import_id"]]
    assert obj["sources"] == [
        {
            "import_id": imported["import_id"],
            "source_file_name": "B151-open.xlsx",
            "source_sheet_name": "交货明细",
        }
    ]
    assert obj["delivery_note_nos"] == ["DN-151-OPEN"]
    assert "import_id" not in obj and "source_file_name" not in obj

    detail_response = _detail(client, auth_headers, count_id)
    assert detail_response.status_code == 200, detail_response.get_json()
    detail = detail_response.get_json()
    assert set(detail) == {
        "object",
        "items",
        "receipt",
        "registration",
        "sources",
    }
    assert detail["object"] == obj
    assert detail["receipt"] is None
    assert detail["registration"]["record_id"] == record_id
    assert detail["registration"]["session_id"] == session_id
    assert detail["registration"]["delivery_note_no"] == "DN-151-OPEN"
    assert detail["registration"]["recorded_by"] == "admin"
    assert detail["registration"]["recorded_at"] == obj["received_at"]
    assert detail["registration"]["actual_storage_location"] == "LOC-151-OPEN"
    assert detail["sources"] == obj["sources"]
    assert len(detail["items"]) == 1
    item = detail["items"][0]
    expected_item_id = pallet["lines"][0]["line_id"]
    assert item["line_kind"] == "PALLET_ITEM"
    assert item["line_id"] in _count_line_ids(record_id)
    assert item["item_id"] == expected_item_id
    assert item["group_id"] == pallet["object_id"]
    assert item["pool_id"] is None and item["pool_line_id"] is None
    assert item["import_id"] == imported["import_id"]
    assert item["source_file_name"] == "B151-open.xlsx"
    assert item["source_sheet_name"] == "交货明细"
    assert item["drawing_no"] == "D-151-A"
    assert item["item_name"] == "到达物资-A"
    assert item["actual_quantity"] == "3.0000"
    assert item["delivery_note_no"] == "DN-151-OPEN"
    assert item["po_no"] == "PO-B148"
    assert item["supplier"] == "供应商-B148"
    assert item["receipt_date"] == "2026-12-25"
    assert item["remark"] == "备注-B148"

    zero_registration = _register(
        client,
        auth_headers,
        session_id,
        _payload_from_object(zero_pallet, ["0"], location="LOC-151-ZERO"),
    )
    assert zero_registration.status_code == 201, zero_registration.get_json()
    assert _objects(client, auth_headers)["total"] == 1

    closed = _close(client, auth_headers, session_id)
    assert closed.status_code == 200, closed.get_json()
    after_close = _objects(client, auth_headers)
    assert after_close == listed
    assert _detail(client, auth_headers, count_id).get_json() == detail


def test_pool_registration_uses_real_pool_identity_multiple_sources_and_only_counts_this_note(
    client, auth_headers
):
    first = _import_rows(
        client,
        auth_headers,
        [
            _row(
                工程号="H-池-B151",
                托盘号="/",
                托盘描述="规格-池-B151",
                物资名称="池中物资-B151",
                图号="D-池-第一",
                到货数量=5,
                送货单号="DN-池-B151",
            )
        ],
        filename="B151-pool-1.xlsx",
    )
    second = _import_rows(
        client,
        auth_headers,
        [
            _row(
                工程号="H-池-B151",
                托盘号="/",
                托盘描述="规格-池-B151",
                物资名称="池中物资-B151",
                图号="D-池-第二",
                到货数量=7,
                送货单号="DN-池-B151",
            )
        ],
        filename="B151-pool-2.xlsx",
    )
    third = _import_rows(
        client,
        auth_headers,
        [
            _row(
                工程号="H-池-B151",
                托盘号="/",
                托盘描述="规格-池-B151",
                物资名称="池中物资-B151",
                图号="D-池-未登记",
                到货数量=9,
                送货单号="DN-其他-B151",
            )
        ],
        filename="B151-pool-3.xlsx",
    )
    opened = _open_ok(client, auth_headers, "DN-池-B151")
    pool = _session_object(opened, "POOL")
    assert pool["item_count"] == 2

    registered = _register(
        client,
        auth_headers,
        opened["session"]["session_id"],
        _payload_from_object(
            pool,
            [
                "3" if line["drawing_no"] == "D-池-第一" else "4"
                for line in pool["lines"]
            ],
            location="POOL-LOC-151",
        ),
    )
    assert registered.status_code == 201, registered.get_json()
    record_id = next(
        o for o in registered.get_json()["objects"] if o["object_type"] == "POOL"
    )["registration"]["record_id"]
    count_id = f"count:{record_id}"

    listed = _objects(client, auth_headers)
    assert listed["total"] == 1
    obj = listed["objects"][0]
    assert obj["source_kind"] == "COUNT"
    assert obj["object_type"] == "POOL"
    assert obj["object_id"] == count_id
    assert obj["group_id"] is None
    assert obj["pool_id"] == pool["object_id"]
    assert obj["has_pallet"] is False
    assert obj["pallet_no"] is None
    assert obj["item_name"] == "池中物资-B151"
    assert obj["specification"] == "规格-池-B151"
    assert obj["actual_storage_location"] == "POOL-LOC-151"
    assert obj["item_count"] == 2
    assert obj["item_names"] == ["池中物资-B151"]
    assert obj["actual_quantity_total"] == "7.0000"
    assert obj["import_ids"] == [s["import_id"] for s in obj["sources"]]
    assert {s["import_id"] for s in obj["sources"]} == {
        first["import_id"],
        second["import_id"],
    }
    assert {s["source_file_name"] for s in obj["sources"]} == {
        "B151-pool-1.xlsx",
        "B151-pool-2.xlsx",
    }
    assert obj["delivery_note_nos"] == ["DN-池-B151"]
    assert "import_id" not in obj and "source_file_name" not in obj
    assert _objects(client, auth_headers)["objects"][0] == obj

    detail = _detail(client, auth_headers, count_id)
    assert detail.status_code == 200, detail.get_json()
    body = detail.get_json()
    assert body["object"] == obj
    assert body["receipt"] is None
    assert body["registration"]["delivery_note_no"] == "DN-池-B151"
    assert body["registration"]["actual_storage_location"] == "POOL-LOC-151"
    assert body["sources"] == obj["sources"]
    assert len(body["items"]) == 2
    expected_pool_lines = {line["line_id"] for line in pool["lines"]}
    assert {item["pool_line_id"] for item in body["items"]} == expected_pool_lines
    assert {item["line_id"] for item in body["items"]} == _count_line_ids(record_id)
    for item in body["items"]:
        assert item["line_kind"] == "POOL_LINE"
        assert item["pool_id"] == pool["object_id"]
        assert item["group_id"] is None and item["item_id"] is None
        assert item["specification"] == "规格-池-B151"
        assert item["item_name"] == "池中物资-B151"
        assert item["unit"] == "件"
        assert item["delivery_note_no"] == "DN-池-B151"
    assert sorted(item["drawing_no"] for item in body["items"]) == [
        "D-池-第一",
        "D-池-第二",
    ]
    assert {
        item["drawing_no"]: item["actual_quantity"] for item in body["items"]
    } == {
        "D-池-第一": "3.0000",
        "D-池-第二": "4.0000",
    }

    assert _objects(client, auth_headers, has_pallet="false")["total"] == 1
    assert _objects(client, auth_headers, has_pallet="true")["total"] == 0
    for import_id in (first["import_id"], second["import_id"]):
        assert _objects(client, auth_headers, import_id=import_id)["total"] == 1
    assert _objects(client, auth_headers, import_id=third["import_id"])["total"] == 0
    assert _objects(
        client, auth_headers, delivery_note_no="DN-池-B151"
    )["total"] == 1
    assert _objects(
        client, auth_headers, delivery_note_no="DN-其他-B151"
    )["total"] == 0
    for literal in ("D-池-第一", "D-池-第二", "池中物资", "规格-池-B151"):
        assert _objects(client, auth_headers, q=literal)["total"] == 1
    assert _objects(client, auth_headers, q="D-池-未登记")["total"] == 0

    located = _locations(client, auth_headers)
    assert located == {
        "warehouse_id": 1,
        "locations": [
            {
                "actual_storage_location": "POOL-LOC-151",
                "object_count": 1,
                "item_count": 2,
                "actual_quantity_total": "7.0000",
            }
        ],
        "total": 1,
    }


def test_same_pallet_two_delivery_notes_are_separate_objects_and_details(
    client, auth_headers
):
    imported = _import_rows(
        client,
        auth_headers,
        [
            _row(
                工程号="H-多单-B151",
                托盘号="P-多单-B151",
                物资名称="A单物资-B151",
                图号="D-多单-A",
                到货数量=4,
                送货单号="DN-多单-A",
            ),
            _row(
                工程号="H-多单-B151",
                托盘号="P-多单-B151",
                物资名称="B单物资-B151",
                图号="D-多单-B",
                到货数量=6,
                送货单号="DN-多单-B",
            ),
        ],
        filename="B151-multi-note.xlsx",
    )
    opened_a = _open_ok(client, auth_headers, "DN-多单-A")
    opened_b = _open_ok(client, auth_headers, "DN-多单-B")
    pallet_a = _session_object(opened_a)
    pallet_b = _session_object(opened_b)
    assert [line["item_name"] for line in pallet_a["lines"]] == ["A单物资-B151"]
    assert [line["item_name"] for line in pallet_b["lines"]] == ["B单物资-B151"]

    reg_a = _register(
        client,
        auth_headers,
        opened_a["session"]["session_id"],
        _payload_from_object(pallet_a, ["2.5"], location="多单库位-A"),
    )
    reg_b = _register(
        client,
        auth_headers,
        opened_b["session"]["session_id"],
        _payload_from_object(pallet_b, ["4"], location="多单库位-B"),
    )
    assert reg_a.status_code == reg_b.status_code == 201
    record_a = _session_object(reg_a.get_json())["registration"]["record_id"]
    record_b = _session_object(reg_b.get_json())["registration"]["record_id"]
    id_a, id_b = f"count:{record_a}", f"count:{record_b}"
    assert id_a != id_b

    listed = _objects(client, auth_headers)
    assert listed["total"] == 2
    by_id = {obj["object_id"]: obj for obj in listed["objects"]}
    assert set(by_id) == {id_a, id_b}
    obj_a, obj_b = by_id[id_a], by_id[id_b]
    assert obj_a["group_id"] == obj_b["group_id"] == pallet_a["object_id"]
    assert obj_a["pallet_no"] == obj_b["pallet_no"] == "P-多单-B151"
    assert obj_a["actual_storage_location"] == "多单库位-A"
    assert obj_b["actual_storage_location"] == "多单库位-B"
    assert obj_a["actual_quantity_total"] == "2.5000"
    assert obj_b["actual_quantity_total"] == "4.0000"
    assert obj_a["item_count"] == obj_b["item_count"] == 1
    assert obj_a["item_names"] == ["A单物资-B151"]
    assert obj_b["item_names"] == ["B单物资-B151"]
    assert obj_a["delivery_note_nos"] == ["DN-多单-A"]
    assert obj_b["delivery_note_nos"] == ["DN-多单-B"]
    assert obj_a["import_ids"] == obj_b["import_ids"] == [imported["import_id"]]
    assert obj_a["received_at"] != obj_b["received_at"]

    detail_a = _detail(client, auth_headers, id_a).get_json()
    detail_b = _detail(client, auth_headers, id_b).get_json()
    assert detail_a["registration"]["delivery_note_no"] == "DN-多单-A"
    assert detail_b["registration"]["delivery_note_no"] == "DN-多单-B"
    assert [item["item_name"] for item in detail_a["items"]] == ["A单物资-B151"]
    assert [item["item_name"] for item in detail_b["items"]] == ["B单物资-B151"]
    assert [item["drawing_no"] for item in detail_a["items"]] == ["D-多单-A"]
    assert [item["drawing_no"] for item in detail_b["items"]] == ["D-多单-B"]
    assert [item["item_id"] for item in detail_a["items"]] == [
        pallet_a["lines"][0]["line_id"]
    ]
    assert [item["item_id"] for item in detail_b["items"]] == [
        pallet_b["lines"][0]["line_id"]
    ]
    assert detail_a["object"]["actual_storage_location"] == "多单库位-A"
    assert detail_b["object"]["actual_storage_location"] == "多单库位-B"

    assert _objects(client, auth_headers, q="D-多单-A")["objects"] == [obj_a]
    assert _objects(client, auth_headers, q="D-多单-B")["objects"] == [obj_b]
    assert _objects(client, auth_headers, q="P-多单-B151")["total"] == 2
    assert _objects(
        client, auth_headers, delivery_note_no="DN-多单-A"
    )["objects"] == [obj_a]
    assert _objects(
        client, auth_headers, delivery_note_no="DN-多单-B"
    )["objects"] == [obj_b]


def test_count_lines_replace_legacy_rows_and_zero_shields_only_the_covered_line(
    client, auth_headers
):
    imported = _import_rows(
        client,
        auth_headers,
        [
            _row(
                工程号="H-新旧-B151",
                托盘号="P-新旧-B151",
                物资名称="新值物资-B151",
                图号="D-新旧-A",
                到货数量=10,
                送货单号="DN-MIX-151",
            ),
            _row(
                工程号="H-新旧-B151",
                托盘号="P-新旧-B151",
                物资名称="清零物资-B151",
                图号="D-新旧-B",
                到货数量=10,
                送货单号="DN-MIX-151",
            ),
            _row(
                工程号="H-新旧-B151",
                托盘号="P-新旧-B151",
                物资名称="旧值保留物资-B151",
                图号="D-新旧-C",
                到货数量=10,
                送货单号="DN-OLD-ONLY-151",
            ),
            _row(
                工程号="H-新旧-B151",
                托盘号="P-新旧-B151",
                物资名称="旧值清零物资-B151",
                图号="D-新旧-D",
                到货数量=10,
                送货单号="DN-MIX-151",
            ),
        ],
        filename="B151-mixed-source.xlsx",
    )
    group_id = _group_id(client, auth_headers, "P-新旧-B151")
    _receive(
        client,
        auth_headers,
        group_id,
        ["2", "3", "4", "1"],
        location="OLD-LOC-151",
    )
    before = _objects(client, auth_headers)
    assert before["total"] == 1
    legacy_before = before["objects"][0]
    assert legacy_before["source_kind"] == "LEGACY_RECEIPT"
    assert legacy_before["object_id"] == group_id
    assert legacy_before["item_count"] == 4
    assert legacy_before["actual_quantity_total"] == "10.0000"
    assert legacy_before["import_ids"] == [imported["import_id"]]
    assert legacy_before["delivery_note_nos"] == [
        "DN-MIX-151",
        "DN-OLD-ONLY-151",
    ]
    before_detail = _detail(client, auth_headers, group_id).get_json()
    assert before_detail["registration"] is None
    assert before_detail["receipt"]["receipt_id"]
    assert before_detail["sources"] == legacy_before["sources"]
    assert before_detail["source"]["import_id"] == imported["import_id"]

    opened = _open_ok(client, auth_headers, "DN-MIX-151")
    pallet = _session_object(opened)
    assert {line["item_name"] for line in pallet["lines"]} == {
        "新值物资-B151",
        "清零物资-B151",
        "旧值清零物资-B151",
    }
    registered = _register(
        client,
        auth_headers,
        opened["session"]["session_id"],
        _payload_from_object(
            pallet,
            _actuals_for(
                pallet,
                {
                    "新值物资-B151": "5",
                    "清零物资-B151": "0",
                    "旧值清零物资-B151": "0",
                },
            ),
            location="NEW-LOC-151",
        ),
    )
    assert registered.status_code == 201, registered.get_json()
    record_id = _session_object(registered.get_json())["registration"]["record_id"]
    count_id = f"count:{record_id}"

    after = _objects(client, auth_headers)
    assert after["total"] == 2
    by_id = {obj["object_id"]: obj for obj in after["objects"]}
    assert set(by_id) == {count_id, group_id}
    count_obj = by_id[count_id]
    legacy_after = by_id[group_id]
    assert count_obj["source_kind"] == "COUNT"
    assert count_obj["actual_storage_location"] == "NEW-LOC-151"
    assert count_obj["item_count"] == 1
    assert count_obj["item_names"] == ["新值物资-B151"]
    assert count_obj["actual_quantity_total"] == "5.0000"
    assert count_obj["delivery_note_nos"] == ["DN-MIX-151"]
    assert count_obj["import_ids"] == [imported["import_id"]]
    assert count_obj["sources"] == legacy_before["sources"]

    assert legacy_after["source_kind"] == "LEGACY_RECEIPT"
    assert legacy_after["actual_storage_location"] == "OLD-LOC-151"
    assert legacy_after["item_count"] == 1
    assert legacy_after["item_names"] == ["旧值保留物资-B151"]
    assert legacy_after["actual_quantity_total"] == "4.0000"
    assert legacy_after["delivery_note_nos"] == ["DN-OLD-ONLY-151"]
    assert legacy_after["import_id"] == imported["import_id"]
    assert legacy_after["import_ids"] == [imported["import_id"]]
    assert legacy_after["sources"] == legacy_before["sources"]

    count_detail = _detail(client, auth_headers, count_id).get_json()
    assert count_detail["object"] == count_obj
    assert count_detail["receipt"] is None
    assert count_detail["registration"]["record_id"] == record_id
    assert [item["item_name"] for item in count_detail["items"]] == [
        "新值物资-B151"
    ]
    assert count_detail["items"][0]["actual_quantity"] == "5.0000"
    assert count_detail["items"][0]["line_id"] in _count_line_ids(record_id)
    legacy_detail = _detail(client, auth_headers, group_id).get_json()
    assert legacy_detail["object"] == legacy_after
    assert legacy_detail["receipt"]["receipt_id"] == before_detail["receipt"]["receipt_id"]
    assert legacy_detail["registration"] is None
    assert [item["item_name"] for item in legacy_detail["items"]] == [
        "旧值保留物资-B151"
    ]
    assert legacy_detail["items"][0]["actual_quantity"] == "4.0000"
    assert legacy_detail["items"][0]["line_id"] == legacy_detail["items"][0]["item_id"]
    assert legacy_detail["source"]["import_id"] == imported["import_id"]

    assert _objects(client, auth_headers, q="清零物资-B151")["total"] == 0
    assert _objects(client, auth_headers, q="新值物资-B151")["objects"] == [count_obj]
    assert _objects(client, auth_headers, q="旧值保留物资-B151")["objects"] == [
        legacy_after
    ]
    assert _objects(
        client, auth_headers, delivery_note_no="DN-MIX-151"
    )["objects"] == [count_obj]
    assert _objects(
        client, auth_headers, delivery_note_no="DN-OLD-ONLY-151"
    )["objects"] == [legacy_after]

    closed = _close(client, auth_headers, opened["session"]["session_id"])
    assert closed.status_code == 200, closed.get_json()
    assert _objects(client, auth_headers) == after


def test_mixed_count_and_legacy_locations_reconcile_and_paginate_stably(
    client, auth_headers
):
    _import_rows(
        client,
        auth_headers,
        [
            _row(
                工程号="H-对账-B151",
                托盘号="P-对账旧-B151",
                物资名称="旧对账物资-B151",
                图号="D-对账-旧",
                到货数量=5,
                送货单号="DN-对账-旧",
            )
        ],
        filename="B151-reconcile-legacy.xlsx",
    )
    legacy_id = _group_id(client, auth_headers, "P-对账旧-B151")
    _receive(
        client,
        auth_headers,
        legacy_id,
        ["2"],
        location="TEMP-TO-NULL-151",
    )

    _import_rows(
        client,
        auth_headers,
        [
            _row(
                工程号="H-对账-B151",
                托盘号="P-对账托-B151",
                物资名称="托盘对账物资-B151",
                图号="D-对账-托",
                到货数量=5,
                送货单号="DN-对账-托",
            )
        ],
        filename="B151-reconcile-pallet.xlsx",
    )
    opened_pallet = _open_ok(client, auth_headers, "DN-对账-托")
    pallet = _session_object(opened_pallet)
    reg_pallet = _register(
        client,
        auth_headers,
        opened_pallet["session"]["session_id"],
        _payload_from_object(pallet, ["3"], location="LOC-对账-A"),
    )
    assert reg_pallet.status_code == 201, reg_pallet.get_json()
    pallet_record_id = _session_object(reg_pallet.get_json())["registration"]["record_id"]

    _import_rows(
        client,
        auth_headers,
        [
            _row(
                工程号="H-对账-B151",
                托盘号="/",
                托盘描述="规格-对账-池",
                物资名称="对账池物资-B151",
                图号="D-对账-池",
                到货数量=5,
                送货单号="DN-对账-池",
            )
        ],
        filename="B151-reconcile-pool.xlsx",
    )
    opened_pool = _open_ok(client, auth_headers, "DN-对账-池")
    pool = _session_object(opened_pool, "POOL")
    reg_pool = _register(
        client,
        auth_headers,
        opened_pool["session"]["session_id"],
        _payload_from_object(pool, ["4.5"], location="LOC-对账-池"),
    )
    assert reg_pool.status_code == 201, reg_pool.get_json()
    pool_record_id = _session_object(reg_pool.get_json(), "POOL")[
        "registration"
    ]["record_id"]

    legacy_time = datetime(2026, 12, 25, 8, 0, tzinfo=timezone.utc)
    pallet_time = datetime(2026, 12, 25, 9, 0, tzinfo=timezone.utc)
    pool_time = datetime(2026, 12, 25, 10, 0, tzinfo=timezone.utc)
    _sql_exec(
        "UPDATE shipyard_prewarehouse_receipts "
        "SET received_at = %s, actual_storage_location = NULL WHERE group_id = %s",
        (legacy_time, legacy_id),
    )
    _sql_exec(
        "UPDATE shipyard_prewarehouse_count_records SET recorded_at = %s "
        "WHERE record_id = %s",
        (pallet_time, pallet_record_id),
    )
    _sql_exec(
        "UPDATE shipyard_prewarehouse_count_records SET recorded_at = %s "
        "WHERE record_id = %s",
        (pool_time, pool_record_id),
    )

    pallet_object_id = f"count:{pallet_record_id}"
    pool_object_id = f"count:{pool_record_id}"
    expected_ids = [pool_object_id, pallet_object_id, legacy_id]
    first = _objects(client, auth_headers, limit=2, offset=0)
    second = _objects(client, auth_headers, limit=2, offset=2)
    again = _objects(client, auth_headers, limit=2, offset=0)
    beyond = _objects(client, auth_headers, limit=2, offset=3)
    every = _objects(client, auth_headers, limit=200, offset=0)
    assert first["total"] == second["total"] == every["total"] == 3
    assert first["objects"] == again["objects"]
    combined = first["objects"] + second["objects"]
    assert [obj["object_id"] for obj in combined] == expected_ids
    assert [obj["object_id"] for obj in every["objects"]] == expected_ids
    assert len({obj["object_id"] for obj in combined}) == 3
    assert [obj["source_kind"] for obj in combined] == [
        "COUNT",
        "COUNT",
        "LEGACY_RECEIPT",
    ]
    assert beyond["objects"] == [] and beyond["total"] == 3

    located = _locations(client, auth_headers)
    by_location = {
        bucket["actual_storage_location"]: bucket
        for bucket in located["locations"]
    }
    assert set(by_location) == {"LOC-对账-A", "LOC-对账-池", None}
    assert by_location["LOC-对账-A"] == {
        "actual_storage_location": "LOC-对账-A",
        "object_count": 1,
        "item_count": 1,
        "actual_quantity_total": "3.0000",
    }
    assert by_location["LOC-对账-池"] == {
        "actual_storage_location": "LOC-对账-池",
        "object_count": 1,
        "item_count": 1,
        "actual_quantity_total": "4.5000",
    }
    assert by_location[None] == {
        "actual_storage_location": None,
        "object_count": 1,
        "item_count": 1,
        "actual_quantity_total": "2.0000",
    }
    assert located["locations"][-1]["actual_storage_location"] is None
    assert sum(b["object_count"] for b in located["locations"]) == every["total"]
    assert sum(b["item_count"] for b in located["locations"]) == sum(
        obj["item_count"] for obj in every["objects"]
    )
    assert sum(
        Decimal(b["actual_quantity_total"]) for b in located["locations"]
    ) == sum(Decimal(obj["actual_quantity_total"]) for obj in every["objects"])

    missing = _objects(client, auth_headers, location_missing="true")
    assert [obj["object_id"] for obj in missing["objects"]] == [legacy_id]
    recorded = _objects(
        client,
        auth_headers,
        actual_storage_location=["LOC-对账-A", "LOC-对账-池"],
        location_missing="false",
    )
    assert [obj["object_id"] for obj in recorded["objects"]] == [
        pool_object_id,
        pallet_object_id,
    ]
    assert _objects(
        client, auth_headers, location_missing="false"
    )["total"] == 3
    no_pallet = _objects(client, auth_headers, has_pallet="false")
    assert [obj["object_id"] for obj in no_pallet["objects"]] == [pool_object_id]
    with_pallet = _objects(client, auth_headers, has_pallet="true")
    assert [obj["object_id"] for obj in with_pallet["objects"]] == [
        pallet_object_id,
        legacy_id,
    ]


def test_count_detail_permissions_and_all_in_stock_reads_have_no_side_effects(
    client, auth_headers, app
):
    _import_rows(
        client,
        auth_headers,
        [
            _row(
                工程号="H-权限-B151",
                托盘号="P-权限-B151",
                物资名称="权限物资-B151",
                图号="D-权限-B151",
                到货数量=5,
                送货单号="DN-权限-B151",
            )
        ],
        filename="B151-permission-w1.xlsx",
    )
    opened = _open_ok(client, auth_headers, "DN-权限-B151")
    pallet = _session_object(opened)
    registered = _register(
        client,
        auth_headers,
        opened["session"]["session_id"],
        _payload_from_object(pallet, ["2"], location="LOC-权限-B151"),
    )
    assert registered.status_code == 201, registered.get_json()
    record_id = _session_object(registered.get_json())["registration"]["record_id"]
    count_id = f"count:{record_id}"

    _import_rows(
        client,
        auth_headers,
        [
            _row(
                工程号="H-权限-W2-B151",
                托盘号="P-权限-W2-B151",
                物资名称="外仓物资-B151",
                图号="D-权限-W2",
                到货数量=5,
                送货单号="DN-权限-W2",
            )
        ],
        filename="B151-permission-w2.xlsx",
        warehouse_id=2,
    )
    opened_w2 = _open_ok(client, auth_headers, "DN-权限-W2", warehouse_id=2)
    pallet_w2 = _session_object(opened_w2)
    registered_w2 = _register(
        client,
        auth_headers,
        opened_w2["session"]["session_id"],
        _payload_from_object(pallet_w2, ["3"], location="LOC-权限-W2"),
    )
    assert registered_w2.status_code == 201, registered_w2.get_json()
    record_w2 = _session_object(registered_w2.get_json())["registration"][
        "record_id"
    ]
    foreign_count_id = f"count:{record_w2}"

    scoped = _create_role_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    no_page = _create_role_user(
        client,
        auth_headers,
        role="USER",
        page_keys=[],
        warehouse_ids=[1],
    )
    anonymous = app.test_client()
    assert anonymous.get(f"{OBJECTS_URL}/{count_id}").status_code == 401
    assert (
        client.get(f"{OBJECTS_URL}/{count_id}", headers=no_page).status_code
        == 403
    )
    own_list = client.get(
        OBJECTS_URL, query_string={"warehouse_id": 1}, headers=scoped
    )
    assert own_list.status_code == 200
    assert [obj["object_id"] for obj in own_list.get_json()["objects"]] == [
        count_id
    ]
    own_detail = client.get(f"{OBJECTS_URL}/{count_id}", headers=scoped)
    assert own_detail.status_code == 200, own_detail.get_json()
    assert own_detail.get_json()["object"]["object_id"] == count_id
    assert (
        client.get(
            OBJECTS_URL, query_string={"warehouse_id": 2}, headers=scoped
        ).status_code
        == 403
    )
    for denied_id in (
        foreign_count_id,
        f"count:{uuid.uuid4()}",
        "count:not-a-uuid",
        str(uuid.uuid4()),
        "not-a-uuid",
    ):
        denied = client.get(f"{OBJECTS_URL}/{denied_id}", headers=scoped)
        assert denied.status_code == 403, (denied_id, denied.get_json())
        assert denied.get_json() == {
            "error": "Access denied for this warehouse"
        }
    for unknown_id in (
        f"count:{uuid.uuid4()}",
        "count:not-a-uuid",
        "not-a-uuid",
    ):
        unknown = client.get(f"{OBJECTS_URL}/{unknown_id}", headers=auth_headers)
        assert unknown.status_code == 404, (unknown_id, unknown.get_json())
        assert unknown.get_json()["error"] == "prewarehouse_pallet_not_found"
    assert client.get(
        f"{OBJECTS_URL}/{foreign_count_id}", headers=auth_headers
    ).status_code == 200

    tables = (
        "shipyard_prewarehouse_imports",
        "shipyard_prewarehouse_pallet_groups",
        "shipyard_prewarehouse_items",
        "shipyard_prewarehouse_receipts",
        "shipyard_prewarehouse_pools",
        "shipyard_prewarehouse_pool_lines",
        "shipyard_prewarehouse_exceptions",
        "shipyard_prewarehouse_count_sessions",
        "shipyard_prewarehouse_count_records",
        "shipyard_prewarehouse_count_lines",
    )
    before = {table: _table_digest(table) for table in tables}
    _objects(client, auth_headers, limit=200)
    _locations(client, auth_headers, has_pallet="false")
    _detail(client, auth_headers, count_id)
    _detail(client, auth_headers, foreign_count_id)
    _detail(client, scoped, count_id)
    _objects(client, auth_headers, q="权限物资", delivery_note_no="DN-权限-B151")
    after = {table: _table_digest(table) for table in tables}
    assert after == before

"""B153: drawing-count registrations as the live in-stock read model."""

from __future__ import annotations

import uuid
from decimal import Decimal

from tests.shipyard import test_prewarehouse_counting as legacy_counting
from tests.shipyard import test_prewarehouse_drawing_counting as drawing
from tests.shipyard.test_prewarehouse_in_stock import _group_id, _receive


OBJECTS_URL = "/api/shipyard/prewarehouse/in-stock-objects"
LOCATIONS_URL = "/api/shipyard/prewarehouse/in-stock-locations"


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


def _by_drawing(objects, drawing_no):
    matches = [obj for obj in objects if obj["drawing_no"] == drawing_no]
    assert len(matches) == 1, objects
    return matches[0]


def _by_ship_drawing(objects, ship_no, drawing_no):
    matches = [
        obj
        for obj in objects
        if obj["ship_no"] == ship_no and obj["drawing_no"] == drawing_no
    ]
    assert len(matches) == 1, objects
    return matches[0]


def _table_digest(table):
    row = drawing._sql_one(
        "SELECT COUNT(*)::int, "
        "COALESCE(md5(string_agg(row_to_json(t)::text, '|' "
        "ORDER BY row_to_json(t)::text)), '') "
        f"FROM {table} t"  # noqa: S608
    )
    return int(row[0]), row[1]


def _all_table_digests():
    return {
        table: _table_digest(table)
        for table in (
            "shipyard_prewarehouse_drawing_count_sessions",
            "shipyard_prewarehouse_drawing_count_records",
            "shipyard_prewarehouse_drawing_count_lines",
            "shipyard_prewarehouse_count_sessions",
            "shipyard_prewarehouse_count_records",
            "shipyard_prewarehouse_count_lines",
            "shipyard_prewarehouse_items",
            "shipyard_prewarehouse_receipts",
            "shipyard_prewarehouse_exceptions",
            "shipyard_prewarehouse_pallet_groups",
            "shipyard_prewarehouse_pools",
            "shipyard_prewarehouse_pool_lines",
            "inventory",
        )
    }


def test_open_drawing_and_manual_groups_enter_stock_whole_immediately(client, auth_headers):
    rows = drawing._group_rows("DN-153-A")
    rows.append(
        drawing._row(
            送货单号="DN-153-A",
            ship_no="H-A",
            托盘号="P-ZERO-A3",
            图号="D-ZERO-153",
            物资名称="零物资-153",
            到货数量=1,
        )
    )
    rows.append(
        drawing._row(
            送货单号="DN-153-B",
            ship_no="H-A",
            托盘号="P-OTHER-153",
            图号="D-11",
            物资名称="跨单物资",
            到货数量=9,
        )
    )
    imported = drawing._import_rows(
        client, auth_headers, rows, filename="B153-main.xlsx"
    )
    opened = drawing._open_ok(client, auth_headers, "DN-153-A")
    session_id = opened["session"]["session_id"]
    drawing_group = drawing._group(opened, "DRAWING", "H-A", drawing_no="D-11")
    manual_group = drawing._group(opened, "MANUAL", "H-A", item_name="人工物")
    zero_group = drawing._group(
        opened, "DRAWING", "H-A", drawing_no="D-ZERO-153"
    )
    assert drawing_group["line_count"] == 4
    assert manual_group["line_count"] == 2
    assert _objects(client, auth_headers)["total"] == 0

    registered = drawing._register(
        client,
        auth_headers,
        session_id,
        drawing._drawing_payload(quantity="12.5", location="LOC-153-A"),
    )
    assert registered.status_code == 201, registered.get_json()
    registration = registered.get_json()["registration"]
    object_id = f"drawing:{registration['record_id']}"

    listed = _objects(client, auth_headers)
    assert listed["total"] == 1
    obj = listed["objects"][0]
    assert obj["source_kind"] == "DRAWING_COUNT"
    assert obj["object_type"] == "DRAWING_GROUP"
    assert obj["object_id"] == object_id
    assert obj["group_id"] is None and obj["pool_id"] is None
    assert obj["has_pallet"] is True
    assert obj["ship_no"] == "H-A"
    assert obj["pallet_no"] is None
    assert obj["pallet_nos"] == ["P-A1", "P-A2"]
    assert obj["drawing_no"] == "D-11"
    assert obj["item_name"] is None
    assert obj["specification"] is None
    assert obj["actual_storage_location"] == "LOC-153-A"
    assert obj["item_count"] == 4
    assert obj["item_names"] == ["物资甲", "物资乙", "物资丙"]
    assert Decimal(obj["actual_quantity_total"]) == Decimal("12.5")
    assert obj["received_by"] == "admin"
    assert obj["received_at"] == registration["recorded_at"]
    assert obj["import_ids"] == [imported["import_id"]]
    assert obj["sources"] == [
        {
            "import_id": imported["import_id"],
            "source_file_name": "B153-main.xlsx",
            "source_sheet_name": "交货明细",
        }
    ]
    assert obj["delivery_note_nos"] == ["DN-153-A"]
    assert "import_id" not in obj

    detail_response = _detail(client, auth_headers, object_id)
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
    assert detail["registration"] == registration
    assert set(detail["registration"]) == {
        "record_id",
        "actual_quantity",
        "actual_storage_location",
        "recorded_by",
        "recorded_at",
        "label_photos",
    }
    assert detail["sources"] == obj["sources"]
    assert len(detail["items"]) == 4
    opened_lines = {line["line_id"]: line for line in drawing_group["lines"]}
    assert {item["line_id"] for item in detail["items"]} == set(opened_lines)
    assert {item["line_kind"] for item in detail["items"]} == {
        "PALLET_ITEM",
        "POOL_LINE",
    }
    for item in detail["items"]:
        source = opened_lines[item["line_id"]]
        assert item["source_kind"] == "DRAWING_COUNT"
        assert item["line_kind"] == source["line_kind"]
        assert item["group_id"] == source["pallet_group_id"]
        assert item["pallet_group_id"] == source["pallet_group_id"]
        assert item["pool_id"] == source["pool_id"]
        assert item["import_id"] == source["import_id"]
        assert item["source_row_no"] == source["source_row_no"]
        assert item["pallet_no"] == source["pallet_no"]
        assert item["pallet_description"] == source["pallet_description"]
        assert item["drawing_no"] == source["drawing_no"]
        assert item["item_name"] == source["item_name"]
        assert item["unit"] == source["unit"]
        assert item["listed_quantity"] == source["listed_quantity"]
        assert item["delivery_note_no"] == source["delivery_note_no"]
        assert item["source_file_name"] == "B153-main.xlsx"
        assert item["source_sheet_name"] == "交货明细"
        assert "actual_quantity" not in item
        assert not any(key.startswith("difference") for key in item)
        assert not any(key.startswith("inventory") for key in item)
    mixed = next(
        item for item in detail["items"] if item["pallet_description"] == "D3"
    )
    assert mixed["line_kind"] == "POOL_LINE"
    assert mixed["pallet_no"] is None and mixed["pallet_group_id"] is None
    assert mixed["pool_id"] is not None

    # A later import into the same group neither grows the frozen snapshot nor
    # creates a second in-stock object.
    drawing._import_rows(
        client,
        auth_headers,
        [
            drawing._row(
                送货单号="DN-153-A",
                ship_no="H-A",
                托盘号="P-A4",
                图号="D-11",
                物资名称="后到物资",
                到货数量=8,
            )
        ],
        filename="B153-later.xlsx",
    )
    unchanged = _objects(client, auth_headers)
    assert unchanged == listed
    assert _detail(client, auth_headers, object_id).get_json() == detail

    manual_response = drawing._register(
        client,
        auth_headers,
        session_id,
        drawing._manual_payload(quantity="10", location="LOC-153-M"),
    )
    assert manual_response.status_code == 201, manual_response.get_json()
    zero_response = drawing._register(
        client,
        auth_headers,
        session_id,
        drawing._drawing_payload(
            drawing="D-ZERO-153", quantity="0", location="LOC-153-ZERO"
        ),
    )
    assert zero_response.status_code == 201, zero_response.get_json()

    both = _objects(client, auth_headers)
    assert both["total"] == 2
    assert not any(
        obj["drawing_no"] == "D-ZERO-153" for obj in both["objects"]
    )
    manual_obj = next(
        item for item in both["objects"] if item["object_type"] == "MANUAL_GROUP"
    )
    assert manual_obj["source_kind"] == "DRAWING_COUNT"
    assert manual_obj["object_id"] == (
        f"drawing:{manual_response.get_json()['registration']['record_id']}"
    )
    assert manual_obj["drawing_no"] is None
    assert manual_obj["item_name"] == "人工物"
    assert manual_obj["has_pallet"] is True
    assert manual_obj["pallet_no"] == "P-M1"
    assert manual_obj["pallet_nos"] == ["P-M1"]
    assert manual_obj["item_names"] == ["人工物"]
    assert manual_obj["item_count"] == 2
    assert Decimal(manual_obj["actual_quantity_total"]) == Decimal("10")
    assert not any(
        item["drawing_no"] == "D-ZERO-153" for item in both["objects"]
    )

    closed = drawing._close(client, auth_headers, session_id)
    assert closed.status_code == 200, closed.get_json()
    assert _objects(client, auth_headers) == both
    assert _detail(client, auth_headers, object_id).get_json() == detail
    manual_detail = _detail(
        client, auth_headers, manual_obj["object_id"]
    ).get_json()
    assert all("actual_quantity" not in item for item in manual_detail["items"])
    assert all(
        item["drawing_no"] in (None, "/", "／")
        for item in manual_detail["items"]
    )


def test_same_drawing_never_merges_across_ship_or_delivery_note(client, auth_headers):
    drawing._import_rows(
        client,
        auth_headers,
        [
            drawing._row(
                送货单号="DN-153-S1",
                ship_no="H-S1",
                托盘号="P-S1",
                图号="D-SHARED",
                物资名称="共享一",
                到货数量=1,
            ),
            drawing._row(
                送货单号="DN-153-S1",
                ship_no="H-S2",
                托盘号="P-S2",
                图号="D-SHARED",
                物资名称="共享二",
                到货数量=2,
            ),
            drawing._row(
                送货单号="DN-153-S2",
                ship_no="H-S1",
                托盘号="P-S3",
                图号="D-SHARED",
                物资名称="共享三",
                到货数量=3,
            ),
        ],
        filename="B153-separate.xlsx",
    )
    s1 = drawing._open_ok(client, auth_headers, "DN-153-S1")
    s1_id = s1["session"]["session_id"]
    for ship, quantity, location in (
        ("H-S1", "11", "LOC-S1"),
        ("H-S2", "17", "LOC-S2"),
    ):
        response = drawing._register(
            client,
            auth_headers,
            s1_id,
            drawing._drawing_payload(
                ship=ship,
                drawing="D-SHARED",
                quantity=quantity,
                location=location,
            ),
        )
        assert response.status_code == 201, response.get_json()
    s2 = drawing._open_ok(client, auth_headers, "DN-153-S2")
    s2_register = drawing._register(
        client,
        auth_headers,
        s2["session"]["session_id"],
        drawing._drawing_payload(
            ship="H-S1",
            drawing="D-SHARED",
            quantity="23",
            location="LOC-S3",
        ),
    )
    assert s2_register.status_code == 201, s2_register.get_json()

    listed = _objects(client, auth_headers)
    assert listed["total"] == 3
    by_key = {
        (obj["ship_no"], obj["delivery_note_nos"][0]): obj
        for obj in listed["objects"]
    }
    assert set(by_key) == {
        ("H-S1", "DN-153-S1"),
        ("H-S2", "DN-153-S1"),
        ("H-S1", "DN-153-S2"),
    }
    for key, quantity, pallet in (
        (("H-S1", "DN-153-S1"), "11", "P-S1"),
        (("H-S2", "DN-153-S1"), "17", "P-S2"),
        (("H-S1", "DN-153-S2"), "23", "P-S3"),
    ):
        obj = by_key[key]
        assert obj["drawing_no"] == "D-SHARED"
        assert obj["pallet_no"] == pallet
        assert obj["pallet_nos"] == [pallet]
        assert Decimal(obj["actual_quantity_total"]) == Decimal(quantity)
        assert obj["item_count"] == 1
    assert len({obj["object_id"] for obj in listed["objects"]}) == 3

    closed = drawing._close(client, auth_headers, s1_id)
    assert closed.status_code == 200, closed.get_json()
    assert _objects(client, auth_headers) == listed
    assert _objects(client, auth_headers, delivery_note_no="DN-153-S2")[
        "total"
    ] == 1


def test_legacy_receipt_keeps_only_uncovered_positive_rows(client, auth_headers):
    drawing._import_rows(
        client,
        auth_headers,
        [
            drawing._row(
                送货单号="DN-153-LEG",
                ship_no="H-LEG",
                托盘号="P-LEG",
                托盘描述="LEG-DESC",
                图号="D-LEG-A",
                物资名称="被覆盖甲",
                到货数量=5,
            ),
            drawing._row(
                送货单号="DN-153-LEG",
                ship_no="H-LEG",
                托盘号="P-LEG",
                托盘描述="LEG-DESC",
                图号="D-LEG-B",
                物资名称="保留乙",
                到货数量=7,
            ),
            drawing._row(
                送货单号="DN-153-LEG",
                ship_no="H-LEG",
                托盘号="P-LEG",
                托盘描述="LEG-DESC",
                图号="D-LEG-C",
                物资名称="清零覆盖丙",
                到货数量=9,
            ),
        ],
        filename="B153-legacy-overlap.xlsx",
    )
    group_id = _group_id(client, auth_headers, "P-LEG")
    _receive(client, auth_headers, group_id, ["7", "7", "7"], location="LOC-LEG")
    session = drawing._open_ok(client, auth_headers, "DN-153-LEG")
    session_id = session["session"]["session_id"]
    before_registration = _all_table_digests()

    for drawing_no, quantity, location in (
        ("D-LEG-A", "3.5", "LOC-NEW-A"),
        ("D-LEG-C", "0", "LOC-NEW-C"),
    ):
        response = drawing._register(
            client,
            auth_headers,
            session_id,
            drawing._drawing_payload(
                ship="H-LEG",
                drawing=drawing_no,
                quantity=quantity,
                location=location,
            ),
        )
        assert response.status_code == 201, response.get_json()

    listed = _objects(client, auth_headers)
    assert listed["total"] == 2
    covered = _by_drawing(listed["objects"], "D-LEG-A")
    assert covered["source_kind"] == "DRAWING_COUNT"
    assert Decimal(covered["actual_quantity_total"]) == Decimal("3.5")
    assert not any(obj["drawing_no"] == "D-LEG-C" for obj in listed["objects"])
    legacy = next(
        obj for obj in listed["objects"] if obj["source_kind"] == "LEGACY_RECEIPT"
    )
    assert legacy["object_id"] == group_id
    assert legacy["group_id"] == group_id
    assert legacy["object_type"] == "PALLET_GROUP"
    assert legacy["has_pallet"] is True
    assert legacy["pallet_no"] == "P-LEG"
    assert legacy["pallet_nos"] == ["P-LEG"]
    assert legacy["item_count"] == 1
    assert legacy["item_names"] == ["保留乙"]
    assert Decimal(legacy["actual_quantity_total"]) == Decimal("7")
    legacy_detail = _detail(client, auth_headers, group_id).get_json()
    assert legacy_detail["object"] == legacy
    assert legacy_detail["receipt"]["receipt_id"]
    assert legacy_detail["receipt"]["actual_storage_location"] == "LOC-LEG"
    assert legacy_detail["registration"] is None
    assert len(legacy_detail["items"]) == 1
    assert legacy_detail["items"][0]["item_name"] == "保留乙"
    assert legacy_detail["items"][0]["actual_quantity"] == "7.0000"
    assert "snapshot_id" not in legacy_detail["items"][0]

    final_registration = drawing._register(
        client,
        auth_headers,
        session_id,
        drawing._drawing_payload(
            ship="H-LEG",
            drawing="D-LEG-B",
            quantity="4",
            location="LOC-NEW-B",
        ),
    )
    assert final_registration.status_code == 201, final_registration.get_json()
    after_all = _objects(client, auth_headers)
    assert after_all["total"] == 2
    assert {obj["drawing_no"] for obj in after_all["objects"]} == {
        "D-LEG-A",
        "D-LEG-B",
    }
    assert all(obj["source_kind"] == "DRAWING_COUNT" for obj in after_all["objects"])
    assert _detail(client, auth_headers, group_id).status_code == 404
    assert _sql_receipt_still_has_all_rows()
    # Registration wrote only the new B152 domain; original receipt facts remain.
    assert _table_digest("shipyard_prewarehouse_receipts") == before_registration[
        "shipyard_prewarehouse_receipts"
    ]
    assert _table_digest("shipyard_prewarehouse_items") == before_registration[
        "shipyard_prewarehouse_items"
    ]


def _sql_receipt_still_has_all_rows():
    row = drawing._sql_one(
        """
        SELECT COUNT(*)::int, COALESCE(SUM(actual_quantity), 0)::text
          FROM shipyard_prewarehouse_items
         WHERE actual_quantity > 0
        """
    )
    return int(row[0]) == 3 and Decimal(row[1]) == Decimal("21")


def test_old_119_count_lines_are_never_an_in_stock_source(client, auth_headers):
    drawing._import_rows(
        client,
        auth_headers,
        [
            drawing._row(
                送货单号="DN-153-OLD",
                ship_no="H-OLD",
                托盘号="P-OLD-153",
                图号="D-OLD-PALLET",
                物资名称="旧托盘物资",
                到货数量=5,
            ),
            drawing._row(
                送货单号="DN-153-OLD",
                ship_no="H-OLD",
                托盘号="/",
                托盘描述="旧池描述",
                图号="D-OLD-POOL",
                物资名称="旧货池物资",
                到货数量=3,
            ),
        ],
        filename="B153-old-119.xlsx",
    )
    opened = legacy_counting._open_ok(client, auth_headers, "DN-153-OLD")
    session_id = opened["session"]["session_id"]
    assert {obj["object_type"] for obj in opened["objects"]} == {
        "PALLET_GROUP",
        "POOL",
    }
    for obj in opened["objects"]:
        response = legacy_counting._register(
            client,
            auth_headers,
            session_id,
            legacy_counting._payload_from_object(
                obj, ["9"] * len(obj["lines"]), location="LOC-OLD-119"
            ),
        )
        assert response.status_code == 201, response.get_json()
    assert drawing._count(
        "shipyard_prewarehouse_count_lines", "WHERE actual_quantity > 0"
    ) == 2
    assert _objects(client, auth_headers)["total"] == 0
    assert _locations(client, auth_headers)["locations"] == []


def test_group_filters_search_pallets_locations_and_pagination(client, auth_headers):
    imported = drawing._import_rows(
        client,
        auth_headers,
        [
            drawing._row(
                送货单号="DN-153-FLT-A",
                ship_no="H-FLT-A",
                托盘号="P-FLT-A1",
                托盘描述="FLT-DESC-A1",
                图号="D-FLT-A",
                物资名称="Alpha件",
                到货数量=5,
            ),
            drawing._row(
                送货单号="DN-153-FLT-A",
                ship_no="H-FLT-A",
                托盘号="P-FLT-A1",
                托盘描述="FLT-DESC-A1",
                图号="D-FLT-A",
                物资名称="Beta件",
                到货数量=2,
            ),
            drawing._row(
                送货单号="DN-153-FLT-A",
                ship_no="H-FLT-A",
                托盘号="P-FLT-A2",
                托盘描述="FLT-DESC-A2",
                图号="D-FLT-A",
                物资名称="Alpha件",
                到货数量=3,
            ),
            drawing._row(
                送货单号="DN-153-FLT-A",
                ship_no="H-FLT-A",
                托盘号="/",
                托盘描述="FLT-DESC-POOL",
                图号="D-FLT-A",
                物资名称="Pool件",
                到货数量=1,
            ),
            drawing._row(
                送货单号="DN-153-FLT-A",
                ship_no="H-FLT-M",
                托盘号="/",
                托盘描述="FLT-DESC-M1",
                图号=None,
                物资名称="Manual-Alpha",
                到货数量=4,
            ),
            drawing._row(
                送货单号="DN-153-FLT-A",
                ship_no="H-FLT-M",
                托盘号="/",
                托盘描述="FLT-DESC-M2",
                图号="/",
                物资名称="Manual-Alpha",
                到货数量=2,
            ),
            drawing._row(
                送货单号="DN-153-FLT-A",
                ship_no="H-FLT-C",
                托盘号="/",
                托盘描述="FLT-DESC-C",
                图号="D-FLT-C",
                物资名称="LocC物资",
                到货数量=8,
            ),
            drawing._row(
                送货单号="DN-153-FLT-A",
                ship_no="H-FLT-Z",
                托盘号="P-FLT-Z",
                图号="D-FLT-ZERO",
                物资名称="HiddenZero",
                到货数量=1,
            ),
        ],
        filename="B153-filter-one.xlsx",
    )
    other_import = drawing._import_rows(
        client,
        auth_headers,
        [
            drawing._row(
                送货单号="DN-153-FLT-B",
                ship_no="H-FLT-B",
                托盘号="P-FLT-B1",
                托盘描述="FLT-DESC-B1",
                图号="D-FLT-B",
                物资名称="LocB物资",
                到货数量=6,
            )
        ],
        filename="B153-filter-two.xlsx",
    )
    session_a = drawing._open_ok(client, auth_headers, "DN-153-FLT-A")
    session_b = drawing._open_ok(client, auth_headers, "DN-153-FLT-B")
    regs = {}
    for session_id, payload, key in (
        (
            session_a["session"]["session_id"],
            drawing._drawing_payload(
                ship="H-FLT-A", drawing="D-FLT-A", quantity="20.5", location="LOC-FLT-A"
            ),
            "A",
        ),
        (
            session_a["session"]["session_id"],
            drawing._manual_payload(
                ship="H-FLT-M", item="Manual-Alpha", quantity="9", location="LOC-FLT-B"
            ),
            "M",
        ),
        (
            session_a["session"]["session_id"],
            drawing._drawing_payload(
                ship="H-FLT-C", drawing="D-FLT-C", quantity="8", location="LOC-FLT-A"
            ),
            "C",
        ),
        (
            session_a["session"]["session_id"],
            drawing._drawing_payload(
                ship="H-FLT-Z",
                drawing="D-FLT-ZERO",
                quantity="0",
                location="LOC-ZERO",
            ),
            "Z",
        ),
        (
            session_b["session"]["session_id"],
            drawing._drawing_payload(
                ship="H-FLT-B", drawing="D-FLT-B", quantity="6", location="LOC-FLT-B"
            ),
            "B",
        ),
    ):
        response = drawing._register(client, auth_headers, session_id, payload)
        assert response.status_code == 201, response.get_json()
        regs[key] = response.get_json()["registration"]

    all_payload = _objects(client, auth_headers, limit=200)
    assert all_payload["total"] == 4
    by_key = {
        regs["A"]["record_id"]: "A",
        regs["M"]["record_id"]: "M",
        regs["B"]["record_id"]: "B",
        regs["C"]["record_id"]: "C",
    }
    objects = {
        by_key[obj["object_id"].removeprefix("drawing:")]: obj
        for obj in all_payload["objects"]
    }
    assert objects["A"]["pallet_nos"] == ["P-FLT-A1", "P-FLT-A2"]
    assert objects["A"]["has_pallet"] is True
    assert objects["A"]["item_count"] == 4
    assert objects["A"]["item_names"] == ["Alpha件", "Beta件", "Pool件"]
    assert Decimal(objects["A"]["actual_quantity_total"]) == Decimal("20.5")
    assert objects["M"]["has_pallet"] is False
    assert objects["M"]["pallet_no"] is None
    assert objects["M"]["pallet_nos"] == []
    assert objects["M"]["object_type"] == "MANUAL_GROUP"
    assert objects["M"]["drawing_no"] is None
    assert objects["M"]["item_name"] == "Manual-Alpha"
    assert objects["M"]["item_names"] == ["Manual-Alpha"]
    assert objects["M"]["item_count"] == 2
    assert objects["C"]["object_type"] == "DRAWING_GROUP"
    assert objects["C"]["drawing_no"] == "D-FLT-C"
    assert objects["C"]["has_pallet"] is False
    assert objects["C"]["pallet_nos"] == []
    assert objects["B"]["pallet_no"] == "P-FLT-B1"
    assert objects["B"]["pallet_nos"] == ["P-FLT-B1"]
    assert objects["B"]["actual_storage_location"] == "LOC-FLT-B"
    assert objects["B"]["import_ids"] == [other_import["import_id"]]

    def ids(payload):
        return {obj["object_id"] for obj in payload["objects"]}

    assert ids(_objects(client, auth_headers, has_pallet="true")) == {
        objects["A"]["object_id"],
        objects["B"]["object_id"],
    }
    assert ids(_objects(client, auth_headers, has_pallet="false")) == {
        objects["M"]["object_id"],
        objects["C"]["object_id"],
    }
    assert ids(_objects(client, auth_headers, actual_storage_location="LOC-FLT-A")) == {
        objects["A"]["object_id"],
        objects["C"]["object_id"],
    }
    assert ids(
        _objects(
            client,
            auth_headers,
            actual_storage_location=["LOC-FLT-A", "LOC-FLT-B"],
        )
    ) == set(ids(all_payload))
    assert ids(
        _objects(
            client,
            auth_headers,
            import_id=[imported["import_id"], other_import["import_id"]],
        )
    ) == set(ids(all_payload))
    assert ids(_objects(client, auth_headers, import_id=other_import["import_id"])) == {
        objects["B"]["object_id"]
    }
    assert ids(_objects(client, auth_headers, delivery_note_no="DN-153-FLT-A")) == {
        objects["A"]["object_id"],
        objects["M"]["object_id"],
        objects["C"]["object_id"],
    }
    assert ids(
        _objects(
            client,
            auth_headers,
            import_id=imported["import_id"],
            has_pallet="true",
        )
    ) == {objects["A"]["object_id"]}
    assert ids(
        _objects(
            client,
            auth_headers,
            actual_storage_location="LOC-FLT-A",
            has_pallet="false",
        )
    ) == {objects["C"]["object_id"]}
    for query, expected in (
        ("alphA件", "A"),
        ("alpha件", "A"),
        ("p-flt-a2", "A"),
        ("d-flt-a", "A"),
        ("h-flt-m", "M"),
        ("mAnUaL-alpha", "M"),
    ):
        matched = _objects(client, auth_headers, q=query, limit=200)
        assert matched["total"] == 1, (query, matched)
        assert matched["objects"][0]["object_id"] == objects[expected]["object_id"]
    assert _objects(client, auth_headers, q="hiddenzero")["total"] == 0
    assert _objects(client, auth_headers, q="P-FLT-Z")["total"] == 0
    assert ids(
        _objects(client, auth_headers, q="B153-filter-one.xlsx", limit=200)
    ) == {
        objects["A"]["object_id"],
        objects["M"]["object_id"],
        objects["C"]["object_id"],
    }
    assert ids(
        _objects(client, auth_headers, q="交货明细", limit=200)
    ) == set(ids(all_payload))

    # Every page is stable and the union equals the unpaginated list.
    pages = [
        _objects(client, auth_headers, limit=2, offset=0),
        _objects(client, auth_headers, limit=2, offset=2),
    ]
    assert pages[0]["total"] == pages[1]["total"] == 4
    assert [obj["object_id"] for page in pages for obj in page["objects"]] == [
        obj["object_id"] for obj in all_payload["objects"]
    ]
    assert len({obj["object_id"] for page in pages for obj in page["objects"]}) == 4
    assert _objects(client, auth_headers, limit=2, offset=4)["objects"] == []

    location_payload = _locations(client, auth_headers)
    assert location_payload["total"] == 2
    buckets = {
        row["actual_storage_location"]: row
        for row in location_payload["locations"]
    }
    assert set(buckets) == {"LOC-FLT-A", "LOC-FLT-B"}
    assert buckets["LOC-FLT-A"]["object_count"] == 2
    assert buckets["LOC-FLT-A"]["item_count"] == 5
    assert Decimal(buckets["LOC-FLT-A"]["actual_quantity_total"]) == Decimal("28.5")
    assert buckets["LOC-FLT-B"]["object_count"] == 2
    assert buckets["LOC-FLT-B"]["item_count"] == 3
    assert Decimal(buckets["LOC-FLT-B"]["actual_quantity_total"]) == Decimal("15")
    by_location = {
        "LOC-FLT-A": {objects["A"]["object_id"], objects["C"]["object_id"]},
        "LOC-FLT-B": {objects["M"]["object_id"], objects["B"]["object_id"]},
    }
    for location, expected_ids in by_location.items():
        filtered = _objects(
            client, auth_headers, actual_storage_location=location, limit=200
        )
        assert ids(filtered) == expected_ids
        assert buckets[location]["object_count"] == filtered["total"]
        assert buckets[location]["item_count"] == sum(
            obj["item_count"] for obj in filtered["objects"]
        )
        assert Decimal(buckets[location]["actual_quantity_total"]) == sum(
            Decimal(obj["actual_quantity_total"]) for obj in filtered["objects"]
        )
    assert _locations(client, auth_headers, has_pallet="false")["total"] == 2
    false_buckets = _locations(client, auth_headers, has_pallet="false")[
        "locations"
    ]
    assert {
        row["actual_storage_location"]: row["object_count"] for row in false_buckets
    } == {"LOC-FLT-A": 1, "LOC-FLT-B": 1}
    q_locations = _locations(client, auth_headers, q="manual-alpha")
    assert q_locations["total"] == 1
    assert q_locations["locations"][0]["actual_storage_location"] == "LOC-FLT-B"
    assert q_locations["locations"][0]["object_count"] == 1


def test_drawing_stock_permissions_unknown_ids_and_read_only(
    client, auth_headers, app
):
    drawing._import_rows(
        client,
        auth_headers,
        drawing._group_rows("DN-153-PERM"),
        filename="B153-permissions.xlsx",
    )
    opened = drawing._open_ok(client, auth_headers, "DN-153-PERM")
    registered = drawing._register(
        client,
        auth_headers,
        opened["session"]["session_id"],
        drawing._drawing_payload(quantity="5", location="LOC-PERM-153"),
    )
    assert registered.status_code == 201, registered.get_json()
    object_id = f"drawing:{registered.get_json()['registration']['record_id']}"

    before = _all_table_digests()
    for response in (
        client.get(OBJECTS_URL, query_string={"warehouse_id": 1}, headers=auth_headers),
        client.get(
            OBJECTS_URL,
            query_string={
                "warehouse_id": 1,
                "q": "p-a1",
                "has_pallet": "true",
            },
            headers=auth_headers,
        ),
        client.get(
            LOCATIONS_URL,
            query_string={"warehouse_id": 1},
            headers=auth_headers,
        ),
        _detail(client, auth_headers, object_id),
    ):
        assert response.status_code == 200, response.get_json()
    assert _all_table_digests() == before

    anonymous = app.test_client()
    for url, query in (
        (OBJECTS_URL, {"warehouse_id": 1}),
        (LOCATIONS_URL, {"warehouse_id": 1}),
        (f"{OBJECTS_URL}/{object_id}", None),
    ):
        assert anonymous.get(url, query_string=query).status_code == 401

    viewer = drawing._create_role_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    assert _objects(client, viewer)["total"] == 1
    assert _detail(client, viewer, object_id).status_code == 200
    no_page = drawing._create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=[],
        warehouse_ids=[1],
    )
    for url, query in (
        (OBJECTS_URL, {"warehouse_id": 1}),
        (LOCATIONS_URL, {"warehouse_id": 1}),
        (f"{OBJECTS_URL}/{object_id}", None),
    ):
        denied = client.get(url, query_string=query, headers=no_page)
        assert denied.status_code == 403, denied.get_json()
        assert denied.get_json()["error"] == "Permission denied"

    other = drawing._create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=["inbound"],
        warehouse_ids=[2],
    )
    denied_body = {"error": "Access denied for this warehouse"}
    for url, query in (
        (OBJECTS_URL, {"warehouse_id": 1}),
        (LOCATIONS_URL, {"warehouse_id": 1}),
    ):
        denied = client.get(url, query_string=query, headers=other)
        assert denied.status_code == 403 and denied.get_json() == denied_body
    foreign_and_unknown = [
        _detail(client, other, object_id),
        _detail(client, other, f"drawing:{uuid.uuid4()}"),
        _detail(client, auth_headers, f"drawing:{uuid.uuid4()}"),
    ]
    assert foreign_and_unknown[0].status_code == 403
    assert foreign_and_unknown[1].status_code == 403
    assert foreign_and_unknown[0].get_json() == foreign_and_unknown[1].get_json()
    assert foreign_and_unknown[0].get_json() == denied_body
    admin_unknown = foreign_and_unknown[2]
    assert admin_unknown.status_code == 404
    assert admin_unknown.get_json()["error"] == "prewarehouse_pallet_not_found"
    old_record = registered.get_json()["registration"]["record_id"]
    for bad_id in (
        f"count:{old_record}",
        f"drawing:{old_record}x",
        "drawing:",
        "not-an-object",
    ):
        response = _detail(client, auth_headers, bad_id)
        assert response.status_code == 404, (bad_id, response.get_json())
    assert _all_table_digests() == before

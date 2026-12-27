"""B163: in-stock reads come exclusively from object×spec receiving receipts."""

from __future__ import annotations

from decimal import Decimal

import pytest

from services.shipyard.prewarehouse_in_stock_service import _object_matches
from tests.shipyard import test_prewarehouse_drawing_counting as drawing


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


def _object(objects, **field_values):
    if isinstance(objects, dict):
        objects = objects["objects"]
    matches = [
        obj
        for obj in objects
        if all(obj.get(key) == value for key, value in field_values.items())
    ]
    assert len(matches) == 1, objects
    return matches[0]


def _spec(obj, material_spec):
    matches = [
        item
        for item in obj["specifications"]
        if item["material_spec"] == material_spec
    ]
    assert len(matches) == 1, obj["specifications"]
    return matches[0]


def _receipt_ids(obj, material_spec):
    return {item["receipt_id"] for item in _spec(obj, material_spec)["receipts"]}


def _all_positive_rows():
    return [
        drawing._row(
            送货单号="DN-STK-1",
            ship_no="H-STK",
            托盘号="P-STK-1",
            托盘描述="规格甲",
            图号="D-ONE",
            物资名称="Alpha物资",
            到货数量=5,
        ),
        drawing._row(
            送货单号="DN-STK-1",
            ship_no="H-STK",
            托盘号="P-STK-1",
            托盘描述="规格乙",
            图号="D-TWO",
            物资名称="Beta物资",
            到货数量=3,
        ),
        drawing._row(
            送货单号="DN-STK-1",
            ship_no="H-STK",
            托盘号="P-STK-2",
            托盘描述="规格甲",
            图号="D-ONE",
            物资名称="Alpha物资",
            到货数量=2,
        ),
        drawing._row(
            送货单号="DN-STK-1",
            ship_no="H-STK",
            托盘号="/",
            托盘描述="图规格",
            图号="D-NOP",
            物资名称="图物资",
            到货数量=4,
        ),
        drawing._row(
            送货单号="DN-STK-1",
            ship_no="H-STK",
            托盘号="/",
            托盘描述="人工规格",
            图号=None,
            物资名称="人工物",
            到货数量=1,
        ),
        drawing._row(
            送货单号="DN-STK-2",
            ship_no="H-STK",
            托盘号="P-STK-1",
            托盘描述="规格甲",
            图号="D-ONE",
            物资名称="Alpha二",
            到货数量=4,
        ),
    ]


def _register_all_for_objects(client, headers):
    imported = drawing._import_rows(
        client, headers, _all_positive_rows(), filename="B163-filters-1.xlsx"
    )
    import2 = drawing._import_rows(
        client,
        headers,
        [
            drawing._row(
                送货单号="DN-STK-2",
                ship_no="H-STK",
                托盘号="P-STK-3",
                托盘描述="规格甲",
                图号="D-THREE",
                物资名称="Gamma物资",
                到货数量=6,
            ),
        ],
        filename="B163-filters-2.xlsx",
    )
    first_session = drawing._open_ok(client, headers, "DN-STK-1")["session"][
        "session_id"
    ]
    for payload in (
        drawing._pallet_payload(
            "P-STK-1", "5", ship="H-STK", material_spec="规格甲", location="LOC-A"
        ),
        drawing._pallet_payload(
            "P-STK-1", "3", ship="H-STK", material_spec="规格乙", location="LOC-B"
        ),
        drawing._pallet_payload(
            "P-STK-2", "2", ship="H-STK", material_spec="规格甲", location="LOC-C"
        ),
        drawing._drawing_payload(
            "D-NOP",
            "4",
            ship="H-STK",
            material_spec="图规格",
            location="LOC-D",
        ),
        drawing._manual_payload(
            "人工物",
            "1",
            ship="H-STK",
            material_spec="人工规格",
            location="LOC-E",
        ),
    ):
        response = drawing._register(client, headers, first_session, payload)
        assert response.status_code == 201, response.get_json()
    first_close = drawing._close(client, headers, first_session)
    assert first_close.status_code == 200
    second_session = drawing._open_ok(client, headers, "DN-STK-2")["session"][
        "session_id"
    ]
    for payload in (
        drawing._pallet_payload(
            "P-STK-1", "4", ship="H-STK", material_spec="规格甲", location="LOC-B"
        ),
        drawing._pallet_payload(
            "P-STK-3", "6", ship="H-STK", material_spec="规格甲", location="LOC-F"
        ),
    ):
        response = drawing._register(client, headers, second_session, payload)
        assert response.status_code == 201, response.get_json()
    return imported, import2, first_session, second_session


def test_positive_events_only_and_pallet_aggregates_across_delivery_notes(
    client, auth_headers
):
    rows = [
        drawing._row(
            送货单号="DN-153-A",
            ship_no="H-A",
            托盘号="P-A",
            托盘描述="规格甲",
            图号="D-A1",
            物资名称="物资甲",
            到货数量=5,
        ),
        drawing._row(
            送货单号="DN-153-A",
            ship_no="H-A",
            托盘号="P-A",
            托盘描述="规格乙",
            图号="D-A2",
            物资名称="物资乙",
            到货数量=2,
        ),
        drawing._row(
            送货单号="DN-153-A",
            ship_no="H-A",
            托盘号="P-A",
            托盘描述="规格丙",
            图号="D-A3",
            物资名称="未登记物资",
            到货数量=1,
        ),
        drawing._row(
            送货单号="DN-153-A",
            ship_no="H-A",
            托盘号="P-ZERO",
            托盘描述="规格Z",
            图号="D-Z",
            物资名称="零物资",
            到货数量=1,
        ),
        drawing._row(
            送货单号="DN-153-B",
            ship_no="H-A",
            托盘号="P-A",
            托盘描述="规格甲",
            图号="D-B1",
            物资名称="物资甲二",
            到货数量=4,
        ),
        drawing._row(
            送货单号="DN-153-B",
            ship_no="H-A",
            托盘号="P-B",
            托盘描述="规格甲",
            图号="D-B2",
            物资名称="物资乙二",
            到货数量=3,
        ),
    ]
    imported = drawing._import_rows(
        client, auth_headers, rows, filename="B163-stock.xlsx"
    )
    session_a = drawing._open_ok(client, auth_headers, "DN-153-A")["session"][
        "session_id"
    ]
    first = drawing._register(
        client,
        auth_headers,
        session_a,
        drawing._pallet_payload(
            "P-A",
            "5",
            allocations=[
                drawing._allocation(
                    "PALLET",
                    "3",
                    pallet_no="P-A",
                    material_spec="规格甲",
                    location="LOC-1",
                ),
                drawing._allocation(
                    "PALLET",
                    "2",
                    pallet_no="P-A",
                    material_spec="规格乙",
                    location="LOC-2",
                ),
            ],
        ),
    )
    assert first.status_code == 201, first.get_json()
    zero = drawing._register(
        client,
        auth_headers,
        session_a,
        drawing._pallet_payload(
            "P-ZERO",
            "0",
            material_spec="规格Z",
            location="LOC-Z",
        ),
    )
    assert zero.status_code == 201, zero.get_json()
    zero_receipt = zero.get_json()["registration"]["allocations"][0]["receipt_id"]
    assert drawing._sql_one(
        """
        SELECT actual_quantity::text FROM shipyard_prewarehouse_drawing_count_receipts
         WHERE receipt_id = %s
        """,
        (zero_receipt,),
    )[0] == "0.0000"

    listed = _objects(client, auth_headers)
    assert listed["total"] == 1
    obj = listed["objects"][0]
    object_id = obj["object_id"]
    assert obj["object_type"] == "PALLET"
    assert obj["source_kind"] == "DRAWING_COUNT"
    assert obj["has_pallet"] is True
    assert obj["ship_no"] == "H-A"
    assert obj["pallet_no"] == "P-A" and obj["pallet_nos"] == ["P-A"]
    assert obj["drawing_no"] is None and obj["item_name"] is None
    assert obj["actual_quantity_total"] == "5.0000"
    assert obj["item_count"] == 2
    assert obj["item_names"] == sorted(["物资甲", "物资乙"])
    assert obj["drawing_nos"] == sorted(["D-A1", "D-A2"])
    assert obj["actual_storage_locations"] == ["LOC-1", "LOC-2"]
    assert obj["actual_storage_location"] is None
    assert obj["delivery_note_nos"] == ["DN-153-A"]
    assert obj["import_ids"] == [imported["import_id"]]
    assert obj["sources"] == [
        {
            "import_id": imported["import_id"],
            "source_file_name": "B163-stock.xlsx",
            "source_sheet_name": "交货明细",
        }
    ]
    assert obj["received_by"] == "admin" and obj["received_at"] is not None
    assert [spec["material_spec"] for spec in obj["specifications"]] == [
        "规格乙",
        "规格甲",
    ]
    spec_a = _spec(obj, "规格甲")
    assert spec_a["actual_quantity"] == "3.0000"
    assert spec_a["remaining_quantity"] == spec_a["actual_quantity"]
    assert spec_a["outbound_quantity"] == "0"
    assert len(spec_a["receipts"]) == 1
    receipt = spec_a["receipts"][0]
    assert receipt["delivery_note_no"] == "DN-153-A"
    assert receipt["session_id"] == session_a
    assert receipt["actual_quantity"] == "3.0000"
    assert receipt["actual_storage_location"] == "LOC-1"
    assert receipt["recorded_by"] == "admin" and receipt["recorded_at"] is not None
    assert receipt["label_photos"] == []
    assert "规格丙" not in {spec["material_spec"] for spec in obj["specifications"]}

    detail = _detail(client, auth_headers, object_id)
    assert detail.status_code == 200, detail.get_json()
    detail_body = detail.get_json()
    assert set(detail_body) == {"object", "specifications", "items", "sources"}
    assert detail_body["object"] == obj
    assert detail_body["specifications"] == obj["specifications"]
    assert detail_body["sources"] == obj["sources"]
    assert len(detail_body["items"]) == 2
    assert {item["item_name"] for item in detail_body["items"]} == {
        "物资甲",
        "物资乙",
    }
    assert all("actual_quantity" not in item for item in detail_body["items"])
    assert all(not any(key.startswith("inventory") for key in item) for item in detail_body["items"])
    assert {item["material_spec"] for item in detail_body["items"]} == {
        "规格甲",
        "规格乙",
    }

    closed = drawing._close(client, auth_headers, session_a)
    assert closed.status_code == 200
    assert _objects(client, auth_headers) == listed
    assert _detail(client, auth_headers, object_id).get_json() == detail_body

    session_b_opened = drawing._open_ok(client, auth_headers, "DN-153-B")
    session_b = session_b_opened["session"]["session_id"]
    session_b_target = next(
        target
        for target in session_b_opened["targets"]
        if target["target_kind"] == "PALLET" and target["pallet_no"] == "P-A"
    )
    # The second delivery note's default full quantity counts only its own
    # source rows; it does not include the earlier note's already received 3.
    assert session_b_target["full_quantity"] == "4.0000"
    second = drawing._register(
        client,
        auth_headers,
        session_b,
        drawing._pallet_payload(
            "P-A", "4", location="LOC-3", material_spec="规格甲"
        ),
    )
    assert second.status_code == 201, second.get_json()
    third = drawing._register(
        client,
        auth_headers,
        session_b,
        drawing._pallet_payload(
            "P-B", "3", location="LOC-4", material_spec="规格甲"
        ),
    )
    assert third.status_code == 201, third.get_json()
    after = _objects(client, auth_headers)
    assert after["total"] == 2
    p_a = _object(after, object_id=object_id)
    assert p_a["actual_quantity_total"] == "9.0000"
    assert p_a["actual_storage_locations"] == ["LOC-1", "LOC-2", "LOC-3"]
    assert p_a["delivery_note_nos"] == ["DN-153-A", "DN-153-B"]
    assert p_a["item_count"] == 3
    assert _spec(p_a, "规格甲")["actual_quantity"] == "7.0000"
    assert _spec(p_a, "规格甲")["remaining_quantity"] == "7.0000"
    assert _spec(p_a, "规格乙")["actual_quantity"] == "2.0000"
    receipts = _spec(p_a, "规格甲")["receipts"]
    assert len(receipts) == 2
    assert {item["delivery_note_no"] for item in receipts} == {
        "DN-153-A",
        "DN-153-B",
    }
    assert {item["session_id"] for item in receipts} == {session_a, session_b}
    assert {
        item["actual_storage_location"] for item in receipts
    } == {"LOC-1", "LOC-3"}
    p_b = _object(after, object_type="PALLET", pallet_no="P-B")
    assert p_b["actual_quantity_total"] == "3.0000"
    assert _objects(client, auth_headers, q="P-ZERO")["total"] == 0


def test_drawing_and_manual_objects_never_merge_across_notes(client, auth_headers):
    rows = [
        drawing._row(
            送货单号="DN-SCOPE-1",
            ship_no="H-S",
            托盘号="/",
            托盘描述="图规格",
            图号="D-X",
            物资名称="图物资",
            到货数量=5,
        ),
        drawing._row(
            送货单号="DN-SCOPE-1",
            ship_no="H-S",
            托盘号="/",
            托盘描述="人工规格",
            图号=None,
            物资名称="人工物",
            到货数量=4,
        ),
        drawing._row(
            送货单号="DN-SCOPE-2",
            ship_no="H-S",
            托盘号="/",
            托盘描述="图规格",
            图号="D-X",
            物资名称="图物资",
            到货数量=7,
        ),
        drawing._row(
            送货单号="DN-SCOPE-2",
            ship_no="H-S",
            托盘号="/",
            托盘描述="人工规格",
            图号=None,
            物资名称="人工物",
            到货数量=3,
        ),
    ]
    drawing._import_rows(client, auth_headers, rows, filename="B163-scope.xlsx")
    for note, drawing_qty, manual_qty in (
        ("DN-SCOPE-1", "5", "4"),
        ("DN-SCOPE-2", "7", "3"),
    ):
        session_id = drawing._open_ok(client, auth_headers, note)["session"][
            "session_id"
        ]
        response = drawing._register(
            client,
            auth_headers,
            session_id,
            drawing._drawing_payload(
                "D-X", drawing_qty, ship="H-S", material_spec="图规格"
            ),
        )
        assert response.status_code == 201, response.get_json()
        response = drawing._register(
            client,
            auth_headers,
            session_id,
            drawing._manual_payload(
                "人工物", manual_qty, ship="H-S", material_spec="人工规格"
            ),
        )
        assert response.status_code == 201, response.get_json()

    objects = _objects(client, auth_headers)
    assert objects["total"] == 4
    drawings = [obj for obj in objects["objects"] if obj["object_type"] == "DRAWING"]
    manuals = [obj for obj in objects["objects"] if obj["object_type"] == "MANUAL"]
    assert len(drawings) == 2 and len(manuals) == 2
    assert {obj["actual_quantity_total"] for obj in drawings} == {
        "5.0000",
        "7.0000",
    }
    assert {obj["actual_quantity_total"] for obj in manuals} == {
        "4.0000",
        "3.0000",
    }
    assert {obj["delivery_note_nos"][0] for obj in drawings} == {
        "DN-SCOPE-1",
        "DN-SCOPE-2",
    }
    assert {obj["delivery_note_nos"][0] for obj in manuals} == {
        "DN-SCOPE-1",
        "DN-SCOPE-2",
    }
    assert all(obj["has_pallet"] is False for obj in objects["objects"])
    assert all(obj["pallet_no"] is None for obj in objects["objects"])
    assert all(obj["pallet_nos"] == [] for obj in objects["objects"])
    assert {obj["drawing_no"] for obj in drawings} == {"D-X"}
    assert {obj["item_name"] for obj in manuals} == {"人工物"}
    assert _objects(client, auth_headers, has_pallet="false")["total"] == 4
    assert _objects(client, auth_headers, has_pallet="true")["total"] == 0
    assert _objects(client, auth_headers, q="图物资")["total"] == 2
    assert _objects(client, auth_headers, q="人工物")["total"] == 2


def test_filters_search_locations_and_stable_pagination(client, auth_headers):
    imported, import2, first_session, second_session = _register_all_for_objects(
        client, auth_headers
    )
    objects = _objects(client, auth_headers)
    assert objects["total"] == 5
    assert {obj["object_type"] for obj in objects["objects"]} == {
        "PALLET",
        "DRAWING",
        "MANUAL",
    }
    p1 = _object(objects, object_type="PALLET", pallet_no="P-STK-1")
    p2 = _object(objects, object_type="PALLET", pallet_no="P-STK-2")
    p3 = _object(objects, object_type="PALLET", pallet_no="P-STK-3")
    d_nop = _object(objects, object_type="DRAWING", drawing_no="D-NOP")
    manual = _object(objects, object_type="MANUAL", item_name="人工物")
    assert p1["actual_storage_locations"] == ["LOC-A", "LOC-B"]
    assert p1["actual_storage_location"] is None
    assert _spec(p1, "规格甲")["actual_quantity"] == "9.0000"
    assert _spec(p1, "规格乙")["actual_quantity"] == "3.0000"
    assert {item["actual_storage_location"] for item in _spec(p1, "规格甲")["receipts"]} == {
        "LOC-A",
        "LOC-B",
    }

    assert {
        obj["object_id"]
        for obj in _objects(
            client, auth_headers, actual_storage_location="LOC-A"
        )["objects"]
    } == {p1["object_id"]}
    assert {
        obj["object_id"]
        for obj in _objects(
            client, auth_headers, actual_storage_location="LOC-B"
        )["objects"]
    } == {p1["object_id"]}
    assert _objects(client, auth_headers, location_missing="true")["total"] == 0
    assert _objects(client, auth_headers, has_pallet="true")["total"] == 3
    assert _objects(client, auth_headers, has_pallet="false")["total"] == 2
    assert {
        obj["object_id"]
        for obj in _objects(
            client, auth_headers, delivery_note_no="DN-STK-2"
        )["objects"]
    } == {p1["object_id"], p3["object_id"]}
    assert {
        obj["object_id"]
        for obj in _objects(
            client, auth_headers, delivery_note_no="DN-STK-1"
        )["objects"]
    } == {p1["object_id"], p2["object_id"], d_nop["object_id"], manual["object_id"]}
    assert {
        obj["object_id"]
        for obj in _objects(client, auth_headers, import_id=import2["import_id"])[
            "objects"
        ]
    } == {p3["object_id"]}
    assert {
        obj["object_id"]
        for obj in _objects(client, auth_headers, import_id=imported["import_id"])[
            "objects"
        ]
    } == {
        p1["object_id"],
        p2["object_id"],
        d_nop["object_id"],
        manual["object_id"],
    }

    assert {
        obj["object_id"]
        for obj in _objects(client, auth_headers, q="P-STK-2")["objects"]
    } == {p2["object_id"]}
    assert {
        obj["object_id"]
        for obj in _objects(client, auth_headers, q="alpha")["objects"]
    } == {p1["object_id"], p2["object_id"]}
    assert {
        obj["object_id"]
        for obj in _objects(client, auth_headers, q="D-TWO")["objects"]
    } == {p1["object_id"]}
    assert {
        obj["object_id"]
        for obj in _objects(client, auth_headers, q="LOC-B")["objects"]
    } == {p1["object_id"]}
    assert {
        obj["object_id"]
        for obj in _objects(client, auth_headers, q="规格乙")["objects"]
    } == {p1["object_id"]}
    assert {
        obj["object_id"]
        for obj in _objects(client, auth_headers, q="人工物")["objects"]
    } == {manual["object_id"]}
    assert {
        obj["object_id"]
        for obj in _objects(client, auth_headers, q="filters-2")["objects"]
    } == {p3["object_id"]}

    page1 = _objects(client, auth_headers, limit=2, offset=0)
    page1_again = _objects(client, auth_headers, limit=2, offset=0)
    page2 = _objects(client, auth_headers, limit=2, offset=2)
    page3 = _objects(client, auth_headers, limit=2, offset=4)
    assert page1 == page1_again
    assert page1["limit"] == 2 and page1["total"] == 5
    ids = [
        obj["object_id"]
        for page in (page1, page2, page3)
        for obj in page["objects"]
    ]
    assert len(ids) == 5 and len(set(ids)) == 5
    assert _objects(client, auth_headers, limit=2, offset=5)["objects"] == []

    locations = _locations(client, auth_headers)
    by_location = {
        entry["actual_storage_location"]: entry for entry in locations["locations"]
    }
    assert locations["total"] == 6
    assert set(by_location) == {
        "LOC-A",
        "LOC-B",
        "LOC-C",
        "LOC-D",
        "LOC-E",
        "LOC-F",
    }
    assert by_location["LOC-A"] == {
        "actual_storage_location": "LOC-A",
        "object_count": 1,
        "item_count": 1,
        "actual_quantity_total": "5.0000",
        "outbound_quantity_total": "0",
        "remaining_quantity_total": "5.0000",
        "stock_status": "IN_STOCK",
    }
    assert by_location["LOC-B"] == {
        "actual_storage_location": "LOC-B",
        "object_count": 1,
        "item_count": 2,
        "actual_quantity_total": "7.0000",
        "outbound_quantity_total": "0",
        "remaining_quantity_total": "7.0000",
        "stock_status": "IN_STOCK",
    }
    assert by_location["LOC-C"]["actual_quantity_total"] == "2.0000"
    assert by_location["LOC-F"]["actual_quantity_total"] == "6.0000"
    assert _locations(client, auth_headers, has_pallet="false")["total"] == 2
    # The note filter selects objects first, then the location summary keeps
    # every storage location of those selected objects (including LOC-A where
    # the same pallet also has a receipt from another delivery note).
    assert _locations(client, auth_headers, delivery_note_no="DN-STK-2")["total"] == 3
    assert _locations(client, auth_headers, q="LOC-B")["total"] == 2
    detail = _detail(client, auth_headers, p1["object_id"]).get_json()
    assert detail["object"] == p1
    assert detail["specifications"] == p1["specifications"]
    assert len(detail["items"]) == 3
    assert {item["delivery_note_no"] for item in detail["items"]} == {
        "DN-STK-1",
        "DN-STK-2",
    }
    assert {item["material_spec"] for item in detail["items"]} == {
        "规格甲",
        "规格乙",
    }


def test_retired_receipt_and_drawing_group_rows_never_enter_stock(client, auth_headers):
    drawing._import_rows(
        client,
        auth_headers,
        [
            drawing._row(
                送货单号="DN-OLD-ONLY",
                ship_no="H-OLD",
                托盘号="P-OLD",
                托盘描述="旧规格",
                图号="D-OLD",
                物资名称="旧物资",
                到货数量=2,
            )
        ],
        filename="B163-old-only.xlsx",
    )
    session_id = drawing._open_ok(client, auth_headers, "DN-OLD-ONLY")["session"][
        "session_id"
    ]
    drawing._sql_exec(
        """
        UPDATE shipyard_prewarehouse_items
           SET actual_quantity = 9
         WHERE delivery_note_no = 'DN-OLD-ONLY'
        """
    )
    drawing._sql_exec(
        """
        INSERT INTO shipyard_prewarehouse_receipts
            (group_id, warehouse_id, received_by, note)
        SELECT g.group_id, g.warehouse_id, 'legacy-user', 'retired receipt'
          FROM shipyard_prewarehouse_pallet_groups g
         WHERE g.ship_no = 'H-OLD' AND g.pallet_no = 'P-OLD'
        """
    )
    drawing._sql_exec(
        """
        INSERT INTO shipyard_prewarehouse_drawing_count_records
            (session_id, group_kind, ship_no, drawing_key, actual_quantity,
             actual_storage_location, recorded_by)
        VALUES (%s, 'DRAWING', 'H-OLD', 'D-OLD', 9, 'OLD-LOC', 'legacy-user')
        """,
        (session_id,),
    )
    assert drawing._count("shipyard_prewarehouse_receipts") == 1
    assert drawing._count("shipyard_prewarehouse_drawing_count_records") == 1
    assert _objects(client, auth_headers)["total"] == 0
    assert _locations(client, auth_headers)["total"] == 0

    response = drawing._register(
        client,
        auth_headers,
        session_id,
        drawing._pallet_payload(
            "P-OLD",
            "1",
            ship="H-OLD",
            material_spec="旧规格",
            location="NEW-LOC",
        ),
    )
    assert response.status_code == 201, response.get_json()
    listed = _objects(client, auth_headers)
    assert listed["total"] == 1
    obj = listed["objects"][0]
    assert obj["actual_quantity_total"] == "1.0000"
    assert obj["actual_storage_locations"] == ["NEW-LOC"]
    assert obj["item_count"] == 1
    assert drawing._sql_one(
        "SELECT actual_quantity::text FROM shipyard_prewarehouse_items "
        "WHERE delivery_note_no = 'DN-OLD-ONLY'"
    )[0] == "9.0000"


def test_in_stock_permissions_scope_unknown_and_query_validation(
    client, auth_headers, app
):
    drawing._import_rows(
        client,
        auth_headers,
        [
            drawing._row(
                送货单号="DN-READ-1",
                ship_no="H-R",
                托盘号="P-R",
                托盘描述="读规格",
                图号="D-R",
                物资名称="读物资",
                到货数量=2,
            )
        ],
        filename="B163-read-perm.xlsx",
    )
    session_id = drawing._open_ok(client, auth_headers, "DN-READ-1")["session"][
        "session_id"
    ]
    response = drawing._register(
        client,
        auth_headers,
        session_id,
        drawing._pallet_payload(
            "P-R", "1", ship="H-R", material_spec="读规格", location="LOC-R"
        ),
    )
    assert response.status_code == 201, response.get_json()
    object_id = _objects(client, auth_headers)["objects"][0]["object_id"]
    viewer = drawing._create_role_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    no_page = drawing._create_role_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=[],
        warehouse_ids=[1],
    )
    scoped_other = drawing._create_role_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=["inbound"],
        warehouse_ids=[2],
    )
    assert _objects(client, viewer)["total"] == 1
    assert _detail(client, viewer, object_id).status_code == 200
    assert _locations(client, viewer)["total"] == 1
    assert client.get(OBJECTS_URL, query_string={"warehouse_id": 1}, headers=no_page).status_code == 403
    assert client.get(OBJECTS_URL, query_string={"warehouse_id": 1}, headers=scoped_other).status_code == 403
    assert _objects(client, scoped_other, warehouse_id=2)["total"] == 0
    assert _detail(client, scoped_other, object_id).status_code == 403
    assert _locations(client, scoped_other, warehouse_id=2)["total"] == 0
    anonymous = app.test_client().get(
        OBJECTS_URL, query_string={"warehouse_id": 1}
    )
    assert anonymous.status_code == 401

    unknown = "pallet:1:" + "0" * 32
    assert _detail(client, auth_headers, unknown).status_code == 404
    assert _detail(client, auth_headers, "not-an-object").status_code == 404
    assert _detail(client, scoped_other, "not-an-object").status_code == 403
    for query in (
        {},
        {"warehouse_id": "abc"},
        {"warehouse_id": 1, "limit": 0},
        {"warehouse_id": 1, "limit": 201},
        {"warehouse_id": 1, "limit": "abc"},
        {"warehouse_id": 1, "offset": -1},
        {"warehouse_id": 1, "offset": "abc"},
        {"warehouse_id": 1, "has_pallet": "maybe"},
    ):
        response = client.get(OBJECTS_URL, query_string=query, headers=auth_headers)
        assert response.status_code == 400, (query, response.get_json())
    bad_locations = client.get(
        LOCATIONS_URL, query_string={"warehouse_id": "abc"}, headers=auth_headers
    )
    assert bad_locations.status_code == 400
    bad_location_bool = client.get(
        LOCATIONS_URL,
        query_string={"warehouse_id": 1, "has_pallet": "maybe"},
        headers=auth_headers,
    )
    assert bad_location_bool.status_code == 400


def test_pallet_object_identity_distinguishes_ship_and_warehouse(client, auth_headers):
    drawing._import_rows(
        client,
        auth_headers,
        [
            drawing._row(
                送货单号="DN-ID-1",
                ship_no="H-ID-1",
                托盘号="P-SAME",
                托盘描述="同号规格",
                图号="D-ID-1",
                物资名称="同号物资一",
                到货数量=2,
            ),
            drawing._row(
                送货单号="DN-ID-1",
                ship_no="H-ID-2",
                托盘号="P-SAME",
                托盘描述="同号规格",
                图号="D-ID-2",
                物资名称="同号物资二",
                到货数量=3,
            ),
        ],
        filename="B163-object-wh1.xlsx",
    )
    drawing._import_rows(
        client,
        auth_headers,
        [
            drawing._row(
                送货单号="DN-ID-W2",
                ship_no="H-ID-1",
                托盘号="P-SAME",
                托盘描述="同号规格",
                图号="D-ID-W2",
                物资名称="同号物资三",
                到货数量=4,
            )
        ],
        filename="B163-object-wh2.xlsx",
        warehouse_id=2,
    )
    session_wh1 = drawing._open_ok(client, auth_headers, "DN-ID-1")["session"][
        "session_id"
    ]
    for ship, qty in (("H-ID-1", "2"), ("H-ID-2", "3")):
        response = drawing._register(
            client,
            auth_headers,
            session_wh1,
            drawing._pallet_payload(
                "P-SAME",
                qty,
                ship=ship,
                material_spec="同号规格",
                location="LOC-ID",
            ),
        )
        assert response.status_code == 201, response.get_json()
    wh2_opened = drawing._open(
        client, auth_headers, "DN-ID-W2", warehouse_id=2
    )
    assert wh2_opened.status_code == 201, wh2_opened.get_json()
    session_wh2 = wh2_opened.get_json()["session"]["session_id"]
    response = drawing._register(
        client,
        auth_headers,
        session_wh2,
        drawing._pallet_payload(
            "P-SAME",
            "4",
            ship="H-ID-1",
            material_spec="同号规格",
            location="LOC-WH2",
        ),
    )
    assert response.status_code == 201, response.get_json()

    wh1_objects = _objects(client, auth_headers, warehouse_id=1)
    assert wh1_objects["total"] == 2
    by_ship = {obj["ship_no"]: obj for obj in wh1_objects["objects"]}
    assert set(by_ship) == {"H-ID-1", "H-ID-2"}
    assert by_ship["H-ID-1"]["object_id"] != by_ship["H-ID-2"]["object_id"]
    assert by_ship["H-ID-1"]["actual_quantity_total"] == "2.0000"
    assert by_ship["H-ID-2"]["actual_quantity_total"] == "3.0000"
    wh2_objects = _objects(client, auth_headers, warehouse_id=2)
    assert wh2_objects["total"] == 1
    wh2_obj = wh2_objects["objects"][0]
    assert wh2_obj["actual_quantity_total"] == "4.0000"
    assert wh2_obj["object_id"] != by_ship["H-ID-1"]["object_id"]
    detail = _detail(client, auth_headers, by_ship["H-ID-1"]["object_id"])
    assert detail.status_code == 200
    assert detail.get_json()["object"]["actual_storage_locations"] == ["LOC-ID"]
    assert detail.get_json()["object"]["delivery_note_nos"] == ["DN-ID-1"]


def _filter_object(locations, **overrides):
    obj = {
        "has_pallet": True,
        "actual_storage_location": locations[0] if len(locations) == 1 else None,
        "actual_storage_locations": list(locations),
        "ship_no": "H-UNIT",
        "pallet_no": "P-UNIT",
        "drawing_no": "D-UNIT",
        "item_name": None,
        "item_names": ["物资-UNIT"],
        "drawing_nos": ["D-UNIT"],
        "delivery_note_nos": ["DN-UNIT"],
        "import_ids": ["import-unit"],
        "specifications": [
            {
                "material_spec": "规格-UNIT",
                "receipts": [
                    {
                        "actual_storage_location": location
                    }
                    for location in locations
                ],
            }
        ],
        "_sources": [],
    }
    obj.update(overrides)
    return obj


@pytest.mark.parametrize(
    ("locations", "location_missing", "selected", "expected"),
    [
        # Constructed objects cover the no-location branch even though all new
        # receiving receipts require an actual storage location.
        ([], True, (), True),
        ([], True, ("L1",), True),
        ([], False, ("L1",), False),
        ([], False, (), True),
        (["L1"], True, (), False),
        (["L1"], True, ("L1",), True),
        (["L1"], True, ("L2",), False),
        (["L1"], False, ("L1",), True),
        (["L1"], False, ("L2",), False),
        (["L1", "L2"], True, (), False),
        (["L1", "L2"], True, ("L2",), True),
        (["L1", "L2"], True, ("L3",), False),
        (["L1", "L2"], False, ("L1",), True),
        (["L1", "L2"], False, ("L1", "L3"), True),
        (["L1", "L2"], True, ("L3", "L2"), True),
    ],
)
def test_object_matches_true_missing_is_or_with_selected_locations(
    locations, location_missing, selected, expected
):
    obj = _filter_object(locations)
    assert (
        _object_matches(
            obj,
            q=None,
            has_pallet=None,
            location_missing=location_missing,
            actual_storage_locations=selected,
            delivery_note_nos=(),
            import_ids=(),
        )
        is expected
    )


def test_selected_location_is_not_swallowed_by_location_missing(client, auth_headers):
    _register_all_for_objects(client, auth_headers)
    objects = _objects(client, auth_headers, limit=200)
    p1 = _object(objects, object_type="PALLET", pallet_no="P-STK-1")
    p2 = _object(objects, object_type="PALLET", pallet_no="P-STK-2")
    p3 = _object(objects, object_type="PALLET", pallet_no="P-STK-3")
    drawing_nop = _object(objects, object_type="DRAWING", drawing_no="D-NOP")
    manual = _object(objects, object_type="MANUAL", item_name="人工物")

    # The single-value field is null for p1, but its actual_storage_locations
    # list is non-empty: it is a located multi-location object, not "missing".
    assert p1["actual_storage_location"] is None
    assert p1["actual_storage_locations"] == ["LOC-A", "LOC-B"]
    assert _objects(
        client, auth_headers, location_missing="true", limit=200
    )["total"] == 0

    for location in ("LOC-A", "LOC-B"):
        selected = _objects(
            client,
            auth_headers,
            actual_storage_location=location,
            location_missing="true",
            limit=200,
        )
        assert selected["total"] == 1
        assert selected["objects"][0]["object_id"] == p1["object_id"]
        selected_without_missing = _objects(
            client,
            auth_headers,
            actual_storage_location=location,
            location_missing="false",
            limit=200,
        )
        assert {
            obj["object_id"] for obj in selected_without_missing["objects"]
        } == {p1["object_id"]}

    combined = _objects(
        client,
        auth_headers,
        actual_storage_location=["LOC-A", "LOC-F"],
        location_missing="true",
        limit=200,
    )
    assert combined["total"] == 2
    assert {obj["object_id"] for obj in combined["objects"]} == {
        p1["object_id"],
        p3["object_id"],
    }

    # No missing objects were invented by the location_missing flag, and the
    # default and location_missing=false without selections stay unfiltered.
    assert _objects(client, auth_headers, limit=200)["total"] == 5
    assert _objects(
        client, auth_headers, location_missing="false", limit=200
    )["total"] == 5
    assert {obj["object_id"] for obj in objects["objects"]} == {
        p1["object_id"],
        p2["object_id"],
        p3["object_id"],
        drawing_nop["object_id"],
        manual["object_id"],
    }


def test_search_percent_and_underscore_are_literals(client, auth_headers):
    rows = [
        drawing._row(
            送货单号="DN-LIT-B164",
            ship_no="H-LIT",
            托盘号="P-LITERAL-PCT",
            托盘描述="含%规格",
            图号="D-LIT-1",
            物资名称="百分号物资",
            到货数量=1,
        ),
        drawing._row(
            送货单号="DN-LIT-B164",
            ship_no="H-LIT",
            托盘号="P-LITERAL-UNDER",
            托盘描述="含_规格",
            图号="D-LIT-2",
            物资名称="下划线物资",
            到货数量=1,
        ),
        drawing._row(
            送货单号="DN-LIT-B164",
            ship_no="H-LIT",
            托盘号="P-LITERAL-PLAIN",
            托盘描述="含X规格",
            图号="D-LIT-3",
            物资名称="普通物资",
            到货数量=1,
        ),
    ]
    drawing._import_rows(
        client, auth_headers, rows, filename="B164-literals.xlsx"
    )
    session_id = drawing._open_ok(
        client, auth_headers, "DN-LIT-B164"
    )["session"]["session_id"]
    for pallet_no, spec in (
        ("P-LITERAL-PCT", "含%规格"),
        ("P-LITERAL-UNDER", "含_规格"),
        ("P-LITERAL-PLAIN", "含X规格"),
    ):
        response = drawing._register(
            client,
            auth_headers,
            session_id,
            drawing._pallet_payload(
                pallet_no,
                "1",
                ship="H-LIT",
                material_spec=spec,
                location="LOC-LIT-1",
            ),
        )
        assert response.status_code == 201, response.get_json()

    all_objects = _objects(
        client, auth_headers, q="h-lit", limit=200
    )
    by_pallet = {obj["pallet_no"]: obj for obj in all_objects["objects"]}
    assert set(by_pallet) == {
        "P-LITERAL-PCT",
        "P-LITERAL-UNDER",
        "P-LITERAL-PLAIN",
    }
    for query, pallet_no in (
        ("%", "P-LITERAL-PCT"),
        ("%%", None),
        ("_", "P-LITERAL-UNDER"),
        ("__", None),
        ("x规格", "P-LITERAL-PLAIN"),
    ):
        found = _objects(client, auth_headers, q=query, limit=200)
        assert found["total"] == (0 if pallet_no is None else 1), query
        if pallet_no is not None:
            assert found["objects"][0]["pallet_no"] == pallet_no, query


def _assert_list_and_location_totals_reconcile(
    client, headers, *, base_query
):
    listed = _objects(
        client, headers, limit=200, **base_query
    )
    located = _locations(client, headers, **base_query)
    objects = listed["objects"]
    buckets = located["locations"]
    assert listed["total"] == len(objects)
    assert located["total"] == len(buckets)
    assert sum(
        (Decimal(obj["actual_quantity_total"]) for obj in objects), Decimal("0")
    ) == sum(
        (Decimal(bucket["actual_quantity_total"]) for bucket in buckets),
        Decimal("0"),
    )
    assert sum(obj["item_count"] for obj in objects) == sum(
        bucket["item_count"] for bucket in buckets
    )
    bucket_by_location = {
        bucket["actual_storage_location"]: bucket for bucket in buckets
    }
    assert set(bucket_by_location) == {
        location
        for obj in objects
        for location in obj["actual_storage_locations"]
    }
    for location, bucket in bucket_by_location.items():
        matched = _objects(
            client,
            headers,
            actual_storage_location=[location],
            limit=200,
            **base_query,
        )
        assert matched["total"] == bucket["object_count"] == len(matched["objects"])


def test_multi_value_or_cross_dimension_and_and_totals_reconcile(
    client, auth_headers
):
    imported, import2, _first_session, _second_session = (
        _register_all_for_objects(client, auth_headers)
    )
    every = _objects(client, auth_headers, limit=200)
    p1 = _object(every, object_type="PALLET", pallet_no="P-STK-1")
    p2 = _object(every, object_type="PALLET", pallet_no="P-STK-2")
    p3 = _object(every, object_type="PALLET", pallet_no="P-STK-3")
    d_nop = _object(every, object_type="DRAWING", drawing_no="D-NOP")
    manual = _object(every, object_type="MANUAL", item_name="人工物")
    all_ids = {
        p1["object_id"],
        p2["object_id"],
        p3["object_id"],
        d_nop["object_id"],
        manual["object_id"],
    }
    assert every["total"] == len(every["objects"]) == len(all_ids) == 5

    # Same-dimension OR, including two locations of the same object: it
    # appears once, never once per matching location.
    both_locations = _objects(
        client,
        auth_headers,
        actual_storage_location=["LOC-A", "LOC-B"],
        limit=200,
    )
    assert both_locations["total"] == len(both_locations["objects"]) == 1
    assert both_locations["objects"][0]["object_id"] == p1["object_id"]
    two_location_or = _objects(
        client,
        auth_headers,
        actual_storage_location=["LOC-A", "LOC-F"],
        limit=200,
    )
    assert two_location_or["total"] == len(two_location_or["objects"]) == 2
    assert {obj["object_id"] for obj in two_location_or["objects"]} == {
        p1["object_id"],
        p3["object_id"],
    }
    assert _objects(
        client,
        auth_headers,
        delivery_note_no=["DN-STK-1", "DN-STK-2"],
        limit=200,
    )["total"] == 5
    assert {
        obj["object_id"]
        for obj in _objects(
            client,
            auth_headers,
            import_id=[imported["import_id"], import2["import_id"]],
            limit=200,
        )["objects"]
    } == all_ids

    # Cross-dimension AND: selected locations OR among themselves, then
    # intersected with pallet flag, note, import and q.
    assert {
        obj["object_id"]
        for obj in _objects(
            client,
            auth_headers,
            actual_storage_location=["LOC-A", "LOC-F"],
            has_pallet="true",
            limit=200,
        )["objects"]
    } == {p1["object_id"], p3["object_id"]}
    exact = _objects(
        client,
        auth_headers,
        actual_storage_location=["LOC-A", "LOC-B"],
        has_pallet="true",
        delivery_note_no=["DN-STK-2"],
        import_id=[imported["import_id"]],
        q="P-STK-1",
        limit=200,
    )
    assert exact["total"] == len(exact["objects"]) == 1
    assert exact["objects"][0]["object_id"] == p1["object_id"]
    empty = _objects(
        client,
        auth_headers,
        actual_storage_location=["LOC-C"],
        delivery_note_no=["DN-STK-2"],
        limit=200,
    )
    assert empty["total"] == 0 and empty["objects"] == []

    for base_query in (
        {},
        {"q": "规格甲"},
        {"has_pallet": "true"},
        {"has_pallet": "false"},
        {"delivery_note_no": ["DN-STK-1", "DN-STK-2"]},
        {
            "import_id": [
                imported["import_id"],
                import2["import_id"],
            ]
        },
    ):
        _assert_list_and_location_totals_reconcile(
            client, auth_headers, base_query=base_query
        )


def test_same_ship_pallet_location_in_two_warehouses_do_not_mix(
    client, auth_headers
):
    for warehouse_id, note, quantity in (
        (1, "DN-XW-HOME", 2),
        (2, "DN-XW-FOREIGN", 7),
    ):
        drawing._import_rows(
            client,
            auth_headers,
            [
                drawing._row(
                    送货单号=note,
                    ship_no="H-XW-SAME",
                    托盘号="P-XW-SAME",
                    托盘描述="同号规格",
                    图号="D-XW-SAME",
                    物资名称="同号物资",
                    到货数量=quantity,
                )
            ],
            filename=f"B164-cross-warehouse-{warehouse_id}.xlsx",
            warehouse_id=warehouse_id,
        )
    session_wh1 = drawing._open_ok(
        client, auth_headers, "DN-XW-HOME"
    )["session"]["session_id"]
    assert drawing._register(
        client,
        auth_headers,
        session_wh1,
        drawing._pallet_payload(
            "P-XW-SAME",
            "2",
            ship="H-XW-SAME",
            material_spec="同号规格",
            location="LOC-XW-SAME",
        ),
    ).status_code == 201
    opened_wh2 = drawing._open(
        client, auth_headers, "DN-XW-FOREIGN", warehouse_id=2
    )
    assert opened_wh2.status_code == 201, opened_wh2.get_json()
    session_wh2 = opened_wh2.get_json()["session"]["session_id"]
    assert drawing._register(
        client,
        auth_headers,
        session_wh2,
        drawing._pallet_payload(
            "P-XW-SAME",
            "7",
            ship="H-XW-SAME",
            material_spec="同号规格",
            location="LOC-XW-SAME",
        ),
    ).status_code == 201

    results = {}
    for warehouse_id, quantity in ((1, "2.0000"), (2, "7.0000")):
        query = {
            "warehouse_id": warehouse_id,
            "actual_storage_location": "LOC-XW-SAME",
            "q": "LOC-XW-SAME",
            "limit": 200,
        }
        found = _objects(client, auth_headers, **query)
        assert found["warehouse_id"] == warehouse_id
        assert found["total"] == len(found["objects"]) == 1
        obj = found["objects"][0]
        assert obj["ship_no"] == "H-XW-SAME"
        assert obj["pallet_no"] == "P-XW-SAME"
        assert obj["actual_storage_locations"] == ["LOC-XW-SAME"]
        assert obj["actual_storage_location"] == "LOC-XW-SAME"
        assert obj["actual_quantity_total"] == quantity
        locations = _locations(
            client,
            auth_headers,
            warehouse_id=warehouse_id,
            q="LOC-XW-SAME",
        )
        assert locations["warehouse_id"] == warehouse_id
        assert locations["total"] == 1
        assert locations["locations"][0]["object_count"] == 1
        assert locations["locations"][0]["actual_storage_location"] == "LOC-XW-SAME"
        assert locations["locations"][0]["actual_quantity_total"] == quantity
        results[warehouse_id] = obj

    assert results[1]["object_id"] != results[2]["object_id"]
    # Each warehouse sees one row; the same business keys in the other
    # warehouse are not added to totals or location summaries.

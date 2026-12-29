"""B214: in-stock column filters and read-only CSV export."""

from __future__ import annotations

import csv
import io
import re

from services.shipyard.prewarehouse_in_stock_service import (
    IN_STOCK_EXPORT_HEADERS,
)
from tests.shipyard import test_prewarehouse_drawing_count_instock as instock
from tests.shipyard import test_prewarehouse_drawing_counting as drawing
from tests.shipyard import test_prewarehouse_outbound as outbound
from tests.shipyard import test_prewarehouse_outbound_withdraw as withdraw
from tests.shipyard import test_prewarehouse_stock_moves as stock_moves


OBJECTS_URL = "/api/shipyard/prewarehouse/in-stock-objects"
LOCATIONS_URL = "/api/shipyard/prewarehouse/in-stock-locations"
EXPORT_URL = "/api/shipyard/prewarehouse/in-stock-objects/export"

TABLES = (
    "shipyard_prewarehouse_drawing_count_receipts",
    "shipyard_prewarehouse_drawing_count_events",
    "shipyard_prewarehouse_drawing_count_sessions",
    "shipyard_prewarehouse_outbound_orders",
    "shipyard_prewarehouse_outbound_order_lines",
    "shipyard_prewarehouse_outbound_confirmations",
    "shipyard_prewarehouse_outbound_allocations",
    "shipyard_prewarehouse_stock_moves",
    "shipyard_prewarehouse_outbound_withdrawals",
    "shipyard_prewarehouse_outbound_withdrawal_items",
    "shipyard_prewarehouse_daily_need_outbound_links",
    "audit_log",
)


def _export(client, headers, **query):
    query.setdefault("warehouse_id", 1)
    return client.get(EXPORT_URL, query_string=query, headers=headers)


def _csv_rows(text):
    assert text.startswith("\ufeff")
    return list(csv.reader(io.StringIO(text[1:], newline="")))


def _expected_rows(objects, *, warehouse_id=1):
    rows = []
    for obj in objects:
        current_locations = "、".join(obj["actual_storage_locations"])
        original_locations = "、".join(
            sorted(
                {
                    receipt["actual_storage_location"]
                    for spec in obj["specifications"]
                    for receipt in spec["receipts"]
                    if receipt["actual_storage_location"]
                }
            )
        )
        delivery_notes = "、".join(obj["delivery_note_nos"])
        import_ids = "、".join(obj["import_ids"])
        for spec in obj["specifications"]:
            rows.append(
                [
                    str(warehouse_id),
                    obj["object_id"],
                    obj["object_type"],
                    obj["ship_no"] or "",
                    obj["pallet_no"] or "",
                    obj["drawing_no"] or "",
                    obj["item_name"] or "",
                    spec["material_spec"] or "",
                    spec["actual_quantity"],
                    spec["outbound_quantity"],
                    spec["withdrawn_quantity"],
                    spec["remaining_quantity"],
                    spec["stock_status"],
                    current_locations,
                    original_locations,
                    delivery_notes,
                    import_ids,
                ]
            )
    return rows


def _counts():
    return {
        table: drawing._sql_one(f"SELECT COUNT(*) FROM {table}")[0]
        for table in TABLES
    }


def test_export_permissions_scope_and_validation(client, auth_headers, app):
    instock._register_all_for_objects(client, auth_headers)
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

    ok = _export(client, viewer)
    assert ok.status_code == 200
    assert ok.data.startswith(b"\xef\xbb\xbf")
    assert len(_csv_rows(ok.data.decode("utf-8"))) > 1

    anonymous = app.test_client().get(
        EXPORT_URL, query_string={"warehouse_id": 1}
    )
    assert anonymous.status_code == 401
    assert (
        client.get(
            EXPORT_URL, query_string={"warehouse_id": 1}, headers=no_page
        ).status_code
        == 403
    )
    assert (
        client.get(
            EXPORT_URL, query_string={"warehouse_id": 1}, headers=scoped_other
        ).status_code
        == 403
    )
    foreign_warehouse = _export(client, scoped_other, warehouse_id=2)
    assert foreign_warehouse.status_code == 200
    assert _csv_rows(foreign_warehouse.data.decode("utf-8")) == [
        list(IN_STOCK_EXPORT_HEADERS)
    ]

    for query in (
        {},
        {"warehouse_id": "abc"},
        {"warehouse_id": 1, "has_pallet": "maybe"},
        {"warehouse_id": 1, "location_missing": "maybe"},
        {"warehouse_id": 1, "import_id": "not-a-uuid"},
    ):
        response = client.get(
            EXPORT_URL, query_string=query, headers=auth_headers
        )
        assert response.status_code == 400, (query, response.get_json())

    # Unknown query parameters keep the existing lenient behavior.
    unknown = client.get(
        EXPORT_URL,
        query_string={"warehouse_id": 1, "unknown_filter": "ignored"},
        headers=auth_headers,
    )
    assert unknown.status_code == 200

    for field, max_length in (
        ("ship_no", 255),
        ("pallet_no", 128),
        ("drawing_no", 255),
        ("item_name", 500),
        ("material_spec", 500),
    ):
        accepted = client.get(
            EXPORT_URL,
            query_string={"warehouse_id": 1, field: "x" * max_length},
            headers=auth_headers,
        )
        assert accepted.status_code == 200, (field, accepted.get_json())
        for url in (OBJECTS_URL, LOCATIONS_URL, EXPORT_URL):
            response = client.get(
                url,
                query_string={"warehouse_id": 1, field: "x" * (max_length + 1)},
                headers=auth_headers,
            )
            assert response.status_code == 422, (url, field, response.get_json())
            body = response.get_json()
            assert body["error"] == "prewarehouse_in_stock_invalid"
            assert body["field"] == field


def test_column_filters_are_case_insensitive_or_and_cross_field_and_ignore_empty(
    client, auth_headers
):
    instock._register_all_for_objects(client, auth_headers)
    baseline = instock._objects(client, auth_headers, limit=200)
    assert baseline["total"] == 5
    p1 = next(
        obj
        for obj in baseline["objects"]
        if obj["object_type"] == "PALLET" and obj["pallet_no"] == "P-STK-1"
    )

    by_pallet = instock._objects(client, auth_headers, pallet_no="p-stk-1")
    assert by_pallet["total"] == 1
    assert by_pallet["objects"][0] == p1

    # Repeated text values are OR; blank values are ignored.
    assert instock._objects(client, auth_headers, ship_no="h-stk")["total"] == 5
    assert (
        instock._objects(client, auth_headers, ship_no=["nope", "h-other"])[
            "total"
        ]
        == 0
    )
    assert (
        instock._objects(client, auth_headers, pallet_no=["nope", "p-stk-3"])[
            "total"
        ]
        == 1
    )
    assert (
        instock._objects(client, auth_headers, pallet_no=[" ", "p-stk-2"])[
            "total"
        ]
        == 1
    )

    # Column-scoped matching is not a full-record q search: D-ONE/Alpha exist
    # on pallet source rows but not on the corresponding object columns.
    assert instock._objects(client, auth_headers, drawing_no="d-nop")[
        "total"
    ] == 1
    assert instock._objects(client, auth_headers, drawing_no="d-one")[
        "total"
    ] == 0
    assert instock._objects(client, auth_headers, q="D-ONE", limit=200)[
        "total"
    ] > 0
    by_item = instock._objects(client, auth_headers, item_name="人工物")
    assert by_item["total"] == 1
    assert by_item["objects"][0]["object_type"] == "MANUAL"
    assert instock._objects(client, auth_headers, item_name="人工")[
        "total"
    ] == 0
    assert instock._objects(client, auth_headers, item_name="alpha")[
        "total"
    ] == 0
    assert instock._objects(client, auth_headers, q="Alpha", limit=200)[
        "total"
    ] > 0

    # material_spec is an object-level filter: the response still carries every
    # specification of the matched object.
    by_spec = instock._objects(client, auth_headers, material_spec="规格乙")
    assert by_spec["total"] == 1
    assert by_spec["objects"][0] == p1
    assert {
        spec["material_spec"] for spec in by_spec["objects"][0]["specifications"]
    } == {"规格甲", "规格乙"}
    assert len(by_spec["objects"][0]["specifications"]) == 2
    by_spec_or = instock._objects(
        client, auth_headers, material_spec=["图规格", "人工规格"]
    )
    assert {
        obj["object_type"] for obj in by_spec_or["objects"]
    } == {"DRAWING", "MANUAL"}
    assert instock._objects(client, auth_headers, material_spec="规格")[
        "total"
    ] == 0
    assert instock._objects(client, auth_headers, material_spec="规格甲")[
        "total"
    ] == 3

    # Different parameters are AND; the same parameter's values are OR.
    cross = instock._objects(
        client,
        auth_headers,
        object_type="PALLET",
        pallet_no="p-stk-1",
        ship_no="h-stk",
        material_spec="规格乙",
    )
    assert [obj["object_id"] for obj in cross["objects"]] == [p1["object_id"]]
    assert (
        instock._objects(
            client,
            auth_headers,
            object_type="PALLET",
            pallet_no="p-stk-1",
            ship_no="h-stk",
            material_spec="图规格",
        )["total"]
        == 0
    )

    # Blank/whitespace values in every new parameter are ignored.
    empty_values = instock._objects(
        client,
        auth_headers,
        limit=200,
        ship_no="",
        pallet_no="   ",
        drawing_no="",
        item_name="   ",
        material_spec="",
        object_type="",
        stock_status=" ",
    )
    assert empty_values["total"] == 5
    assert empty_values["objects"] == baseline["objects"]


def test_enum_filters_pagination_and_location_summary_share_filters(
    client, auth_headers
):
    outbound._seed_standard_stock(client, auth_headers)
    baseline = instock._objects(client, auth_headers, limit=200)
    p1 = outbound._object_by_type(baseline, "PALLET", pallet_no="P-1")
    p2 = outbound._object_by_type(baseline, "PALLET", pallet_no="P-2")
    drawing_obj = outbound._object_by_type(
        baseline, "DRAWING", drawing_no="D-DRAW"
    )
    manual_obj = outbound._object_by_type(
        baseline, "MANUAL", item_name="人工物"
    )

    # PARTIAL_OUT on P-1 (2 of 8 for 规格甲) and OUTBOUND on P-2.
    partial_order = outbound._create_ok(
        client,
        auth_headers,
        lines=[
            outbound._line(
                pallet_no="  ",
                material_spec="规格甲",
                requested_quantity="8",
            )
        ],
    )
    partial_photo = outbound._upload_ok(
        client, auth_headers, partial_order["order_id"]
    )
    outbound._confirm_ok(
        client,
        auth_headers,
        partial_order["order_id"],
        partial_order["lines"][0]["line_id"],
        photos=[partial_photo["photo_id"]],
        mode="SPEC",
        allocations=[
            {
                "object_id": p1["object_id"],
                "material_spec": "规格甲",
                "quantity": "2",
            }
        ],
    )
    withdraw._completed(client, auth_headers, pallet="P-2", requested="7")

    def listed(**query):
        return instock._objects(client, auth_headers, limit=200, **query)

    partial = listed(stock_status="PARTIAL_OUT")
    assert [obj["object_id"] for obj in partial["objects"]] == [p1["object_id"]]
    assert partial["objects"][0]["stock_status"] == "PARTIAL_OUT"
    assert [obj["object_id"] for obj in listed(stock_status="OUTBOUND")["objects"]] == [
        p2["object_id"]
    ]
    assert {
        obj["object_id"] for obj in listed(stock_status="IN_STOCK")["objects"]
    } == {drawing_obj["object_id"], manual_obj["object_id"]}
    assert {
        obj["object_id"]
        for obj in listed(stock_status=["OUTBOUND", "IN_STOCK"])["objects"]
    } == {
        p2["object_id"],
        drawing_obj["object_id"],
        manual_obj["object_id"],
    }
    assert {
        obj["object_id"]
        for obj in listed(object_type=["PALLET", "MANUAL"])["objects"]
    } == {p1["object_id"], p2["object_id"], manual_obj["object_id"]}
    assert [
        obj["object_id"]
        for obj in listed(object_type="PALLET", stock_status="OUTBOUND")[
            "objects"
        ]
    ] == [p2["object_id"]]

    # Invalid enum values are 422 with the same shell/field on all three reads.
    for url in (OBJECTS_URL, LOCATIONS_URL, EXPORT_URL):
        for field, value in (
            ("object_type", "pallet"),
            ("object_type", "OTHER"),
            ("stock_status", "in_stock"),
            ("stock_status", "SOLD"),
        ):
            response = client.get(
                url,
                query_string={"warehouse_id": 1, field: value},
                headers=auth_headers,
            )
            assert response.status_code == 422, (url, field, value)
            body = response.get_json()
            assert body["error"] == "prewarehouse_in_stock_invalid"
            assert body["field"] == field

    # total and pagination use the filtered object set, not the pre-filter set.
    full = listed(object_type="PALLET", material_spec="规格甲")
    assert {obj["object_id"] for obj in full["objects"]} == {
        p1["object_id"],
        p2["object_id"],
    }
    assert full["total"] == 2
    page1 = instock._objects(
        client,
        auth_headers,
        object_type="PALLET",
        material_spec="规格甲",
        limit=1,
        offset=0,
    )
    page2 = instock._objects(
        client,
        auth_headers,
        object_type="PALLET",
        material_spec="规格甲",
        limit=1,
        offset=1,
    )
    assert page1["total"] == page2["total"] == 2
    assert [obj["object_id"] for obj in page1["objects"]] == [
        full["objects"][0]["object_id"]
    ]
    assert [obj["object_id"] for obj in page2["objects"]] == [
        full["objects"][1]["object_id"]
    ]

    locations = instock._locations(
        client, auth_headers, object_type="PALLET", material_spec="规格甲"
    )
    assert locations["total"] == 4
    by_location = {
        entry["actual_storage_location"]: entry
        for entry in locations["locations"]
    }
    assert set(by_location) == {"LOC-A", "LOC-B", "LOC-C", "LOC-D"}
    assert {
        location: entry["actual_quantity_total"]
        for location, entry in by_location.items()
    } == {
        "LOC-A": "5.0000",
        "LOC-B": "3.0000",
        "LOC-C": "7.0000",
        "LOC-D": "3.0000",
    }
    assert all(
        entry["object_count"] == 1 for entry in locations["locations"]
    )

    # A material_spec match keeps every receipt location of the whole object,
    # including LOC-B whose only receipt is for 规格乙.
    all_spec_locations = instock._locations(
        client, auth_headers, material_spec="规格甲"
    )
    assert all_spec_locations["total"] == 6
    spec_by_location = {
        entry["actual_storage_location"]: entry
        for entry in all_spec_locations["locations"]
    }
    assert spec_by_location["LOC-B"]["actual_quantity_total"] == "3.0000"
    assert spec_by_location["LOC-F"]["actual_quantity_total"] == "2.0000"

    only_p2_locations = instock._locations(
        client, auth_headers, pallet_no="p-2"
    )
    assert only_p2_locations["total"] == 1
    assert only_p2_locations["locations"][0] == {
        "actual_storage_location": "LOC-C",
        "object_count": 1,
        "item_count": 1,
        "actual_quantity_total": "7.0000",
    }


def test_export_csv_headers_bom_quoting_empty_spec_and_row_per_spec(
    client, auth_headers
):
    special_spec = '规格"A",乙\n行'
    special_item = '人工,物"名称'
    drawing._import_rows(
        client,
        auth_headers,
        [
            drawing._row(
                送货单号="DN-CSV-1",
                ship_no="H-CSV",
                托盘号="P-CSV-1",
                托盘描述=special_spec,
                图号="D-CSV",
                物资名称=special_item,
                到货数量=5,
            ),
            drawing._row(
                送货单号="DN-CSV-1",
                ship_no="H-CSV",
                托盘号="/",
                托盘描述="",
                图号=None,
                物资名称=special_item,
                到货数量=2,
            ),
        ],
        filename="B214-csv.xlsx",
    )
    session_id = drawing._open_ok(client, auth_headers, "DN-CSV-1")["session"][
        "session_id"
    ]
    for payload in (
        drawing._pallet_payload(
            "P-CSV-1",
            "5",
            ship="H-CSV",
            material_spec=special_spec,
            location="LOC-CSV-1",
        ),
        drawing._manual_payload(
            special_item,
            "2",
            ship="H-CSV",
            material_spec=None,
            location="LOC-CSV-2",
        ),
    ):
        registered = drawing._register(
            client, auth_headers, session_id, payload
        )
        assert registered.status_code == 201, registered.get_json()
    assert drawing._close(client, auth_headers, session_id).status_code == 200

    listed = instock._objects(client, auth_headers, limit=200)
    assert listed["total"] == 2
    response = _export(client, auth_headers)
    assert response.status_code == 200
    assert response.headers["Content-Type"] == "text/csv; charset=utf-8"
    assert re.fullmatch(
        r'attachment; filename="prewarehouse-in-stock-\d{8}-\d{6}\.csv"',
        response.headers["Content-Disposition"],
    )
    assert response.headers["Cache-Control"] == "no-store"
    assert response.data.startswith(b"\xef\xbb\xbf")

    text = response.data.decode("utf-8")
    rows = _csv_rows(text)
    assert rows[0] == list(IN_STOCK_EXPORT_HEADERS)
    assert len(rows) == 3
    assert rows[1:] == _expected_rows(listed["objects"])

    by_type = {row[2]: row for row in rows[1:]}
    pallet_row = by_type["PALLET"]
    manual_row = by_type["MANUAL"]
    assert pallet_row[4:8] == ["P-CSV-1", "", "", special_spec]
    assert pallet_row[8:13] == [
        "5.0000",
        "0",
        "0",
        "5.0000",
        "IN_STOCK",
    ]
    assert pallet_row[13] == "LOC-CSV-1"
    assert pallet_row[14] == "LOC-CSV-1"
    assert manual_row[4:8] == ["", "", special_item, ""]
    assert manual_row[8:13] == [
        "2.0000",
        "0",
        "0",
        "2.0000",
        "IN_STOCK",
    ]
    assert manual_row[13] == "LOC-CSV-2"
    assert manual_row[14] == "LOC-CSV-2"
    # Quotes, comma and newline are RFC 4180 escaped inside quoted fields, and
    # records are terminated by CRLF.
    assert '"规格""A"",乙\n行"' in text
    assert '"人工,物""名称"' in text
    assert text.endswith("\r\n")


def test_export_uses_same_filters_ignores_pagination_and_is_read_only(
    client, auth_headers
):
    imported, import2, _, _ = instock._register_all_for_objects(
        client, auth_headers
    )
    listed_all = instock._objects(client, auth_headers, limit=200)
    counts_before = _counts()
    list_before = listed_all

    # limit/offset apply to the list but are ignored by export.
    filters = {
        "object_type": ["PALLET", "DRAWING"],
        "ship_no": "h-stk",
    }
    filtered_all = instock._objects(
        client, auth_headers, limit=200, **filters
    )
    filtered_page = instock._objects(
        client, auth_headers, limit=1, offset=1, **filters
    )
    assert filtered_all["total"] == filtered_page["total"] == 4
    assert len(filtered_page["objects"]) == 1
    exported = _export(client, auth_headers, limit=1, offset=1, **filters)
    assert exported.status_code == 200
    rows = _csv_rows(exported.data.decode("utf-8"))
    assert rows[0] == list(IN_STOCK_EXPORT_HEADERS)
    assert rows[1:] == _expected_rows(filtered_all["objects"])
    assert len(rows[1:]) > len(filtered_page["objects"])

    # A material_spec match still exports every specification row of the object.
    by_spec = instock._objects(
        client, auth_headers, limit=200, material_spec="规格乙"
    )
    assert by_spec["total"] == 1
    spec_rows = _csv_rows(
        _export(client, auth_headers, material_spec="规格乙").data.decode(
            "utf-8"
        )
    )
    assert spec_rows[1:] == _expected_rows(by_spec["objects"])
    assert len(spec_rows) == 3
    assert {row[7] for row in spec_rows[1:]} == {"规格甲", "规格乙"}

    # Existing filters behave the same on export and are not paginated.
    import_ids = [imported["import_id"], import2["import_id"]]
    for query in (
        {"has_pallet": "true"},
        {"has_pallet": "false"},
        {"q": "Alpha"},
        {"delivery_note_no": ["DN-STK-1", "DN-STK-2"]},
        {"actual_storage_location": ["LOC-A", "LOC-F"]},
        {"import_id": import_ids},
        {"location_missing": "true"},
    ):
        expected = instock._objects(
            client, auth_headers, limit=200, **query
        )["objects"]
        exported_rows = _csv_rows(
            _export(
                client, auth_headers, limit=1, offset=5, **query
            ).data.decode("utf-8")
        )
        assert exported_rows[1:] == _expected_rows(expected), query

    empty = _export(client, auth_headers, ship_no="NO-SUCH-SHIP")
    assert empty.status_code == 200
    assert empty.data.startswith(b"\xef\xbb\xbf")
    assert _csv_rows(empty.data.decode("utf-8")) == [
        list(IN_STOCK_EXPORT_HEADERS)
    ]

    # Export is read-only: no receipts, stock rows, orders, links or audits
    # change and subsequent list reads are identical.
    assert _counts() == counts_before
    assert instock._objects(client, auth_headers, limit=200) == list_before


def test_export_current_location_after_move_and_withdraw_keeps_original_receipt_locations(
    client, auth_headers
):
    outbound._seed_standard_stock(client, auth_headers)
    p1 = outbound._object_by_type(
        instock._objects(client, auth_headers, limit=200),
        "PALLET",
        pallet_no="P-1",
    )
    moved = stock_moves._move(
        client, auth_headers, p1["object_id"], {"to_location": "LOC-MOVED"}
    )
    assert moved.status_code == 201, moved.get_json()

    # Withdraw P-2 back to LOC-RETURN (net outbound 0, full withdrawal 7).
    order = withdraw._completed(
        client, auth_headers, pallet="P-2", requested="7"
    )
    p2_id = order["allocations"][0]["object_id"]
    response = withdraw._withdraw(
        client,
        auth_headers,
        order["order_id"],
        withdraw._body(
            targets=[{"object_id": p2_id, "to_location": "LOC-RETURN"}]
        ),
    )
    assert response.status_code == 201, response.get_json()

    p1_rows = _csv_rows(
        _export(client, auth_headers, pallet_no="p-1").data.decode("utf-8")
    )
    assert len(p1_rows) == 3
    assert {row[7] for row in p1_rows[1:]} == {"规格甲", "规格乙"}
    by_spec = {row[7]: row for row in p1_rows[1:]}
    for row in by_spec.values():
        assert row[13] == "LOC-MOVED"
        assert row[14] == "LOC-A、LOC-B、LOC-D"
        assert row[15] == "DN-B169-STD-A、DN-B169-STD-B"
    assert by_spec["规格甲"][8:13] == [
        "8.0000",
        "0",
        "0",
        "8.0000",
        "IN_STOCK",
    ]
    assert by_spec["规格乙"][8:13] == [
        "3.0000",
        "0",
        "0",
        "3.0000",
        "IN_STOCK",
    ]

    p2_rows = _csv_rows(
        _export(client, auth_headers, pallet_no="p-2").data.decode("utf-8")
    )
    assert len(p2_rows) == 2
    row = p2_rows[1]
    assert row[7] == "规格甲"
    assert row[8:13] == [
        "7.0000",
        "0",
        "7.0000",
        "7.0000",
        "IN_STOCK",
    ]
    assert row[13] == "LOC-RETURN"
    assert row[14] == "LOC-C"
    assert row[15] == "DN-B169-STD-A"

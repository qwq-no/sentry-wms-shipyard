"""B229: filter options and exact multi-value column filters."""

from __future__ import annotations

from tests.shipyard import test_prewarehouse_daily_needs as daily
from tests.shipyard import test_prewarehouse_drawing_count_instock as instock
from tests.shipyard import test_prewarehouse_drawing_counting as drawing
from tests.shipyard import test_prewarehouse_in_stock_export as in_stock_export
from tests.shipyard import test_prewarehouse_outbound as outbound
from tests.shipyard import test_prewarehouse_outbound_withdraw as withdraw
from tests.shipyard import test_prewarehouse_stock_moves as stock_moves


IN_STOCK_OPTIONS_URL = (
    "/api/shipyard/prewarehouse/in-stock-objects/filter-options"
)
DAILY_OPTIONS_URL = "/api/shipyard/prewarehouse/daily-needs/filter-options"
DAILY_NEEDS_URL = daily.NEEDS


def _options(client, headers, url, *, warehouse_id=1):
    return client.get(
        url,
        query_string={"warehouse_id": warehouse_id},
        headers=headers,
    )


def _daily_list(client, headers, **query):
    query.setdefault("warehouse_id", 1)
    return client.get(
        DAILY_NEEDS_URL, query_string=query, headers=headers
    )


def _sorted_unique(values):
    assert values == sorted(values)
    assert len(values) == len(set(values))


def _seed_boundary_stock(client, auth_headers):
    note = "DN-B229-EXACT"
    rows = [
        drawing._row(
            送货单号=note,
            ship_no="H14",
            托盘号="P-14",
            托盘描述="规格甲",
            图号="D-14",
            物资名称="物资14",
            到货数量=1,
        ),
        drawing._row(
            送货单号=note,
            ship_no="H1405",
            托盘号="P-1405",
            托盘描述="规格甲",
            图号="D-1405",
            物资名称="物资1405",
            到货数量=2,
        ),
    ]
    drawing._import_rows(
        client, auth_headers, rows, filename="B229-exact-boundary.xlsx"
    )
    session_id = drawing._open_ok(client, auth_headers, note)["session"][
        "session_id"
    ]
    for payload in (
        drawing._pallet_payload(
            "P-14", "1", ship="H14", material_spec="规格甲", location="LOC-14"
        ),
        drawing._pallet_payload(
            "P-1405",
            "2",
            ship="H1405",
            material_spec="规格甲",
            location="LOC-1405",
        ),
    ):
        response = drawing._register(client, auth_headers, session_id, payload)
        assert response.status_code == 201, response.get_json()
    closed = drawing._close(client, auth_headers, session_id)
    assert closed.status_code == 200, closed.get_json()


def test_in_stock_filter_options_values_dedupe_sort_and_read_only(
    client, auth_headers
):
    imported, import2, _first_session, _second_session = (
        instock._register_all_for_objects(client, auth_headers)
    )
    counts_before = in_stock_export._counts()
    response = _options(client, auth_headers, IN_STOCK_OPTIONS_URL)
    assert response.status_code == 200, response.get_json()
    body = response.get_json()
    assert set(body) == {
        "warehouse_id",
        "ship_no",
        "pallet_no",
        "drawing_no",
        "item_name",
        "material_spec",
        "object_type",
        "stock_status",
        "delivery_note_no",
        "import_id",
        "actual_storage_location",
    }
    assert body["warehouse_id"] == 1
    assert body["ship_no"] == ["H-STK"]
    assert body["pallet_no"] == ["P-STK-1", "P-STK-2", "P-STK-3"]
    assert body["drawing_no"] == ["D-NOP"]
    assert body["item_name"] == ["人工物"]
    assert body["material_spec"] == sorted(
        ["规格甲", "规格乙", "图规格", "人工规格"]
    )
    assert body["object_type"] == sorted(["PALLET", "DRAWING", "MANUAL"])
    assert body["stock_status"] == sorted(
        ["IN_STOCK", "PARTIAL_OUT", "OUTBOUND"]
    )
    assert body["delivery_note_no"] == ["DN-STK-1", "DN-STK-2"]
    assert body["import_id"] == sorted(
        [imported["import_id"], import2["import_id"]]
    )
    assert body["actual_storage_location"] == [
        "LOC-A",
        "LOC-B",
        "LOC-C",
        "LOC-D",
        "LOC-E",
        "LOC-F",
    ]
    for key, value in body.items():
        if key in ("warehouse_id", "object_type", "stock_status"):
            continue
        _sorted_unique(value)
        assert all(item and item == item.strip() for item in value)
    assert in_stock_export._counts() == counts_before

    other = _options(client, auth_headers, IN_STOCK_OPTIONS_URL, warehouse_id=2)
    assert other.status_code == 200, other.get_json()
    other_body = other.get_json()
    for key in (
        "ship_no",
        "pallet_no",
        "drawing_no",
        "item_name",
        "material_spec",
        "delivery_note_no",
        "import_id",
        "actual_storage_location",
    ):
        assert other_body[key] == []
    assert other_body["object_type"] == sorted(["PALLET", "DRAWING", "MANUAL"])
    assert other_body["stock_status"] == sorted(
        ["IN_STOCK", "PARTIAL_OUT", "OUTBOUND"]
    )


def test_in_stock_filter_options_uses_current_locations_after_move_and_withdraw(
    client, auth_headers
):
    instock._register_all_for_objects(client, auth_headers)
    before = instock._objects(client, auth_headers, limit=200)
    p1 = next(
        obj
        for obj in before["objects"]
        if obj["object_type"] == "PALLET" and obj["pallet_no"] == "P-STK-1"
    )
    p2 = next(
        obj
        for obj in before["objects"]
        if obj["object_type"] == "PALLET" and obj["pallet_no"] == "P-STK-2"
    )
    moved = stock_moves._move(
        client,
        auth_headers,
        p1["object_id"],
        {"to_location": "LOC-MOVE-229", "note": "B229 filter options"},
    )
    assert moved.status_code == 201, moved.get_json()

    order = outbound._create_ok(
        client,
        auth_headers,
        lines=[
            outbound._line(
                ship_no="H-STK",
                pallet_no="P-STK-2",
                requested_quantity="2",
            )
        ],
    )
    photo = outbound._upload_ok(client, auth_headers, order["order_id"])
    outbound._confirm_ok(
        client,
        auth_headers,
        order["order_id"],
        order["lines"][0]["line_id"],
        photos=[photo["photo_id"]],
        mode="PALLET",
    )
    withdrawn = withdraw._withdraw(
        client,
        auth_headers,
        order["order_id"],
        withdraw._body(
            targets=[
                {
                    "object_id": p2["object_id"],
                    "to_location": "LOC-WITHDRAW-229",
                }
            ]
        ),
    )
    assert withdrawn.status_code in (200, 201), withdrawn.get_json()

    response = _options(client, auth_headers, IN_STOCK_OPTIONS_URL)
    assert response.status_code == 200, response.get_json()
    assert response.get_json()["actual_storage_location"] == [
        "LOC-D",
        "LOC-E",
        "LOC-F",
        "LOC-MOVE-229",
        "LOC-WITHDRAW-229",
    ]
    for old_location in ("LOC-A", "LOC-B", "LOC-C"):
        assert old_location not in response.get_json()[
            "actual_storage_location"
        ]
    assert instock._objects(
        client, auth_headers, actual_storage_location="LOC-MOVE-229"
    )["total"] == 1
    assert instock._objects(
        client, auth_headers, actual_storage_location="LOC-WITHDRAW-229"
    )["total"] == 1
    assert instock._objects(
        client, auth_headers, actual_storage_location="LOC-A"
    )["total"] == 0


def test_in_stock_exact_filters_boundary_or_and_export_summary_share(
    client, auth_headers
):
    _seed_boundary_stock(client, auth_headers)
    baseline = instock._objects(client, auth_headers, limit=200)
    assert baseline["total"] == 2
    by_ship = {
        obj["ship_no"]: obj for obj in baseline["objects"]
    }
    assert set(by_ship) == {"H14", "H1405"}

    h14 = instock._objects(client, auth_headers, ship_no="H14")
    assert h14["total"] == 1
    assert h14["objects"][0]["ship_no"] == "H14"
    assert instock._objects(client, auth_headers, ship_no="h14")[
        "total"
    ] == 1
    assert instock._objects(client, auth_headers, ship_no="H1405")[
        "total"
    ] == 1
    assert instock._objects(client, auth_headers, ship_no="H1")[
        "total"
    ] == 0
    assert instock._objects(
        client, auth_headers, ship_no=["H14", "H1405"]
    )["total"] == 2
    assert instock._objects(
        client, auth_headers, ship_no=[" ", "H14"]
    )["total"] == 1

    assert instock._objects(client, auth_headers, pallet_no="P-14")[
        "total"
    ] == 1
    assert instock._objects(client, auth_headers, pallet_no="P-1")[
        "total"
    ] == 0
    assert instock._objects(
        client, auth_headers, pallet_no=["P-14", "P-1405"]
    )["total"] == 2
    assert instock._objects(client, auth_headers, material_spec="规格甲")[
        "total"
    ] == 2
    assert instock._objects(client, auth_headers, material_spec="规格")[
        "total"
    ] == 0
    assert instock._objects(
        client, auth_headers, material_spec=["规格甲", "规格乙"]
    )["total"] == 2
    assert instock._objects(
        client,
        auth_headers,
        ship_no=["H14", "H1405"],
        pallet_no="P-14",
    )["total"] == 1
    assert instock._objects(
        client,
        auth_headers,
        ship_no="H14",
        pallet_no="P-1405",
    )["total"] == 0

    page = instock._objects(
        client,
        auth_headers,
        ship_no=["H14", "H1405"],
        limit=1,
        offset=0,
    )
    assert page["total"] == 2 and len(page["objects"]) == 1

    locations = instock._locations(client, auth_headers, ship_no="H14")
    assert locations["total"] == 1
    assert locations["locations"][0]["actual_storage_location"] == "LOC-14"
    assert locations["locations"][0]["object_count"] == 1
    assert locations["locations"][0]["item_count"] == 1
    assert locations["locations"][0]["actual_quantity_total"] == "1.0000"

    exported = in_stock_export._export(
        client, auth_headers, ship_no="H14"
    )
    assert exported.status_code == 200
    rows = in_stock_export._csv_rows(exported.data.decode("utf-8"))
    assert rows[0] == list(in_stock_export.IN_STOCK_EXPORT_HEADERS)
    assert len(rows) == 2
    assert rows[1][3] == "H14" and rows[1][4] == "P-14"
    exported_both = in_stock_export._export(
        client, auth_headers, ship_no=["H14", "H1405"]
    )
    assert len(
        in_stock_export._csv_rows(exported_both.data.decode("utf-8"))
    ) == 3


def test_in_stock_filter_options_permissions_and_validation(
    client, auth_headers, app
):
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
    audit_before = drawing._sql_one("SELECT count(*) FROM audit_log")[0]

    assert app.test_client().get(
        IN_STOCK_OPTIONS_URL, query_string={"warehouse_id": 1}
    ).status_code == 401
    assert _options(client, viewer, IN_STOCK_OPTIONS_URL).status_code == 200
    assert _options(client, no_page, IN_STOCK_OPTIONS_URL).status_code == 403
    assert (
        _options(client, scoped_other, IN_STOCK_OPTIONS_URL).status_code
        == 403
    )
    empty_other = _options(
        client, scoped_other, IN_STOCK_OPTIONS_URL, warehouse_id=2
    )
    assert empty_other.status_code == 200
    assert empty_other.get_json()["ship_no"] == []
    assert empty_other.get_json()["actual_storage_location"] == []
    for query in (
        {},
        {"warehouse_id": "abc"},
        {"warehouse_id": "1.5"},
    ):
        assert client.get(
            IN_STOCK_OPTIONS_URL, query_string=query, headers=auth_headers
        ).status_code == 400
    unknown = client.get(
        IN_STOCK_OPTIONS_URL,
        query_string={"warehouse_id": 1, "unknown_filter": "ignored"},
        headers=auth_headers,
    )
    assert unknown.status_code == 200
    assert drawing._sql_one("SELECT count(*) FROM audit_log")[0] == audit_before


def test_daily_filter_options_repeated_exact_filters_and_permissions(
    client, auth_headers, app
):
    first = daily._new_need(
        client, auth_headers, ship_no="H14", pallet_no="P14"
    )
    second = daily._new_need(
        client, auth_headers, ship_no="H1405", pallet_no="P1405"
    )
    pending_need = daily._new_need(
        client, auth_headers, ship_no="H14", pallet_no="P15"
    )
    pair = daily._pair(client, auth_headers, "筛选")
    daily._assign_ok(client, auth_headers, pending_need["id"], [pair])
    submitted = daily._submit(client, auth_headers, pending_need["id"])
    assert submitted.status_code == 200, submitted.get_json()

    options = client.get(
        DAILY_OPTIONS_URL,
        query_string={"warehouse_id": 1},
        headers=auth_headers,
    )
    assert options.status_code == 200, options.get_json()
    assert options.get_json() == {
        "warehouse_id": 1,
        "application_status": ["DRAFT", "PENDING", "APPROVED", "REJECTED"],
        "ship_no": ["H14", "H1405"],
        "pallet_no": ["P14", "P1405", "P15"],
    }

    def listed(**query):
        response = _daily_list(client, auth_headers, **query)
        assert response.status_code == 200, response.get_json()
        return response.get_json()

    assert {item["id"] for item in listed(ship_no="H14")["items"]} == {
        pending_need["id"],
        first["id"],
    }
    assert listed(ship_no="H14")["total"] == 2
    assert listed(ship_no="H1405")["total"] == 1
    assert listed(ship_no="H1")["total"] == 0
    assert listed(ship_no="h14")["total"] == 0
    assert listed(ship_no=["H14", "H1405"])["total"] == 3
    assert listed(ship_no=[" ", "H14"])["total"] == 2
    assert listed(pallet_no=["P14", "P1405"])["total"] == 2
    assert listed(pallet_no="P14")["total"] == 1
    assert listed(application_status=["DRAFT", "PENDING"])["total"] == 3
    assert listed(application_status=["DRAFT"])["total"] == 2
    assert listed(application_status="PENDING")["total"] == 1
    assert listed(
        ship_no="H14", application_status="PENDING"
    )["total"] == 1
    assert listed(ship_no="H14", application_status=["DRAFT", "PENDING"])[
        "total"
    ] == 2
    assert listed(ship_no="H14", pallet_no="P1405")["total"] == 0
    assert listed(q="H1405")["total"] == 1
    assert listed(q="H14")["total"] == 3
    assert listed(q="H1")["total"] == 3
    for params in (
        {"application_status": ["DRAFT", "NOPE"]},
        {"ship_no": "H\x00B229"},
        {"ship_no": "x" * 256},
        {"pallet_no": "x" * 256},
    ):
        response = _daily_list(client, auth_headers, **params)
        assert response.status_code == 422, params
    assert second["id"] not in {
        item["id"] for item in listed(ship_no="H14")["items"]
    }
    assert _daily_list(
        client, auth_headers, ship_no=[" ", ""]
    ).get_json()["total"] == 3

    viewer, _viewer_name, _viewer_id = daily._create_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=["shipyard-outbound"],
        warehouse_ids=(1,),
    )
    no_page, _no_page_name, _no_page_id = daily._create_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=[],
        warehouse_ids=(1,),
    )
    wrong_wh, _wrong_name, _wrong_id = daily._create_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=["shipyard-outbound"],
        warehouse_ids=(2,),
    )
    audit_before = daily._sql_one("SELECT count(*) FROM audit_log")[0]
    viewer_response = client.get(
        DAILY_OPTIONS_URL,
        query_string={"warehouse_id": 1},
        headers=viewer,
    )
    assert viewer_response.status_code == 200
    assert viewer_response.get_json() == options.get_json()
    assert client.get(
        DAILY_OPTIONS_URL,
        query_string={"warehouse_id": 1},
        headers=no_page,
    ).status_code == 403
    assert client.get(
        DAILY_OPTIONS_URL,
        query_string={"warehouse_id": 1},
        headers=wrong_wh,
    ).status_code == 403
    assert app.test_client().get(
        DAILY_OPTIONS_URL, query_string={"warehouse_id": 1}
    ).status_code == 401
    other = client.get(
        DAILY_OPTIONS_URL,
        query_string={"warehouse_id": 2},
        headers=wrong_wh,
    )
    assert other.status_code == 200
    assert other.get_json() == {
        "warehouse_id": 2,
        "application_status": ["DRAFT", "PENDING", "APPROVED", "REJECTED"],
        "ship_no": [],
        "pallet_no": [],
    }
    for query in ({}, {"warehouse_id": "abc"}, {"warehouse_id": "0"}):
        response = client.get(
            DAILY_OPTIONS_URL, query_string=query, headers=auth_headers
        )
        assert response.status_code == 422
    assert daily._sql_one("SELECT count(*) FROM audit_log")[0] == audit_before
    assert client.get(
        DAILY_NEEDS_URL,
        query_string={"warehouse_id": 1, "ship_no": "H14"},
        headers=viewer,
    ).status_code == 200

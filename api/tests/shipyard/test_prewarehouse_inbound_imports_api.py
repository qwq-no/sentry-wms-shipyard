"""B217: read-only inbound import records list and original-file download."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from tests.shipyard import test_prewarehouse_drawing_counting as drawing
from tests.shipyard import test_prewarehouse_inbound as inbound


LIST_URL = "/api/shipyard/prewarehouse/imports"
XLSX_MIMETYPE = (
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
)
EXPECTED_ITEM_KEYS = {
    "import_id",
    "warehouse_id",
    "source_file_name",
    "source_file_size",
    "source_sheet_name",
    "header_row_no",
    "accepted_row_count",
    "pallet_group_count",
    "item_count",
    "skipped_no_pallet_count",
    "pool_count",
    "pool_line_count",
    "imported_by",
    "imported_at",
}


def _xlsx(ship="H-217", *, title="交货明细"):
    return inbound._xlsx(
        [inbound._row(**{"工程号（船号）": ship})], title=title
    )


def _upload_ok(client, headers, content, **kwargs):
    response = inbound._upload(client, headers, content, **kwargs)
    assert response.status_code == 201, response.get_json()
    return response.get_json()


def _list_response(client, headers, **query):
    return client.get(LIST_URL, query_string=query, headers=headers)


def _list_ok(client, headers, **query):
    query.setdefault("warehouse_id", 1)
    response = _list_response(client, headers, **query)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _file_url(import_id):
    return f"{LIST_URL}/{import_id}/file"


def _download(client, headers, import_id):
    return client.get(_file_url(import_id), headers=headers)


def _import_count():
    return drawing._sql_one(
        "SELECT COUNT(*) FROM shipyard_prewarehouse_imports"
    )[0]


def _audit_count():
    return drawing._sql_one("SELECT COUNT(*) FROM audit_log")[0]


def _snapshot(import_id):
    return drawing._sql_one(
        """
        SELECT source_file_name, source_file_sha256, source_file_size,
               encode(source_file_bytes, 'hex'), source_sheet_name,
               header_row_no, accepted_row_count, pallet_group_count,
               item_count, skipped_no_pallet_count, pool_count,
               pool_line_count, imported_by, imported_at
          FROM shipyard_prewarehouse_imports
         WHERE import_id = %s
        """,
        (import_id,),
    )


def test_permissions_isolation_and_query_validation(client, auth_headers, app):
    content = _xlsx("H-217-PERM", title="权限表")
    created = _upload_ok(client, auth_headers, content, filename="权限原件.xlsx")
    import_id = created["import_id"]
    other_content = _xlsx("H-217-WH2", title="二仓表")
    other_warehouse = _upload_ok(
        client,
        auth_headers,
        other_content,
        filename="二仓原件.xlsx",
        warehouse_id=2,
    )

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

    # Read-only roles with the inbound page can list and download.
    listed = _list_ok(client, viewer)
    assert [item["import_id"] for item in listed["items"]] == [import_id]
    downloaded = _download(client, viewer, import_id)
    assert downloaded.status_code == 200
    assert downloaded.data == content

    # No page permission: 403 on both endpoints.
    for blocked in (no_page,):
        denied_list = _list_response(client, blocked, warehouse_id=1)
        assert denied_list.status_code == 403
        assert denied_list.get_json()["page_key"] == "inbound"
        denied_file = _download(client, blocked, import_id)
        assert denied_file.status_code == 403
        assert denied_file.get_json()["page_key"] == "inbound"

    # Cross-warehouse list is 403; the resource endpoint is an opaque 404.
    denied_foreign_list = _list_response(client, scoped_other, warehouse_id=1)
    assert denied_foreign_list.status_code == 403
    assert denied_foreign_list.get_json() == {
        "error": "Access denied for this warehouse"
    }
    assert _list_ok(client, scoped_other, warehouse_id=2)["total"] == 1
    hidden = _download(client, scoped_other, import_id)
    assert hidden.status_code == 404, hidden.get_json()
    assert hidden.get_json()["error"] == "prewarehouse_inbound_import_not_found"
    own_warehouse = _download(
        client, scoped_other, other_warehouse["import_id"]
    )
    assert own_warehouse.status_code == 200
    assert own_warehouse.data == other_content
    # A warehouse-1 user cannot distinguish the warehouse-2 record from an
    # unknown id.
    hidden_wh2 = _download(client, viewer, other_warehouse["import_id"])
    assert hidden_wh2.status_code == 404
    assert hidden_wh2.get_json()["error"] == "prewarehouse_inbound_import_not_found"

    missing = "00000000-0000-4000-8000-000000000000"
    missing_file = _download(client, auth_headers, missing)
    assert missing_file.status_code == 404
    assert missing_file.get_json()["error"] == "prewarehouse_inbound_import_not_found"

    anonymous = app.test_client()
    assert (
        anonymous.get(LIST_URL, query_string={"warehouse_id": 1}).status_code
        == 401
    )
    assert anonymous.get(_file_url(import_id)).status_code == 401

    for query in (
        {},
        {"warehouse_id": "abc"},
        {"warehouse_id": 0},
        {"warehouse_id": -1},
        {"warehouse_id": 1, "limit": 0},
        {"warehouse_id": 1, "limit": 201},
        {"warehouse_id": 1, "limit": "abc"},
        {"warehouse_id": 1, "offset": -1},
        {"warehouse_id": 1, "offset": "abc"},
    ):
        response = _list_response(client, auth_headers, **query)
        assert response.status_code in (400, 422), (query, response.get_json())
        body = response.get_json()
        assert body["error"] in (
            "prewarehouse_inbound_import_request_invalid",
            "prewarehouse_inbound_import_invalid",
        )
        assert body.get("message")
        assert "Traceback" not in body["message"]

    too_long = "x" * 201
    over = _list_response(client, auth_headers, warehouse_id=1, q=too_long)
    assert over.status_code == 422, over.get_json()
    error = over.get_json()
    assert error["error"] == "prewarehouse_inbound_import_invalid"
    assert error["field"] == "q"
    assert error.get("message")
    assert too_long not in over.get_data(as_text=True)

    # Whitespace-only q is ignored.
    assert _list_ok(client, auth_headers, q="   ")["total"] == 1


def test_list_fields_sort_pagination_and_q_matching(client, auth_headers):
    content_a = _xlsx("H-217-A", title="AlphaSheet")
    content_b = _xlsx("H-217-B", title="BetaSheet")
    content_c = _xlsx("H-217-C", title="GammaSheet")
    first = _upload_ok(
        client, auth_headers, content_a, filename="Alpha-到货.xlsx"
    )
    second = _upload_ok(
        client, auth_headers, content_b, filename="Beta-到货.xlsx"
    )
    manager = drawing._create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    third = _upload_ok(
        client, manager, content_c, filename="Gamma-到货.xlsx"
    )
    assert third["imported_by"] != first["imported_by"]

    base = datetime(2026, 12, 28, 10, 0, 0, tzinfo=timezone.utc)
    timestamps = {
        first["import_id"]: base,
        second["import_id"]: base + timedelta(minutes=1),
        # Same instant as the second import: import_id DESC breaks the tie.
        third["import_id"]: base + timedelta(minutes=1),
    }
    for import_id, imported_at in timestamps.items():
        drawing._sql_exec(
            "UPDATE shipyard_prewarehouse_imports SET imported_at = %s "
            "WHERE import_id = %s",
            (imported_at, import_id),
        )
    expected_order = sorted(
        timestamps,
        key=lambda import_id: (timestamps[import_id], import_id),
        reverse=True,
    )

    listed = _list_ok(client, auth_headers)
    assert listed["warehouse_id"] == 1
    assert listed["limit"] == 50 and listed["offset"] == 0
    assert listed["total"] == 3
    assert [item["import_id"] for item in listed["items"]] == expected_order
    first_item = listed["items"][0]
    assert set(first_item) == EXPECTED_ITEM_KEYS
    original = {
        first["import_id"]: (first, content_a),
        second["import_id"]: (second, content_b),
        third["import_id"]: (third, content_c),
    }
    for item in listed["items"]:
        source, content = original[item["import_id"]]
        assert item["warehouse_id"] == 1
        assert item["source_file_name"] == source["source_file_name"]
        assert item["source_file_size"] == len(content)
        assert item["source_sheet_name"] == source["sheet_name"]
        assert item["header_row_no"] == 1
        assert item["accepted_row_count"] == 1
        assert item["pallet_group_count"] == 1
        assert item["item_count"] == 1
        assert item["skipped_no_pallet_count"] == 0
        assert item["pool_count"] == source["pool_count"]
        assert item["pool_line_count"] == source["pool_line_count"]
        assert item["imported_by"] == source["imported_by"]
        assert isinstance(item["warehouse_id"], int)
        assert isinstance(item["source_file_size"], int)
        assert isinstance(item["header_row_no"], int)
        assert isinstance(item["imported_at"], str)
        assert datetime.fromisoformat(item["imported_at"]) == timestamps[
            item["import_id"]
        ]
    body_text = listed.__repr__()
    assert "source_file_bytes" not in body_text
    assert "source_file_sha256" not in body_text
    assert "sha256" not in listed["items"][0]

    # Stable pagination with the filtered total.
    for offset, expected_id in enumerate(expected_order):
        page = _list_ok(client, auth_headers, limit=1, offset=offset)
        assert page["total"] == 3
        assert page["limit"] == 1 and page["offset"] == offset
        assert [item["import_id"] for item in page["items"]] == [expected_id]
    empty_page = _list_ok(client, auth_headers, limit=200, offset=3)
    assert empty_page["items"] == [] and empty_page["total"] == 3

    # q matches file name, sheet name and imported_by, case-insensitively.
    assert [
        item["import_id"] for item in _list_ok(client, auth_headers, q="ALPHA")["items"]
    ] == [first["import_id"]]
    assert [
        item["import_id"]
        for item in _list_ok(client, auth_headers, q="betasheet")["items"]
    ] == [second["import_id"]]
    assert [
        item["import_id"]
        for item in _list_ok(client, auth_headers, q="GAMMASHEET")["items"]
    ] == [third["import_id"]]
    by_manager_sheet = _list_ok(
        client, auth_headers, q=third["imported_by"].upper()
    )
    assert [item["import_id"] for item in by_manager_sheet["items"]] == [
        third["import_id"]
    ]
    assert _list_ok(client, auth_headers, q="  beTaShEeT  ")["total"] == 1
    assert _list_ok(client, auth_headers, q="到货")["total"] == 3
    filtered_page = _list_ok(
        client, auth_headers, q="到货", limit=1, offset=1
    )
    assert filtered_page["total"] == 3
    assert [
        item["import_id"] for item in filtered_page["items"]
    ] == [expected_order[1]]
    missing = _list_ok(client, auth_headers, q="不存在的关键字")
    assert missing["items"] == []
    assert missing["total"] == 0
    assert missing["limit"] == 50 and missing["offset"] == 0

    # % and _ are literal characters, not LIKE wildcards.
    percent = _upload_ok(
        client,
        auth_headers,
        _xlsx("H-217-PCT", title="PercentSheet"),
        filename="折扣%_A.xlsx",
    )
    percent_hits = _list_ok(client, auth_headers, q="%_")
    assert percent_hits["total"] == 1
    assert percent_hits["items"][0]["import_id"] == percent["import_id"]
    assert _list_ok(client, auth_headers, q="%")["total"] == 1

    # Warehouse scoping on the list.
    _upload_ok(
        client,
        auth_headers,
        _xlsx("H-217-W2", title="二仓表"),
        filename="二仓原件.xlsx",
        warehouse_id=2,
    )
    warehouse_one = _list_ok(client, auth_headers, warehouse_id=1)
    assert warehouse_one["total"] == 4
    assert percent["import_id"] in {
        item["import_id"] for item in warehouse_one["items"]
    }
    warehouse_two = _list_ok(client, auth_headers, warehouse_id=2)
    assert warehouse_two["total"] == 1
    assert warehouse_two["items"][0]["warehouse_id"] == 2


def test_file_download_exact_bytes_headers_and_read_only(client, auth_headers):
    content = _xlsx("H-217-FILE", title="原件表")
    created = _upload_ok(
        client,
        auth_headers,
        content,
        filename="..\\..\\目录/合成明细.xlsx",
    )
    import_id = created["import_id"]
    stored_name = drawing._sql_one(
        "SELECT source_file_name FROM shipyard_prewarehouse_imports "
        "WHERE import_id = %s",
        (import_id,),
    )[0]
    assert stored_name == "合成明细.xlsx"

    imports_before = _import_count()
    audits_before = _audit_count()
    snapshot_before = _snapshot(import_id)

    response = _download(client, auth_headers, import_id)
    assert response.status_code == 200
    assert response.data == content
    assert response.mimetype == XLSX_MIMETYPE
    disposition = response.headers["Content-Disposition"]
    assert disposition.startswith("attachment;")
    assert "filename*=UTF-8''" in disposition
    assert ".." not in disposition
    assert "目录" not in disposition
    assert "\r" not in disposition and "\n" not in disposition
    assert response.headers["Cache-Control"] == "no-store"

    # Repeated listing/downloading is read-only: no rows, records or audits
    # change.
    for _ in range(2):
        assert _list_ok(client, auth_headers)["total"] == 1
        again = _download(client, auth_headers, import_id)
        assert again.status_code == 200
        assert again.data == content
    assert _snapshot(import_id) == snapshot_before
    assert _import_count() == imports_before
    assert _audit_count() == audits_before

"""B202: read-only warehouse summary for daily needs and outbound progress."""

from __future__ import annotations

import uuid
from collections import Counter

import pytest

from tests.shipyard import test_prewarehouse_daily_needs as daily
from tests.shipyard import test_prewarehouse_drawing_counting as drawing
from tests.shipyard import test_prewarehouse_outbound as outbound
from tests.shipyard import test_prewarehouse_outbound_loading as loading


SUMMARY_URL = "/api/shipyard/prewarehouse/daily-needs/summary"
NEEDS_URL = daily.NEEDS
ORDERS_URL = outbound.ORDERS_URL
SHIP_NO = "H-SUM"
APPLICATION_KEYS = ("DRAFT", "PENDING", "APPROVED", "REJECTED")
PROGRESS_KEYS = (
    "UNLINKED",
    "PENDING",
    "PARTIAL",
    "COMPLETED_NOT_LOADED",
    "COMPLETED_LOADED",
    "COMPLETED_SHIPPED",
    "COMPLETED_HANDED_OVER",
    "COMPLETED_SIGNED",
)
DIGEST_TABLES = (
    "shipyard_prewarehouse_daily_needs",
    "shipyard_prewarehouse_daily_need_assignments",
    "shipyard_prewarehouse_daily_need_applications",
    "shipyard_prewarehouse_daily_need_application_assignments",
    "shipyard_prewarehouse_daily_need_history",
    "shipyard_prewarehouse_daily_need_outbound_links",
    "shipyard_prewarehouse_outbound_orders",
    "shipyard_prewarehouse_outbound_order_lines",
    "shipyard_prewarehouse_outbound_loading_confirmations",
    "shipyard_prewarehouse_outbound_logistics_confirmations",
    "audit_log",
    "audit_log_chain_head",
)


@pytest.fixture()
def manager(client, auth_headers):
    headers, _username, _user_id = daily._create_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["shipyard-outbound"],
        warehouse_ids=(1, 2),
    )
    return headers


def _summary_response(client, headers, **query):
    return client.get(SUMMARY_URL, query_string=query, headers=headers)


def _summary(client, headers, *, warehouse_id=1):
    response = _summary_response(
        client, headers, warehouse_id=warehouse_id
    )
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _zero_body(warehouse_id):
    return {
        "warehouse_id": warehouse_id,
        "total": 0,
        "application_status": {key: 0 for key in APPLICATION_KEYS},
        "approved_outbound_progress": {key: 0 for key in PROGRESS_KEYS},
    }


def _assert_shape(body, warehouse_id):
    assert set(body) == {
        "warehouse_id",
        "total",
        "application_status",
        "approved_outbound_progress",
    }
    assert type(body["warehouse_id"]) is int
    assert body["warehouse_id"] == warehouse_id
    assert type(body["total"]) is int
    assert body["total"] >= 0
    assert set(body["application_status"]) == set(APPLICATION_KEYS)
    assert set(body["approved_outbound_progress"]) == set(PROGRESS_KEYS)
    for group in (
        body["application_status"],
        body["approved_outbound_progress"],
    ):
        for value in group.values():
            assert type(value) is int
            assert value >= 0
    assert sum(body["application_status"].values()) == body["total"]
    assert (
        sum(body["approved_outbound_progress"].values())
        == body["application_status"]["APPROVED"]
    )


def _list_needs(client, headers, *, warehouse_id=1):
    response = client.get(
        NEEDS_URL,
        query_string={"warehouse_id": warehouse_id, "limit": 200},
        headers=headers,
    )
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _make_need(client, manager, pair, *, status, label, warehouse_id=1):
    ship_no = f"{SHIP_NO}-{warehouse_id}-{label}"
    created = daily._new_need(
        client,
        manager,
        warehouse_id=warehouse_id,
        ship_no=ship_no,
        pallet_no=f"P-{label}",
    )
    need_id = created["id"]
    if status == "DRAFT":
        return need_id, ship_no, f"P-{label}"
    daily._assign_ok(client, manager, need_id, [pair])
    submitted = daily._submit(client, manager, need_id)
    assert submitted.status_code == 200, submitted.get_json()
    if status == "PENDING":
        return need_id, ship_no, f"P-{label}"
    if status == "REJECTED":
        rejected = daily._reject(client, manager, need_id, "B202 汇总测试驳回")
        assert rejected.status_code == 200, rejected.get_json()
        return need_id, ship_no, f"P-{label}"
    assert status == "APPROVED"
    approved = daily._approve(client, manager, need_id)
    assert approved.status_code == 200, approved.get_json()
    return need_id, ship_no, f"P-{label}"


def _link_order(client, manager, *, need_id, ship_no, pallet_no, warehouse_id=1):
    response = client.post(
        ORDERS_URL,
        json={
            "warehouse_id": warehouse_id,
            "daily_need_ids": [need_id],
            "lines": [
                outbound._line(
                    ship_no=ship_no,
                    pallet_no=pallet_no,
                    requested_quantity="1",
                )
            ],
        },
        headers=manager,
    )
    assert response.status_code == 201, response.get_json()
    return response.get_json()["order_id"]


def _set_order_status(order_id, status):
    drawing._sql_exec(
        "UPDATE shipyard_prewarehouse_outbound_orders "
        "SET status = %s WHERE order_id = %s",
        (status, order_id),
    )


def _add_live_loading(order_id, warehouse_id=1):
    drawing._sql_exec(
        "INSERT INTO shipyard_prewarehouse_outbound_loading_confirmations "
        "(warehouse_id, order_id, client_request_id, request_fingerprint, loaded_by) "
        "VALUES (%s, %s, %s, %s, 'b202-summary')",
        (
            warehouse_id,
            order_id,
            f"B202-load-{uuid.uuid4().hex}",
            "a" * 64,
        ),
    )


def _add_live_logistics(
    order_id,
    stage,
    *,
    warehouse_id=1,
    confirmed_at=None,
):
    drawing._sql_exec(
        "INSERT INTO shipyard_prewarehouse_outbound_logistics_confirmations "
        "(warehouse_id, order_id, stage, client_request_id, request_fingerprint, "
        "counterparty, confirmed_by, confirmed_at) "
        "VALUES (%s, %s, %s, %s, %s, %s, 'b202-summary', "
        "COALESCE(%s::timestamptz, clock_timestamp()))",
        (
            warehouse_id,
            order_id,
            stage,
            f"B202-{stage}-{uuid.uuid4().hex}",
            "b" * 64,
            None if stage == "SHIPPED" else "B202 客户",
            confirmed_at,
        ),
    )


def _bucket_from_read_fields(item):
    if item["outbound_order_id"] is None:
        return "UNLINKED"
    order_status = item["outbound_order_status"]
    if order_status in ("PENDING", "PARTIAL"):
        return order_status
    assert order_status == "COMPLETED", item
    logistics_status = item["outbound_logistics_status"]
    return {
        "NOT_LOADED": "COMPLETED_NOT_LOADED",
        "LOADED": "COMPLETED_LOADED",
        "SHIPPED": "COMPLETED_SHIPPED",
        "HANDED_OVER": "COMPLETED_HANDED_OVER",
        "SIGNED": "COMPLETED_SIGNED",
    }[logistics_status]


def _assert_summary_matches_reads(client, manager, *, warehouse_id=1):
    summary = _summary(client, manager, warehouse_id=warehouse_id)
    _assert_shape(summary, warehouse_id)
    listed = _list_needs(client, manager, warehouse_id=warehouse_id)

    assert summary["total"] == listed["total"] == len(listed["items"])
    status_counts = Counter(item["application_status"] for item in listed["items"])
    assert summary["application_status"] == {
        key: status_counts[key] for key in APPLICATION_KEYS
    }
    progress = Counter()
    for item in listed["items"]:
        detail_response = daily._detail(client, manager, item["id"])
        assert detail_response.status_code == 200, detail_response.get_json()
        detail = detail_response.get_json()
        for field in (
            "outbound_order_id",
            "outbound_order_status",
            "outbound_logistics_status",
            "outbound_signed_at",
        ):
            assert item[field] == detail[field], (field, item["id"])
        if item["application_status"] == "APPROVED":
            progress[_bucket_from_read_fields(detail)] += 1
    assert summary["approved_outbound_progress"] == {
        key: progress[key] for key in PROGRESS_KEYS
    }
    return summary


def _digests():
    result = {}
    for table in DIGEST_TABLES:
        result[table] = drawing._sql_one(
            f'SELECT md5(coalesce(string_agg(t::text, chr(10) ORDER BY t::text), \'\')) '
            f'FROM "{table}" t'  # noqa: S608 - fixed test table names
        )[0]
    return result


def _assert_single_progress(
    client, headers, *, expected_bucket, warehouse_id=1
):
    body = _summary(client, headers, warehouse_id=warehouse_id)
    _assert_shape(body, warehouse_id)
    assert body["total"] == 1, body
    assert body["application_status"] == {
        "DRAFT": 0,
        "PENDING": 0,
        "APPROVED": 1,
        "REJECTED": 0,
    }
    assert body["approved_outbound_progress"] == {
        key: int(key == expected_bucket) for key in PROGRESS_KEYS
    }, body
    return body


def test_empty_warehouse_returns_complete_zero_shape(client, manager):
    body = _summary(client, manager, warehouse_id=2)
    _assert_shape(body, 2)
    assert body == _zero_body(2)


def test_all_statuses_and_eight_progress_buckets_are_mutually_exclusive(
    client, manager
):
    pair = daily._pair(client, manager, "b202-all")
    needs = {}
    for status, label in (
        ("DRAFT", "DRAFT"),
        ("PENDING", "APPLICATION-PENDING"),
        ("REJECTED", "REJECTED"),
    ):
        needs[label] = _make_need(
            client, manager, pair, status=status, label=label
        )

    linked_buckets = (
        "PENDING",
        "PARTIAL",
        "COMPLETED_NOT_LOADED",
        "COMPLETED_LOADED",
        "COMPLETED_SHIPPED",
        "COMPLETED_HANDED_OVER",
        "COMPLETED_SIGNED",
    )
    needs["UNLINKED"] = _make_need(
        client, manager, pair, status="APPROVED", label="UNLINKED"
    )
    orders = {}
    for bucket in linked_buckets:
        need_id, ship_no, pallet_no = _make_need(
            client, manager, pair, status="APPROVED", label=bucket
        )
        needs[bucket] = (need_id, ship_no, pallet_no)
        order_id = _link_order(
            client,
            manager,
            need_id=need_id,
            ship_no=ship_no,
            pallet_no=pallet_no,
        )
        orders[bucket] = order_id

    _set_order_status(orders["PARTIAL"], "PARTIAL")
    for bucket in linked_buckets[2:]:
        order_id = orders[bucket]
        _set_order_status(order_id, "COMPLETED")
        if bucket == "COMPLETED_NOT_LOADED":
            continue
        _add_live_loading(order_id)
        if bucket == "COMPLETED_LOADED":
            continue
        _add_live_logistics(order_id, "SHIPPED")
        if bucket == "COMPLETED_SHIPPED":
            continue
        _add_live_logistics(order_id, "HANDED_OVER")
        if bucket == "COMPLETED_HANDED_OVER":
            continue
        _add_live_logistics(
            order_id,
            "SIGNED",
            confirmed_at="2026-12-20T10:00:00+08:00",
        )

    expected_status = {
        "DRAFT": 1,
        "PENDING": 1,
        "APPROVED": 8,
        "REJECTED": 1,
    }
    expected_progress = {key: 1 for key in PROGRESS_KEYS}
    summary = _summary(client, manager)
    _assert_shape(summary, 1)
    assert summary == {
        "warehouse_id": 1,
        "total": 11,
        "application_status": expected_status,
        "approved_outbound_progress": expected_progress,
    }

    # The aggregate must agree with every list item and every detail item.
    compared = _assert_summary_matches_reads(client, manager)
    assert compared["application_status"] == expected_status
    assert compared["approved_outbound_progress"] == expected_progress

    # Existing list/detail endpoints still work, including the UUID route.
    for _label, (need_id, _ship_no, _pallet_no) in needs.items():
        detail = daily._detail(client, manager, need_id)
        assert detail.status_code == 200, detail.get_json()

    # Another warehouse's data never leaks into this warehouse's counts.
    assert _summary(client, manager, warehouse_id=2) == _zero_body(2)

    pair_wh2 = daily._pair(client, manager, "b202-wh2", warehouse_id=2)
    _make_need(
        client,
        manager,
        pair_wh2,
        status="DRAFT",
        label="WH2-DRAFT",
        warehouse_id=2,
    )
    _make_need(
        client,
        manager,
        pair_wh2,
        status="APPROVED",
        label="WH2-UNLINKED",
        warehouse_id=2,
    )
    wh2 = _summary(client, manager, warehouse_id=2)
    assert wh2["total"] == 2
    assert wh2["application_status"] == {
        "DRAFT": 1,
        "PENDING": 0,
        "APPROVED": 1,
        "REJECTED": 0,
    }
    assert wh2["approved_outbound_progress"] == {
        "UNLINKED": 1,
        **{key: 0 for key in PROGRESS_KEYS[1:]},
    }
    assert _summary(client, manager) == {
        "warehouse_id": 1,
        "total": 11,
        "application_status": expected_status,
        "approved_outbound_progress": expected_progress,
    }


def test_real_handover_void_resign_moves_buckets_and_signed_is_final(
    client, manager, auth_headers
):
    outbound._seed_standard_stock(client, auth_headers)
    pair = daily._pair(client, manager, "b202-sign")
    ship_no, pallet_no = "H-OUT", "P-1"
    need_id = daily._new_need(
        client, manager, ship_no=ship_no, pallet_no=pallet_no
    )["id"]
    daily._assign_ok(client, manager, need_id, [pair])
    assert daily._submit(client, manager, need_id).status_code == 200
    assert daily._approve(client, manager, need_id).status_code == 200
    _assert_single_progress(
        client, manager, expected_bucket="UNLINKED"
    )

    response = client.post(
        ORDERS_URL,
        json={
            "warehouse_id": 1,
            "daily_need_ids": [need_id],
            "lines": [
                outbound._line(
                    ship_no=ship_no,
                    pallet_no=pallet_no,
                    requested_quantity="5",
                )
            ],
        },
        headers=manager,
    )
    assert response.status_code == 201, response.get_json()
    order = response.get_json()
    order_id = order["order_id"]
    _assert_single_progress(client, manager, expected_bucket="PENDING")

    manual_time = "2026-12-01T08:00:00+08:00"
    patched = client.patch(
        f"{NEEDS_URL}/{need_id}/site-status",
        json={"completed_at": manual_time},
        headers=manager,
    )
    assert patched.status_code == 200, patched.get_json()
    photo = outbound._upload_ok(client, manager, order_id)
    completed = outbound._confirm_ok(
        client,
        manager,
        order_id,
        order["lines"][0]["line_id"],
        photos=[photo["photo_id"]],
        mode="PALLET",
    )
    assert completed["status"] == "COMPLETED"
    _assert_single_progress(
        client, manager, expected_bucket="COMPLETED_NOT_LOADED"
    )

    loaded = loading._load(
        client,
        manager,
        order_id,
        {"client_request_id": f"B202-load-{uuid.uuid4()}"},
    )
    assert loaded.status_code == 201, loaded.get_json()
    _assert_single_progress(
        client, manager, expected_bucket="COMPLETED_LOADED"
    )

    for path, expected_bucket in (
        ("shipment", "COMPLETED_SHIPPED"),
        ("handover", "COMPLETED_HANDED_OVER"),
    ):
        payload = {"client_request_id": f"B202-{path}-{uuid.uuid4()}"}
        if path == "handover":
            payload["counterparty"] = "B202 交接客户"
        response = client.post(
            f"{ORDERS_URL}/{order_id}/{path}", json=payload, headers=manager
        )
        assert response.status_code == 201, response.get_json()
        _assert_single_progress(
            client, manager, expected_bucket=expected_bucket
        )

    # Before signing, a non-final handover void still moves the bucket back
    # and a new handover moves it forward again.
    voided_handover = client.post(
        f"{ORDERS_URL}/{order_id}/handover/void",
        json={"reason": "B202 交接纠错"},
        headers=manager,
    )
    assert voided_handover.status_code == 200, voided_handover.get_json()
    _assert_single_progress(client, manager, expected_bucket="COMPLETED_SHIPPED")
    after_handover_void = daily._detail(client, manager, need_id).get_json()
    assert after_handover_void["outbound_signed_at"] is None
    assert after_handover_void["outbound_logistics_status"] == "SHIPPED"
    assert after_handover_void["completed_at"] is not None
    handed_again = client.post(
        f"{ORDERS_URL}/{order_id}/handover",
        json={
            "client_request_id": f"B202-handover-again-{uuid.uuid4()}",
            "counterparty": "B202 交接客户",
        },
        headers=manager,
    )
    assert handed_again.status_code == 201, handed_again.get_json()
    _assert_single_progress(client, manager, expected_bucket="COMPLETED_HANDED_OVER")

    signed = client.post(
        f"{ORDERS_URL}/{order_id}/signoff",
        json={
            "client_request_id": f"B202-sign-{uuid.uuid4()}",
            "counterparty": "B202 签收客户",
        },
        headers=manager,
    )
    assert signed.status_code == 201, signed.get_json()
    signed_at = signed.get_json()["signoff"]["confirmed_at"]
    _assert_single_progress(
        client, manager, expected_bucket="COMPLETED_SIGNED"
    )
    detail = daily._detail(client, manager, need_id).get_json()
    assert detail["outbound_signed_at"] is not None
    assert detail["outbound_signed_at"].endswith("+08:00")
    from datetime import datetime

    assert datetime.fromisoformat(detail["outbound_signed_at"]) == datetime.fromisoformat(
        signed_at
    )
    stored_manual = detail["completed_at"]
    assert stored_manual is not None

    # Repeated reads, including the real API list/detail cross-check, do not
    # change any daily-need, outbound, link or audit row.
    before = _digests()
    _assert_summary_matches_reads(client, manager)
    _assert_summary_matches_reads(client, manager)
    assert _digests() == before

    # SIGNED is final: the old UI void request is 409 SIGNED_IS_FINAL and
    # changes no bucket, signoff time, manual time or stored digest.
    detail_before_void = daily._detail(client, manager, need_id).get_json()
    digests_before_void = _digests()
    rejected = client.post(
        f"{ORDERS_URL}/{order_id}/signoff/void",
        json={"reason": "B202 客户撤回签收"},
        headers=manager,
    )
    assert rejected.status_code == 409, rejected.get_json()
    assert rejected.get_json()["error"] == "prewarehouse_outbound_conflict"
    assert rejected.get_json()["reason"] == "SIGNED_IS_FINAL"
    _assert_single_progress(client, manager, expected_bucket="COMPLETED_SIGNED")
    after_reject = daily._detail(client, manager, need_id).get_json()
    assert after_reject == detail_before_void
    assert datetime.fromisoformat(
        after_reject["outbound_signed_at"]
    ) == datetime.fromisoformat(signed_at)
    assert after_reject["completed_at"] == stored_manual
    assert _digests() == digests_before_void
    assert _assert_summary_matches_reads(client, manager)[
        "approved_outbound_progress"
    ] == {"COMPLETED_SIGNED": 1, **{
        key: 0 for key in PROGRESS_KEYS if key != "COMPLETED_SIGNED"
    }}


def test_summary_permissions_validation_isolation_and_read_only(
    client, auth_headers, manager
):
    pair = daily._pair(client, manager, "b202-perm")
    _make_need(client, manager, pair, status="DRAFT", label="PERM-DRAFT")
    _make_need(client, manager, pair, status="APPROVED", label="PERM-APPROVED")
    pair_wh2 = daily._pair(client, manager, "b202-perm-wh2", warehouse_id=2)
    _make_need(
        client,
        manager,
        pair_wh2,
        status="DRAFT",
        label="PERM-WH2",
        warehouse_id=2,
    )

    viewer, _u, _i = daily._create_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=["shipyard-outbound"],
        warehouse_ids=(1,),
    )
    receiver, _u, _i = daily._create_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=["shipyard-outbound"],
        warehouse_ids=(1,),
    )
    outbound_user, _u, _i = daily._create_user(
        client,
        auth_headers,
        role="OUTBOUND",
        page_keys=["shipyard-outbound"],
        warehouse_ids=(1,),
    )
    no_page, _u, _i = daily._create_user(
        client,
        auth_headers,
        role="OUTBOUND",
        page_keys=[],
        warehouse_ids=(1,),
    )
    wrong_page, _u, _i = daily._create_user(
        client,
        auth_headers,
        role="OUTBOUND",
        page_keys=["inbound"],
        warehouse_ids=(1,),
    )
    scoped_manager, _u, _i = daily._create_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["shipyard-outbound"],
        warehouse_ids=(1,),
    )
    no_warehouse, _u, _i = daily._create_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=["shipyard-outbound"],
        warehouse_ids=(),
    )

    expected = {
        "warehouse_id": 1,
        "total": 2,
        "application_status": {
            "DRAFT": 1,
            "PENDING": 0,
            "APPROVED": 1,
            "REJECTED": 0,
        },
        "approved_outbound_progress": {
            "UNLINKED": 1,
            **{key: 0 for key in PROGRESS_KEYS[1:]},
        },
    }
    before = _digests()
    for reader in (manager, viewer, receiver, outbound_user):
        body = _summary(client, reader)
        _assert_shape(body, 1)
        assert body == expected

    for denied in (no_page, wrong_page):
        response = _summary_response(client, denied, warehouse_id=1)
        assert response.status_code == 403, response.get_json()
        assert response.get_json() == {
            "error": "Permission denied",
            "page_key": "shipyard-outbound",
        }

    no_wh_response = _summary_response(
        client, no_warehouse, warehouse_id=1
    )
    assert no_wh_response.status_code == 403, no_wh_response.get_json()
    assert no_wh_response.get_json() == {
        "error": "Access denied for this warehouse"
    }

    for headers in (viewer, receiver, outbound_user, scoped_manager):
        summary_denied = _summary_response(client, headers, warehouse_id=2)
        list_denied = client.get(
            NEEDS_URL, query_string={"warehouse_id": 2}, headers=headers
        )
        assert summary_denied.status_code == 403, summary_denied.get_json()
        assert list_denied.status_code == 403, list_denied.get_json()
        assert summary_denied.get_json() == list_denied.get_json()
    assert _summary(client, scoped_manager, warehouse_id=1) == expected
    assert _summary(client, manager, warehouse_id=2)["total"] == 1

    for query in (
        {},
        {"warehouse_id": ""},
        {"warehouse_id": "0"},
        {"warehouse_id": "-1"},
        {"warehouse_id": "abc"},
        {"warehouse_id": "1.5"},
        {"warehouse_id": "2147483648"},
    ):
        summary_bad = client.get(
            SUMMARY_URL, query_string=query, headers=manager
        )
        list_bad = client.get(NEEDS_URL, query_string=query, headers=manager)
        assert summary_bad.status_code == list_bad.status_code, query
        assert summary_bad.get_json() == list_bad.get_json()
        assert isinstance(summary_bad.get_json(), dict)
        assert "error" in summary_bad.get_json()

    client._cookies.clear()
    anonymous = client.get(
        SUMMARY_URL, query_string={"warehouse_id": 1}, headers={}
    )
    assert anonymous.status_code == 401, anonymous.get_json()

    # Reads (allowed and denied) must not write any business row or audit row.
    assert _digests() == before

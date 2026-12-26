"""B160: retire the legacy ticket API while retaining prewarehouse routes."""

import pytest


LEGACY_PREFIXES = (
    "/api/shipyard/bindings",
    "/api/shipyard/zone-mapping",
    "/api/shipyard/inventory/",
    "/api/shipyard/inbound/",
    "/api/shipyard/outbound/",
    "/api/shipyard/photos/",
    "/api/shipyard/reports/",
)

LEGACY_SAMPLE_PATHS = (
    "/api/shipyard/bindings?warehouse_id=1",
    "/api/shipyard/zone-mappings?warehouse_id=1",
    "/api/shipyard/inventory/tickets?warehouse_id=1",
    "/api/shipyard/inventory/counts?warehouse_id=1",
    "/api/shipyard/inbound/manifests?warehouse_id=1",
    "/api/shipyard/inbound/exceptions?warehouse_id=1",
    "/api/shipyard/inbound/receipt-batches?warehouse_id=1",
    "/api/shipyard/inbound/ticket-status?warehouse_id=1",
    "/api/shipyard/outbound/formal-manifests?warehouse_id=1",
    "/api/shipyard/outbound/reversals?warehouse_id=1",
    "/api/shipyard/photos/retention?warehouse_id=1",
    "/api/shipyard/reports/receiving?warehouse_id=1",
)

RETAINED_COLLECTIONS = (
    "/api/shipyard/prewarehouse/pools?warehouse_id=1",
    "/api/shipyard/prewarehouse/pallet-groups?warehouse_id=1",
    "/api/shipyard/prewarehouse/in-stock-objects?warehouse_id=1",
    "/api/shipyard/prewarehouse/in-stock-locations?warehouse_id=1",
    "/api/shipyard/prewarehouse/storage-locations?warehouse_id=1",
    "/api/shipyard/prewarehouse/exceptions?warehouse_id=1",
    "/api/shipyard/prewarehouse/counting/delivery-notes?warehouse_id=1",
    "/api/shipyard/prewarehouse/counting/checklists?warehouse_id=1",
    "/api/shipyard/prewarehouse/drawing-counting/delivery-notes?warehouse_id=1",
)


def test_legacy_ticket_routes_are_not_registered(app):
    stale = sorted(
        rule.rule
        for rule in app.url_map.iter_rules()
        if rule.rule.startswith(LEGACY_PREFIXES)
    )
    assert stale == []


@pytest.mark.parametrize("path", LEGACY_SAMPLE_PATHS)
def test_legacy_ticket_routes_answer_404_without_authentication(client, path):
    response = client.get(path)
    assert response.status_code == 404, (path, response.get_json())


@pytest.mark.parametrize("path", LEGACY_SAMPLE_PATHS)
def test_legacy_ticket_routes_answer_404_when_logged_in(
    client, auth_headers, path
):
    response = client.get(path, headers=auth_headers)
    assert response.status_code == 404, (path, response.get_json())


@pytest.mark.parametrize("path", RETAINED_COLLECTIONS)
def test_prewarehouse_collections_keep_authentication_and_serve(
    client, auth_headers, path
):
    anonymous = client.get(path)
    assert anonymous.status_code == 401, (path, anonymous.get_json())

    response = client.get(path, headers=auth_headers)
    assert response.status_code == 200, (path, response.get_json())

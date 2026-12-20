"""B114: the retired one-stage inbound surface is no longer reachable."""

from __future__ import annotations

import uuid

import pytest


LEGACY_ROUTES = (
    ("POST", "/api/shipyard/inbound/acceptance-sheets"),
    ("GET", "/api/shipyard/inbound/acceptance-sheets"),
    ("GET", f"/api/shipyard/inbound/acceptance-sheets/{uuid.uuid4()}"),
    ("GET", f"/api/shipyard/inbound/acceptance-sheets/{uuid.uuid4()}/file"),
    ("PATCH", f"/api/shipyard/inbound/acceptance-sheets/{uuid.uuid4()}"),
    ("GET", f"/api/shipyard/inbound/acceptance-sheets/{uuid.uuid4()}/differences"),
    ("GET", "/api/shipyard/inbound/receipt-exceptions"),
    ("GET", f"/api/shipyard/inbound/receipt-exceptions/{uuid.uuid4()}"),
    ("POST", f"/api/shipyard/inbound/receipt-exceptions/{uuid.uuid4()}/close"),
    (
        "PATCH",
        f"/api/shipyard/inbound/receipt-exceptions/{uuid.uuid4()}"
        f"/lines/{uuid.uuid4()}",
    ),
    ("POST", "/api/shipyard/inbound/receipt-exceptions/backfill"),
    ("POST", f"/api/shipyard/inbound/tickets/{uuid.uuid4()}/label-recognition"),
    ("POST", f"/api/shipyard/inbound/tickets/{uuid.uuid4()}/receipts"),
    ("PUT", f"/api/shipyard/inbound/tickets/{uuid.uuid4()}/pallet-plan"),
    ("PUT", f"/api/shipyard/inbound/tickets/{uuid.uuid4()}/shortage"),
    ("POST", f"/api/shipyard/inbound/tickets/{uuid.uuid4()}/quarantine"),
    ("POST", f"/api/shipyard/inbound/tickets/{uuid.uuid4()}/quarantine/release"),
    ("POST", f"/api/shipyard/inbound/tickets/{uuid.uuid4()}/split"),
)


@pytest.mark.parametrize(("method", "path"), LEGACY_ROUTES)
def test_retired_inbound_routes_answer_404(client, auth_headers, method, path):
    response = client.open(path, method=method, headers=auth_headers)
    assert response.status_code == 404, (path, response.get_json())


def test_quarantine_zone_type_is_no_longer_configurable(client, auth_headers):
    response = client.post(
        "/api/admin/zones",
        json={
            "warehouse_id": 1,
            "zone_code": "LEGACY-Q",
            "zone_name": "旧隔离区",
            "zone_type": "QUARANTINE",
        },
        headers=auth_headers,
    )
    assert response.status_code == 400

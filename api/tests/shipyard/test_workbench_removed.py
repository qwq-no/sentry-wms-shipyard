"""B124: the retired shipyard workbench summary endpoint is no longer reachable."""

from __future__ import annotations

SUMMARY_URL = "/api/shipyard/workbench/summary?warehouse_id=1"


def test_retired_workbench_summary_answers_404(client, auth_headers):
    response = client.get(SUMMARY_URL, headers=auth_headers)
    assert response.status_code == 404, response.get_json()

    # The route is gone, so authentication never runs for either caller.
    anonymous = client.get(SUMMARY_URL)
    assert anonymous.status_code == 404, anonymous.get_json()

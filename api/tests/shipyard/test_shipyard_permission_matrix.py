import re
import uuid


def _login(client, username, password):
    response = client.post(
        "/api/auth/login",
        json={"username": username, "password": password},
    )
    assert response.status_code == 200, response.get_json()
    return {"Authorization": f"Bearer {response.get_json()['token']}"}


def _create_role_user(
    client,
    admin_headers,
    *,
    role,
    page_keys,
    warehouse_ids=None,
):
    username = f"matrix-{uuid.uuid4().hex[:12]}"
    password = "RoleDemo2026!"
    response = client.post(
        "/api/admin/users",
        json={
            "username": username,
            "password": password,
            "full_name": f"{role} matrix",
            "role": role,
            "warehouse_ids": warehouse_ids or [1],
        },
        headers=admin_headers,
    )
    assert response.status_code == 201, response.get_json()
    user_id = response.get_json()["user_id"]
    permissions = client.put(
        f"/api/admin/users/{user_id}/permissions",
        json={"page_keys": page_keys},
        headers=admin_headers,
    )
    assert permissions.status_code == 200, permissions.get_json()
    return _login(client, username, password)


def _route_path(rule):
    path = re.sub(
        r"<uuid:[^>]+>",
        "00000000-0000-0000-0000-000000000001",
        rule,
    )
    return re.sub(r"<int:[^>]+>", "1", path)


def _shipyard_routes(app):
    return sorted(
        (
            rule.rule,
            sorted(rule.methods - {"HEAD", "OPTIONS"}),
        )
        for rule in app.url_map.iter_rules()
        if rule.rule.startswith("/api/shipyard/")
    )


def _request_route(client, route, method, headers):
    return client.open(
        _route_path(route),
        method=method,
        headers=headers,
    )


def test_every_shipyard_route_requires_a_page_permission(client, auth_headers):
    admin_headers = _login(client, "admin", "admin")
    manager_without_shipyard_page = _create_role_user(
        client,
        admin_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["dashboard"],
    )
    routes = _shipyard_routes(client.application)

    assert routes
    for route, methods in routes:
        for method in methods:
            response = _request_route(
                client,
                route,
                method,
                manager_without_shipyard_page,
            )
            if route == "/api/shipyard/inbound/ticket-status":
                # B103: the read-only status query is role+warehouse scoped and
                # deliberately does not require the inventory page key. Without
                # warehouse_id it reaches its validation handler (400), not the
                # page-key guard (403).
                assert response.status_code == 400, response.get_json()
                continue
            if route == "/api/shipyard/prewarehouse/reports/overview":
                # B219: the read-only report overview is login + warehouse
                # scoped and deliberately does not require a page key. Without
                # warehouse_id it reaches its validation handler (400), not the
                # page-key guard (403).
                assert response.status_code == 400, response.get_json()
                continue
            if route == "/api/shipyard/prewarehouse/manufacturers":
                # B221: GET is login-only and global master data; POST is
                # ADMIN/SHIPYARD_MANAGER only. Neither requires a page key, so
                # this manager reaches the list or body validation handler.
                expected = 200 if method == "GET" else 422
                assert response.status_code == expected, response.get_json()
                continue
            if (
                route
                == "/api/shipyard/prewarehouse/manufacturers/<uuid:manufacturer_id>"
            ):
                # B221: PATCH is ADMIN/SHIPYARD_MANAGER only and does not
                # require a page key; the synthetic unknown id is 404.
                assert response.status_code == 404, response.get_json()
                continue
            assert response.status_code == 403, (
                route,
                method,
                response.status_code,
                response.get_json(),
            )


def test_every_shipyard_write_route_requires_a_business_role(
    client,
    auth_headers,
):
    admin_headers = _login(client, "admin", "admin")
    viewer_with_all_shipyard_pages = _create_role_user(
        client,
        admin_headers,
        role="VIEWER",
        page_keys=[
            "dashboard",
            "inbound",
            "shipyard-outbound",
            "shipyard-settings",
        ],
    )
    routes = _shipyard_routes(client.application)

    write_routes = [
        (route, method)
        for route, methods in routes
        for method in methods
        if method != "GET"
    ]
    assert write_routes
    for route, method in write_routes:
        response = _request_route(
            client,
            route,
            method,
            viewer_with_all_shipyard_pages,
        )
        assert response.status_code == 403, (
            route,
            method,
            response.status_code,
            response.get_json(),
        )
        assert response.get_json().get("error") == "role_forbidden"

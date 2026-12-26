def _login(client, username, password):
    response = client.post(
        "/api/auth/login",
        json={"username": username, "password": password},
    )
    assert response.status_code == 200, response.get_json()
    return {
        "Authorization": f"Bearer {response.get_json()['token']}",
    }


def test_role_templates_define_shipyard_access(client):
    auth_headers = _login(client, "admin", "admin")
    response = client.get("/api/admin/users/role-templates", headers=auth_headers)

    assert response.status_code == 200
    data = response.get_json()
    assert data["roles"] == [
        "ADMIN",
        "USER",
        "SHIPYARD_MANAGER",
        "RECEIVER",
        "OUTBOUND",
        "VIEWER",
    ]
    assert "shipyard-settings" in data["templates"]["SHIPYARD_MANAGER"]["page_keys"]
    assert data["templates"]["RECEIVER"]["functions"] == ["shipyard_receive"]
    assert data["templates"]["OUTBOUND"]["functions"] == ["shipyard_outbound"]
    assert data["templates"]["VIEWER"]["functions"] == []

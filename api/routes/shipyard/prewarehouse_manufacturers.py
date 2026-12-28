"""B221: company-wide prewarehouse manufacturer master data API."""

from __future__ import annotations

from flask import g, jsonify, request

from middleware.auth_middleware import require_auth
from middleware.db import with_db
from services.shipyard import prewarehouse_manufacturer_service as service

from . import require_shipyard_roles, shipyard_bp

PREWAREHOUSE_MANUFACTURER_WRITE_ROLES = ("SHIPYARD_MANAGER",)


@shipyard_bp.get("/prewarehouse/manufacturers")
@require_auth
@with_db
def get_prewarehouse_manufacturers():
    return jsonify(
        service.list_manufacturers(
            g.db,
            include_inactive_raw=request.args.get("include_inactive"),
            q_raw=request.args.get("q"),
        )
    )


@shipyard_bp.post("/prewarehouse/manufacturers")
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_MANUFACTURER_WRITE_ROLES)
@with_db
def post_prewarehouse_manufacturer():
    result = service.create_manufacturer(
        g.db,
        payload=request.get_json(silent=True),
        actor=g.current_user["username"],
    )
    return jsonify(result), 201


@shipyard_bp.patch("/prewarehouse/manufacturers/<uuid:manufacturer_id>")
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_MANUFACTURER_WRITE_ROLES)
@with_db
def patch_prewarehouse_manufacturer(manufacturer_id):
    result = service.update_manufacturer(
        g.db,
        manufacturer_id=str(manufacturer_id),
        payload=request.get_json(silent=True),
        actor=g.current_user["username"],
    )
    return jsonify(result)

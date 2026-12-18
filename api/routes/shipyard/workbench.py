"""Shipyard workbench headline summary endpoint (B99)."""

from __future__ import annotations

from flask import g, jsonify, request

from middleware.auth_middleware import (
    check_warehouse_access,
    require_admin_or_page_permission,
    require_auth,
)
from middleware.db import with_db
from services.shipyard.workbench_service import workbench_summary

from . import require_shipyard_roles, shipyard_bp

WORKBENCH_ROLES = ("SHIPYARD_MANAGER",)


@shipyard_bp.get("/workbench/summary")
@require_auth
@require_shipyard_roles(*WORKBENCH_ROLES)
@require_admin_or_page_permission("inventory")
@with_db
def get_shipyard_workbench_summary():
    try:
        warehouse_id = int(request.args.get("warehouse_id", ""))
    except (TypeError, ValueError):
        return jsonify({"error": "warehouse_id must be an integer"}), 400
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    return jsonify(workbench_summary(g.db, warehouse_id=warehouse_id))

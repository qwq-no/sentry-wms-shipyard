"""Read-only shipyard inventory endpoints: tickets, detail and the zone board."""

from __future__ import annotations

from flask import g, jsonify, request

from middleware.auth_middleware import (
    check_warehouse_access,
    require_admin_or_page_permission,
    require_auth,
)
from middleware.db import with_db
from services.shipyard.inventory_query_service import (
    TICKET_STATUSES,
    get_ticket,
    list_tickets,
    summarize_inventory,
)

from . import shipyard_bp

_DEFAULT_LIMIT = 50
_MAX_LIMIT = 200


def _invalid(code: str):
    return jsonify({"error": code}), 400


def _warehouse_id() -> int | None:
    try:
        return int(request.args.get("warehouse_id", ""))
    except (TypeError, ValueError):
        return None


def _optional_int(name: str, code: str) -> tuple[int | None, tuple | None]:
    raw = (request.args.get(name) or "").strip()
    if not raw:
        return None, None
    try:
        return int(raw), None
    except (TypeError, ValueError):
        return None, _invalid(code)


@shipyard_bp.get("/inventory/tickets")
@require_auth
@require_admin_or_page_permission("inventory")
@with_db
def get_inventory_tickets():
    warehouse_id = _warehouse_id()
    if warehouse_id is None:
        return _invalid("invalid_warehouse_id")
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied

    try:
        limit = int(request.args.get("limit", str(_DEFAULT_LIMIT)))
    except (TypeError, ValueError):
        return _invalid("invalid_limit")
    if limit < 1 or limit > _MAX_LIMIT:
        return _invalid("invalid_limit")

    try:
        offset = int(request.args.get("offset", "0"))
    except (TypeError, ValueError):
        return _invalid("invalid_offset")
    if offset < 0:
        return _invalid("invalid_offset")

    status = (request.args.get("status") or "").strip().upper() or None
    if status is not None and status not in TICKET_STATUSES:
        return _invalid("invalid_status")

    zone_id, error = _optional_int("zone_id", "invalid_zone_id")
    if error is not None:
        return error
    bin_id, error = _optional_int("bin_id", "invalid_bin_id")
    if error is not None:
        return error

    q = (request.args.get("q") or "").strip() or None
    ship_no = (request.args.get("ship_no") or "").strip() or None

    return jsonify(
        list_tickets(
            g.db,
            warehouse_id=warehouse_id,
            q=q,
            ship_no=ship_no,
            status=status,
            zone_id=zone_id,
            bin_id=bin_id,
            limit=limit,
            offset=offset,
        )
    )


@shipyard_bp.get("/inventory/tickets/<uuid:ticket_id>")
@require_auth
@require_admin_or_page_permission("inventory")
@with_db
def get_inventory_ticket(ticket_id):
    warehouse_id = _warehouse_id()
    if warehouse_id is None:
        return _invalid("invalid_warehouse_id")
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied

    payload = get_ticket(
        g.db, warehouse_id=warehouse_id, ticket_id=str(ticket_id)
    )
    if payload is None:
        return jsonify({"error": "ticket_not_found"}), 404
    return jsonify(payload)


@shipyard_bp.get("/inventory/summary")
@require_auth
@require_admin_or_page_permission("inventory")
@with_db
def get_inventory_summary():
    warehouse_id = _warehouse_id()
    if warehouse_id is None:
        return _invalid("invalid_warehouse_id")
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    return jsonify(summarize_inventory(g.db, warehouse_id=warehouse_id))

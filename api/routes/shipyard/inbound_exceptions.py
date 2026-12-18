"""New-flow inbound exception list, detail and processing APIs (B110)."""

from __future__ import annotations

from flask import g, jsonify, request

from middleware.auth_middleware import check_warehouse_access, require_auth
from middleware.auth_middleware import require_admin_or_page_permission
from middleware.db import with_db
from schemas.shipyard import ProcessInboundExceptionRequest
from services.shipyard.inbound_exception_service import (
    EXCEPTION_STATUSES,
    EXCEPTION_TYPES,
    get_inbound_exception,
    list_claim_targets,
    list_inbound_exceptions,
    process_inbound_exception,
)
from utils.validation import validate_body

from . import require_shipyard_roles, shipyard_bp

EXCEPTION_READ_ROLES = ("SHIPYARD_MANAGER", "VIEWER")
EXCEPTION_WRITE_ROLES = ("SHIPYARD_MANAGER",)
_DEFAULT_LIMIT = 50
_MAX_LIMIT = 200


def _invalid(code: str, **details):
    body = {"error": code}
    body.update(details)
    return jsonify(body), 400


def _paging():
    try:
        limit = int(request.args.get("limit", str(_DEFAULT_LIMIT)))
    except (TypeError, ValueError):
        return None, _invalid("invalid_limit")
    if limit < 1 or limit > _MAX_LIMIT:
        return None, _invalid("invalid_limit")
    try:
        offset = int(request.args.get("offset", "0"))
    except (TypeError, ValueError):
        return None, _invalid("invalid_offset")
    if offset < 0:
        return None, _invalid("invalid_offset")
    return (limit, offset), None


@shipyard_bp.get("/inbound/exceptions")
@require_auth
@require_shipyard_roles(*EXCEPTION_READ_ROLES)
@require_admin_or_page_permission("inbound")
@with_db
def list_inbound_exceptions_api():
    try:
        warehouse_id = int(request.args.get("warehouse_id", ""))
    except (TypeError, ValueError):
        return _invalid("invalid_warehouse_id")
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    paging, error = _paging()
    if error is not None:
        return error
    limit, offset = paging
    status = (request.args.get("status") or "").strip().upper() or None
    if status is not None and status not in EXCEPTION_STATUSES:
        return _invalid("invalid_status")
    exception_type = (
        (request.args.get("exception_type") or "").strip().upper() or None
    )
    if exception_type is not None and exception_type not in EXCEPTION_TYPES:
        return _invalid("invalid_exception_type")
    return jsonify(
        list_inbound_exceptions(
            g.db,
            warehouse_id=warehouse_id,
            status=status,
            exception_type=exception_type,
            limit=limit,
            offset=offset,
        )
    )


@shipyard_bp.get("/inbound/exceptions/<uuid:exception_id>")
@require_auth
@require_shipyard_roles(*EXCEPTION_READ_ROLES)
@require_admin_or_page_permission("inbound")
@with_db
def get_inbound_exception_api(exception_id):
    payload = get_inbound_exception(g.db, exception_id=str(exception_id))
    ok, denied = check_warehouse_access(payload["warehouse_id"])
    if not ok:
        return denied
    return jsonify(payload)


@shipyard_bp.get("/inbound/exceptions/<uuid:exception_id>/claim-targets")
@require_auth
@require_shipyard_roles(*EXCEPTION_READ_ROLES)
@require_admin_or_page_permission("inbound")
@with_db
def list_claim_targets_api(exception_id):
    payload = get_inbound_exception(g.db, exception_id=str(exception_id))
    ok, denied = check_warehouse_access(payload["warehouse_id"])
    if not ok:
        return denied
    return jsonify(list_claim_targets(g.db, exception_id=str(exception_id)))


@shipyard_bp.post("/inbound/exceptions/<uuid:exception_id>/process")
@require_auth
@require_shipyard_roles(*EXCEPTION_WRITE_ROLES)
@require_admin_or_page_permission("inbound")
@validate_body(ProcessInboundExceptionRequest)
@with_db
def process_inbound_exception_api(exception_id, validated):
    payload = get_inbound_exception(g.db, exception_id=str(exception_id))
    ok, denied = check_warehouse_access(payload["warehouse_id"])
    if not ok:
        return denied
    return jsonify(
        process_inbound_exception(
            g.db,
            exception_id=str(exception_id),
            handling_method=validated.handling_method,
            note=validated.note,
            actor=g.current_user["username"],
            target_ticket_id=(
                str(validated.ticket_id)
                if validated.ticket_id is not None
                else None
            ),
        )
    )

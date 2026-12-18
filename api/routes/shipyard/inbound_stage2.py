"""Inbound stage 2 allocation/finalization and ticket suffix status (B103)."""

from __future__ import annotations

from uuid import UUID

from flask import g, jsonify, request

from middleware.auth_middleware import check_warehouse_access, require_auth
from middleware.auth_middleware import require_admin_or_page_permission
from middleware.db import with_db
from schemas.shipyard import AssignInboundScanPalletRequest
from services.shipyard.inbound_finalization_service import (
    assign_scan_pallet,
    finalize_receipt_batch,
    list_candidates,
)
from services.shipyard.inbound_registration_service import get_receipt_batch
from services.shipyard.inbound_ticket_status_service import list_ticket_status
from utils.validation import validate_body

from . import require_shipyard_roles, shipyard_bp

STAGE2_EDIT_ROLES = ("SHIPYARD_MANAGER",)
TICKET_STATUS_ROLES = (
    "SHIPYARD_MANAGER",
    "RECEIVER",
    "OUTBOUND",
    "VIEWER",
)


def _batch_warehouse_or_response(batch_id):
    payload = get_receipt_batch(g.db, batch_id=str(batch_id))
    ok, denied = check_warehouse_access(payload["batch"]["warehouse_id"])
    if not ok:
        return None, denied
    return payload["batch"], None


@shipyard_bp.get("/inbound/receipt-batches/<uuid:batch_id>/candidates")
@require_auth
@require_shipyard_roles(*STAGE2_EDIT_ROLES)
@require_admin_or_page_permission("inbound")
@with_db
def get_inbound_candidates(batch_id):
    _batch, denied = _batch_warehouse_or_response(batch_id)
    if denied is not None:
        return denied
    raw_scan_id = (request.args.get("scan_id") or "").strip()
    scan_id = None
    if raw_scan_id:
        try:
            scan_id = str(UUID(raw_scan_id))
        except ValueError:
            return jsonify({"error": "scan_id must be a UUID"}), 400
    return jsonify(
        list_candidates(
            g.db,
            batch_id=str(batch_id),
            scan_id=scan_id,
        )
    )


@shipyard_bp.put(
    "/inbound/receipt-batches/<uuid:batch_id>/scan-pallets/<uuid:scan_id>/assignment"
)
@shipyard_bp.patch(
    "/inbound/receipt-batches/<uuid:batch_id>/scan-pallets/<uuid:scan_id>/assignment"
)
@require_auth
@require_shipyard_roles(*STAGE2_EDIT_ROLES)
@require_admin_or_page_permission("inbound")
@validate_body(AssignInboundScanPalletRequest)
@with_db
def assign_inbound_scan_pallet(batch_id, scan_id, validated):
    _batch, denied = _batch_warehouse_or_response(batch_id)
    if denied is not None:
        return denied
    result = assign_scan_pallet(
        g.db,
        batch_id=str(batch_id),
        scan_id=str(scan_id),
        changes=validated.model_dump(exclude_unset=True),
        actor=g.current_user["username"],
    )
    return jsonify(result)


@shipyard_bp.post("/inbound/receipt-batches/<uuid:batch_id>/finalize")
@require_auth
@require_shipyard_roles(*STAGE2_EDIT_ROLES)
@require_admin_or_page_permission("inbound")
@with_db
def finalize_inbound_receipt_batch(batch_id):
    _batch, denied = _batch_warehouse_or_response(batch_id)
    if denied is not None:
        return denied
    return jsonify(
        finalize_receipt_batch(
            g.db,
            batch_id=str(batch_id),
            actor=g.current_user["username"],
        )
    )


@shipyard_bp.get("/inbound/ticket-status")
@require_auth
@require_shipyard_roles(*TICKET_STATUS_ROLES)
@with_db
def get_inbound_ticket_status():
    try:
        warehouse_id = int(request.args.get("warehouse_id", ""))
    except (TypeError, ValueError):
        return jsonify({"error": "invalid_warehouse_id"}), 400
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied

    try:
        limit = int(request.args.get("limit", "50"))
    except (TypeError, ValueError):
        return jsonify({"error": "invalid_limit"}), 400
    if limit < 1 or limit > 200:
        return jsonify({"error": "invalid_limit"}), 400
    try:
        offset = int(request.args.get("offset", "0"))
    except (TypeError, ValueError):
        return jsonify({"error": "invalid_offset"}), 400
    if offset < 0:
        return jsonify({"error": "invalid_offset"}), 400
    q = (request.args.get("q") or "").strip() or None
    return jsonify(
        list_ticket_status(
            g.db,
            warehouse_id=warehouse_id,
            q=q,
            limit=limit,
            offset=offset,
        )
    )

"""Inbound stage 1 receipt batches and scan pallets (B101)."""

from __future__ import annotations

from uuid import UUID

from flask import g, jsonify, request
from pydantic import ValidationError

from middleware.auth_middleware import (
    check_warehouse_access,
    require_admin_or_page_permission,
    require_auth,
)
from middleware.db import with_db
from schemas.shipyard import (
    CreateReceiptBatchRequest,
    UpdateInboundScanPalletRequest,
    VoidInboundScanPalletRequest,
)
from services.shipyard.inbound_registration_service import (
    create_receipt_batch,
    get_receipt_batch,
    list_receipt_batches,
    register_scan_pallet,
    update_scan_pallet,
    void_scan_pallet,
)
from utils.uploads import (
    UnsupportedImageError,
    UploadTooLargeError,
    detect_image_content_type,
    ensure_decodable,
    read_upload_bytes,
    safe_upload_name,
)
from utils.validation import validate_body

from . import require_shipyard_roles, shipyard_bp

RECEIPT_BATCH_ROLES = ("SHIPYARD_MANAGER", "RECEIVER")
SCAN_EDIT_ROLES = ("SHIPYARD_MANAGER",)


def _parse_void_body():
    """Allow an empty body and a JSON body with an optional reason (B108)."""

    raw_bytes = request.get_data(cache=True)
    if not raw_bytes:
        return VoidInboundScanPalletRequest(), None
    if request.mimetype != "application/json":
        return None, (
            jsonify(
                {
                    "error": "unsupported_media_type",
                    "message": "Content-Type must be application/json",
                }
            ),
            415,
        )
    raw = request.get_json(silent=True)
    if not isinstance(raw, dict):
        return None, (
            jsonify(
                {
                    "error": "validation_error",
                    "details": [
                        {
                            "type": "model_attributes_type",
                            "loc": [],
                            "msg": "Body must be a JSON object",
                        }
                    ],
                }
            ),
            400,
        )
    try:
        return VoidInboundScanPalletRequest.model_validate(raw), None
    except ValidationError as exc:
        return None, (
            jsonify(
                {
                    "error": "validation_error",
                    "details": [
                        {
                            "type": error["type"],
                            "loc": list(error["loc"]),
                            "msg": error["msg"],
                        }
                        for error in exc.errors()
                    ],
                }
            ),
            400,
        )


def _parse_optional_bin_id(raw: str | None):
    if raw is None or not raw.strip():
        return None, None
    try:
        value = int(raw.strip())
    except (TypeError, ValueError):
        return None, (
            jsonify({"error": "physical_bin_id must be an integer"}),
            400,
        )
    return value, None


@shipyard_bp.post("/inbound/receipt-batches")
@require_auth
@require_shipyard_roles(*RECEIPT_BATCH_ROLES)
@require_admin_or_page_permission("inbound")
@validate_body(CreateReceiptBatchRequest)
@with_db
def create_inbound_receipt_batch(validated):
    ok, denied = check_warehouse_access(validated.warehouse_id)
    if not ok:
        return denied
    payload = create_receipt_batch(
        g.db,
        warehouse_id=validated.warehouse_id,
        manifest_id=str(validated.manifest_id) if validated.manifest_id else None,
        source=validated.source,
        delivery_note_no=validated.delivery_note_no,
        arrival_date=validated.arrival_date,
        created_by=g.current_user["username"],
    )
    return jsonify(payload), 201


@shipyard_bp.get("/inbound/receipt-batches")
@require_auth
@require_shipyard_roles(*RECEIPT_BATCH_ROLES)
@require_admin_or_page_permission("inbound")
@with_db
def get_inbound_receipt_batches():
    try:
        warehouse_id = int(request.args.get("warehouse_id", ""))
    except (TypeError, ValueError):
        return jsonify({"error": "warehouse_id must be an integer"}), 400
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    return jsonify(
        list_receipt_batches(
            g.db,
            warehouse_id=warehouse_id,
            status=request.args.get("status"),
        )
    )


@shipyard_bp.get("/inbound/receipt-batches/<uuid:batch_id>")
@require_auth
@require_shipyard_roles(*RECEIPT_BATCH_ROLES)
@require_admin_or_page_permission("inbound")
@with_db
def get_inbound_receipt_batch(batch_id):
    payload = get_receipt_batch(g.db, batch_id=str(batch_id))
    ok, denied = check_warehouse_access(payload["batch"]["warehouse_id"])
    if not ok:
        return denied
    return jsonify(payload)


@shipyard_bp.post("/inbound/receipt-batches/<uuid:batch_id>/scan-pallets")
@require_auth
@require_shipyard_roles(*RECEIPT_BATCH_ROLES)
@require_admin_or_page_permission("inbound")
@with_db
def create_inbound_scan_pallet(batch_id):
    payload = get_receipt_batch(g.db, batch_id=str(batch_id))
    warehouse_id = payload["batch"]["warehouse_id"]
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied

    if not request.mimetype.startswith("multipart/form-data"):
        return jsonify(
            {
                "error": "unsupported_media_type",
                "message": "请使用 multipart/form-data 上传吊牌照片",
            }
        ), 415
    uploaded = request.files.get("file")
    if uploaded is None or not uploaded.filename:
        return jsonify({"error": "file_required"}), 400
    try:
        content = read_upload_bytes(uploaded)
        content_type = detect_image_content_type(content)
        ensure_decodable(content, content_type)
    except UploadTooLargeError as exc:
        return jsonify({"error": "file_too_large", "message": str(exc)}), 413
    except UnsupportedImageError as exc:
        return jsonify({"error": "unsupported_file_type", "message": str(exc)}), 415

    physical_bin_id, error = _parse_optional_bin_id(
        request.form.get("physical_bin_id")
    )
    if error is not None:
        return error

    raw_ticket_id = (request.form.get("ticket_id") or "").strip()
    ticket_id = None
    if raw_ticket_id:
        try:
            ticket_id = str(UUID(raw_ticket_id))
        except ValueError:
            return jsonify({"error": "ticket_id must be a UUID"}), 400

    result = register_scan_pallet(
        g.db,
        batch_id=str(batch_id),
        warehouse_id=warehouse_id,
        actual_quantity=request.form.get("actual_quantity"),
        quality_status=request.form.get("quality_status"),
        quality_reason=request.form.get("quality_reason"),
        quality_source=request.form.get("quality_source"),
        tag_suffix=request.form.get("tag_suffix"),
        physical_bin_id=physical_bin_id,
        ticket_id=ticket_id,
        note=request.form.get("note"),
        file_name=safe_upload_name(uploaded.filename, fallback="pallet-label"),
        content_type=content_type,
        content=content,
        actor=g.current_user["username"],
    )
    return jsonify(result), 201


def _update_inbound_scan_pallet(batch_id, scan_id, validated):
    payload = get_receipt_batch(g.db, batch_id=str(batch_id))
    ok, denied = check_warehouse_access(payload["batch"]["warehouse_id"])
    if not ok:
        return denied
    result = update_scan_pallet(
        g.db,
        batch_id=str(batch_id),
        scan_id=str(scan_id),
        changes=validated.model_dump(exclude_unset=True),
        actor=g.current_user["username"],
    )
    return jsonify(result)


@shipyard_bp.put("/inbound/receipt-batches/<uuid:batch_id>/scan-pallets/<uuid:scan_id>")
@shipyard_bp.patch("/inbound/receipt-batches/<uuid:batch_id>/scan-pallets/<uuid:scan_id>")
@require_auth
@require_shipyard_roles(*SCAN_EDIT_ROLES)
@require_admin_or_page_permission("inbound")
@validate_body(UpdateInboundScanPalletRequest)
@with_db
def update_inbound_scan_pallet(batch_id, scan_id, validated):
    return _update_inbound_scan_pallet(batch_id, scan_id, validated)


@shipyard_bp.post(
    "/inbound/receipt-batches/<uuid:batch_id>/scan-pallets/<uuid:scan_id>/void"
)
@require_auth
@require_shipyard_roles(*SCAN_EDIT_ROLES)
@require_admin_or_page_permission("inbound")
@with_db
def void_inbound_scan_pallet(batch_id, scan_id):
    payload = get_receipt_batch(g.db, batch_id=str(batch_id))
    ok, denied = check_warehouse_access(payload["batch"]["warehouse_id"])
    if not ok:
        return denied
    body, error = _parse_void_body()
    if error is not None:
        return error
    result = void_scan_pallet(
        g.db,
        batch_id=str(batch_id),
        scan_id=str(scan_id),
        reason=body.reason,
        actor=g.current_user["username"],
    )
    return jsonify(result)

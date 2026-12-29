"""Prewarehouse v1 delivery-detail imports and pallet-group read endpoints."""

from __future__ import annotations

from datetime import datetime, timezone
from io import BytesIO
from uuid import UUID

from flask import Response, g, jsonify, request, send_file

from middleware.auth_middleware import (
    check_warehouse_access,
    require_admin_or_page_permission,
    require_auth,
)
from middleware.db import with_db
from services.shipyard.errors import (
    PreWarehouseChecklistNotFoundError,
    PreWarehouseCountSessionNotFoundError,
    PreWarehouseDrawingCountSessionNotFoundError,
    PreWarehouseDrawingLabelPhotoNotFoundError,
    PreWarehouseExceptionNotFoundError,
    PreWarehouseInboundExceptionNotFoundError,
    PreWarehouseInboundImportNotFoundError,
    PreWarehouseOutboundImportNotFoundError,
    PreWarehouseOutboundImportValidationError,
    PreWarehouseOutboundLabelPhotoNotFoundError,
    PreWarehouseOutboundNotFoundError,
    PreWarehouseOutboundOcrDraftNotFoundError,
    PreWarehouseOutboundOcrDraftValidationError,
    PreWarehouseOutboundValidationError,
    PreWarehousePalletGroupNotFoundError,
    PreWarehousePoolNotFoundError,
    PreWarehouseStockMoveNotFoundError,
)
from services.shipyard.prewarehouse_parser import PrewarehouseParseError
from services.shipyard.prewarehouse_count_service import (
    close_prewarehouse_count_session,
    get_prewarehouse_checklist,
    get_prewarehouse_checklist_warehouse_id,
    get_prewarehouse_count_session as read_prewarehouse_count_session,
    get_prewarehouse_count_session_warehouse_id,
    list_prewarehouse_checklists,
    list_prewarehouse_delivery_notes,
    open_prewarehouse_count_session,
    record_prewarehouse_count_registration,
)
from services.shipyard.prewarehouse_drawing_count_service import (
    close_prewarehouse_drawing_count_session,
    get_prewarehouse_drawing_count_session as read_prewarehouse_drawing_count_session,
    get_prewarehouse_drawing_count_session_warehouse_id,
    list_prewarehouse_drawing_delivery_notes,
    open_prewarehouse_drawing_count_session,
    record_prewarehouse_drawing_count_registration,
)
from services.shipyard.prewarehouse_drawing_label_photo_service import (
    get_prewarehouse_drawing_label_photo,
    get_prewarehouse_drawing_label_photo_warehouse_id,
    upload_prewarehouse_drawing_label_photo,
)
from services.shipyard.prewarehouse_in_stock_service import (
    export_prewarehouse_in_stock_csv,
    get_prewarehouse_in_stock_filter_options,
    get_prewarehouse_in_stock_object as read_prewarehouse_in_stock_object,
    get_prewarehouse_in_stock_object_warehouse_id,
    list_prewarehouse_in_stock_locations,
    list_prewarehouse_in_stock_objects,
    normalize_prewarehouse_in_stock_filters,
    parse_prewarehouse_in_stock_object_id,
)
from services.shipyard.prewarehouse_inbound_import_service import (
    get_prewarehouse_inbound_import_file,
    get_prewarehouse_inbound_import_warehouse_id,
    list_prewarehouse_inbound_imports,
)
from services.shipyard.prewarehouse_report_service import (
    build_prewarehouse_report_overview,
)
from services.shipyard.prewarehouse_stock_move_service import (
    move_prewarehouse_in_stock_object,
)
from services.shipyard.prewarehouse_inbound_exception_service import (
    get_prewarehouse_inbound_exception as read_prewarehouse_inbound_exception,
    get_prewarehouse_inbound_exception_warehouse_id,
    list_prewarehouse_inbound_exceptions,
    record_prewarehouse_unexpected_receipt,
    resolve_prewarehouse_inbound_exception,
)
from services.shipyard.prewarehouse_pool_service import (
    get_prewarehouse_pool as read_prewarehouse_pool,
    get_prewarehouse_pool_warehouse_id,
    list_prewarehouse_pools,
)
from services.shipyard.prewarehouse_outbound_service import (
    confirm_prewarehouse_outbound_handover,
    confirm_prewarehouse_outbound_shipment,
    confirm_prewarehouse_outbound_signoff,
    confirm_prewarehouse_outbound_line,
    create_prewarehouse_outbound_order,
    get_prewarehouse_outbound_label_photo,
    get_prewarehouse_outbound_label_photo_warehouse_id,
    get_prewarehouse_outbound_line_candidates,
    get_prewarehouse_outbound_order as read_prewarehouse_outbound_order,
    get_prewarehouse_outbound_order_warehouse_id,
    list_prewarehouse_outbound_orders,
    load_prewarehouse_outbound_order,
    unload_prewarehouse_outbound_order,
    upload_prewarehouse_outbound_label_photo,
    void_prewarehouse_outbound_handover,
    void_prewarehouse_outbound_shipment,
    void_prewarehouse_outbound_signoff,
    withdraw_prewarehouse_outbound_order,
)
from services.shipyard.prewarehouse_outbound_dispatch_note import (
    get_prewarehouse_outbound_dispatch_note,
)
from services.shipyard.prewarehouse_outbound_import_service import (
    confirm_prewarehouse_outbound_import,
    create_prewarehouse_outbound_import,
    get_prewarehouse_outbound_import as read_prewarehouse_outbound_import,
    get_prewarehouse_outbound_import_file,
    get_prewarehouse_outbound_import_warehouse_id,
    list_prewarehouse_outbound_imports,
)
from services.shipyard.prewarehouse_outbound_ocr_service import (
    confirm_prewarehouse_outbound_ocr_draft,
    create_prewarehouse_outbound_ocr_draft,
    get_prewarehouse_outbound_ocr_draft as read_prewarehouse_outbound_ocr_draft,
    get_prewarehouse_outbound_ocr_draft_warehouse_id,
    get_prewarehouse_outbound_ocr_file,
    list_prewarehouse_outbound_ocr_drafts,
    recognize_prewarehouse_outbound_ocr_draft,
    update_prewarehouse_outbound_ocr_draft,
)
from services.shipyard.prewarehouse_service import (
    PREWAREHOUSE_EXCEPTION_STATUSES,
    PREWAREHOUSE_EXCEPTION_TYPES,
    get_prewarehouse_exception,
    get_prewarehouse_exception_warehouse_id,
    get_prewarehouse_pallet_group,
    get_prewarehouse_pallet_group_warehouse_id,
    import_prewarehouse_workbook,
    list_prewarehouse_exceptions,
    list_prewarehouse_pallets,
    list_prewarehouse_storage_locations,
    record_prewarehouse_receipt,
)
from utils.uploads import (
    UnsupportedImageError,
    UploadTooLargeError,
    detect_image_content_type,
    ensure_decodable,
    read_upload_bytes,
    safe_upload_name,
)

from . import require_shipyard_roles, shipyard_bp

XLSX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
PREWAREHOUSE_IMPORT_ROLES = ("SHIPYARD_MANAGER",)
PREWAREHOUSE_RECEIPT_ROLES = ("SHIPYARD_MANAGER", "RECEIVER")
PREWAREHOUSE_COUNT_WRITE_ROLES = ("SHIPYARD_MANAGER", "RECEIVER")
PREWAREHOUSE_DRAWING_COUNT_WRITE_ROLES = ("SHIPYARD_MANAGER", "RECEIVER")
PREWAREHOUSE_OUTBOUND_WRITE_ROLES = ("SHIPYARD_MANAGER", "OUTBOUND")
PREWAREHOUSE_STOCK_MOVE_WRITE_ROLES = ("SHIPYARD_MANAGER", "RECEIVER")
PREWAREHOUSE_OUTBOUND_PAGE_KEY = "shipyard-outbound"


def _prewarehouse_query_bool(name):
    raw = (request.args.get(name) or "").strip()
    if not raw:
        return None
    if raw not in ("true", "false"):
        raise ValueError(f"{name} must be true or false")
    return raw == "true"


def _prewarehouse_repeated_trimmed(name):
    return tuple(
        value.strip()
        for value in request.args.getlist(name)
        if value.strip()
    )


def _prewarehouse_import_ids():
    import_ids = []
    for raw in _prewarehouse_repeated_trimmed("import_id"):
        try:
            import_ids.append(str(UUID(raw)))
        except (ValueError, AttributeError) as exc:
            raise ValueError("import_id must be a UUID") from exc
    return tuple(import_ids)


def _prewarehouse_in_stock_column_filters():
    return normalize_prewarehouse_in_stock_filters(
        ship_no=_prewarehouse_repeated_trimmed("ship_no"),
        pallet_no=_prewarehouse_repeated_trimmed("pallet_no"),
        drawing_no=_prewarehouse_repeated_trimmed("drawing_no"),
        item_name=_prewarehouse_repeated_trimmed("item_name"),
        material_spec=_prewarehouse_repeated_trimmed("material_spec"),
        object_type=_prewarehouse_repeated_trimmed("object_type"),
        stock_status=_prewarehouse_repeated_trimmed("stock_status"),
    )


def _prewarehouse_inbound_import_request_invalid(message):
    return jsonify(
        {"error": "prewarehouse_inbound_import_request_invalid", "message": message}
    ), 400


@shipyard_bp.post("/prewarehouse/imports")
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_IMPORT_ROLES)
@require_admin_or_page_permission("inbound")
@with_db
def import_prewarehouse_delivery_detail():
    if not (request.mimetype or "").startswith("multipart/form-data"):
        return jsonify(
            {
                "error": "unsupported_media_type",
                "message": "请使用 multipart/form-data 上传 Excel 交货明细",
            }
        ), 415

    uploaded = request.files.get("file")
    if uploaded is None or not uploaded.filename:
        return jsonify({"error": "file_required"}), 400
    source_file_name = safe_upload_name(
        uploaded.filename,
        fallback="prewarehouse-delivery.xlsx",
    )
    if not source_file_name.lower().endswith(".xlsx"):
        return jsonify(
            {
                "error": "unsupported_file_type",
                "message": "前置仓交货明细仅接受 .xlsx 文件",
            }
        ), 415

    try:
        warehouse_id = int(request.form.get("warehouse_id", ""))
    except (TypeError, ValueError):
        return jsonify({"error": "warehouse_id is required"}), 400
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied

    try:
        content = read_upload_bytes(uploaded)
    except UploadTooLargeError as exc:
        return jsonify({"error": "file_too_large", "message": str(exc)}), 413
    if not content:
        return jsonify({"error": "empty_file"}), 400

    sheet_name = (request.form.get("sheet_name") or "").strip() or None
    try:
        payload = import_prewarehouse_workbook(
            g.db,
            warehouse_id=warehouse_id,
            source_file_name=source_file_name,
            content=content,
            imported_by=g.current_user["username"],
            sheet_name=sheet_name,
        )
    except PrewarehouseParseError as exc:
        body = dict(exc.details)
        body["error"] = exc.code
        body["message"] = str(exc)
        return jsonify(body), exc.status_code
    return jsonify(payload), 201


@shipyard_bp.get("/prewarehouse/imports")
@require_auth
@require_admin_or_page_permission("inbound")
@with_db
def get_prewarehouse_imports():
    try:
        warehouse_id = int(request.args.get("warehouse_id", ""))
        limit = int(request.args.get("limit", "50"))
        offset = int(request.args.get("offset", "0"))
    except (TypeError, ValueError):
        return _prewarehouse_inbound_import_request_invalid(
            "warehouse_id, limit and offset must be integers"
        )
    if warehouse_id <= 0 or limit < 1 or limit > 200 or offset < 0:
        return _prewarehouse_inbound_import_request_invalid(
            "warehouse_id must be positive, limit 1..200 and offset >= 0"
        )
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    q = (request.args.get("q") or "").strip() or None
    return jsonify(
        list_prewarehouse_inbound_imports(
            g.db,
            warehouse_id=warehouse_id,
            limit=limit,
            offset=offset,
            q=q,
        )
    )


@shipyard_bp.get("/prewarehouse/imports/<uuid:import_id>/file")
@require_auth
@require_admin_or_page_permission("inbound")
@with_db
def get_prewarehouse_import_file_route(import_id):
    warehouse_id = get_prewarehouse_inbound_import_warehouse_id(
        g.db, import_id=str(import_id)
    )
    if warehouse_id is None:
        raise PreWarehouseInboundImportNotFoundError("入库导入记录不存在")
    ok, _denied = check_warehouse_access(warehouse_id)
    if not ok:
        # Unknown and cross-warehouse ids must be indistinguishable.
        raise PreWarehouseInboundImportNotFoundError("入库导入记录不存在")
    original = get_prewarehouse_inbound_import_file(
        g.db, import_id=str(import_id)
    )
    if original is None:
        raise PreWarehouseInboundImportNotFoundError("入库导入记录不存在")
    response = send_file(
        BytesIO(original["source_file_bytes"]),
        mimetype=XLSX_CONTENT_TYPE,
        as_attachment=True,
        download_name=safe_upload_name(
            original["source_file_name"], fallback="prewarehouse-delivery.xlsx"
        ),
        max_age=0,
    )
    response.headers["Cache-Control"] = "no-store"
    return response


@shipyard_bp.get("/prewarehouse/reports/overview")
@require_auth
@with_db
def get_prewarehouse_report_overview():
    try:
        warehouse_id = int(request.args.get("warehouse_id", ""))
    except (TypeError, ValueError):
        return jsonify(
            {
                "error": "prewarehouse_report_request_invalid",
                "message": "warehouse_id 必须是正整数",
                "field": "warehouse_id",
            }
        ), 400
    if warehouse_id <= 0:
        return jsonify(
            {
                "error": "prewarehouse_report_request_invalid",
                "message": "warehouse_id 必须是正整数",
                "field": "warehouse_id",
            }
        ), 400
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    date_text = (request.args.get("date") or "").strip() or None
    payload = build_prewarehouse_report_overview(
        g.db, warehouse_id=warehouse_id, date_text=date_text
    )
    response = jsonify(payload)
    response.headers["Cache-Control"] = "no-store"
    return response


@shipyard_bp.get("/prewarehouse/pools")
@require_auth
@require_admin_or_page_permission("inbound")
@with_db
def get_prewarehouse_pools():
    try:
        warehouse_id = int(request.args.get("warehouse_id", ""))
        limit = int(request.args.get("limit", "50"))
        offset = int(request.args.get("offset", "0"))
    except (TypeError, ValueError):
        return jsonify(
            {"error": "warehouse_id, limit and offset must be integers"}
        ), 400
    if limit < 1 or limit > 200 or offset < 0:
        return jsonify(
            {"error": "limit must be 1..200 and offset must be >= 0"}
        ), 400
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    q = (request.args.get("q") or "").strip() or None
    return jsonify(
        list_prewarehouse_pools(
            g.db,
            warehouse_id=warehouse_id,
            limit=limit,
            offset=offset,
            q=q,
        )
    )


@shipyard_bp.get("/prewarehouse/pools/<uuid:pool_id>")
@require_auth
@require_admin_or_page_permission("inbound")
@with_db
def get_prewarehouse_pool_detail(pool_id):
    warehouse_id = get_prewarehouse_pool_warehouse_id(
        g.db,
        pool_id=str(pool_id),
    )
    if warehouse_id is None:
        if g.current_user.get("role") == "ADMIN":
            raise PreWarehousePoolNotFoundError("前置仓同名货池不存在")
        # A scoped user must not distinguish a foreign UUID from an unknown one.
        return jsonify({"error": "Access denied for this warehouse"}), 403
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    payload = read_prewarehouse_pool(g.db, pool_id=str(pool_id))
    if payload is None:
        raise PreWarehousePoolNotFoundError("前置仓同名货池不存在")
    return jsonify(payload)


@shipyard_bp.get("/prewarehouse/pallet-groups")
@require_auth
@require_admin_or_page_permission("inbound")
@with_db
def get_prewarehouse_pallet_groups():
    try:
        warehouse_id = int(request.args.get("warehouse_id", ""))
        limit = int(request.args.get("limit", "100"))
        offset = int(request.args.get("offset", "0"))
    except (TypeError, ValueError):
        return jsonify(
            {"error": "warehouse_id, limit and offset must be integers"}
        ), 400
    if limit < 1 or limit > 200 or offset < 0:
        return jsonify(
            {"error": "limit must be 1..200 and offset must be >= 0"}
        ), 400
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    return jsonify(
        list_prewarehouse_pallets(
            g.db,
            warehouse_id=warehouse_id,
            limit=limit,
            offset=offset,
            actual_storage_location=request.args.get(
                "actual_storage_location"
            ),
        )
    )


@shipyard_bp.get("/prewarehouse/in-stock-objects")
@require_auth
@require_admin_or_page_permission("inbound")
@with_db
def get_prewarehouse_in_stock_objects():
    try:
        warehouse_id = int(request.args.get("warehouse_id", ""))
        limit = int(request.args.get("limit", "50"))
        offset = int(request.args.get("offset", "0"))
    except (TypeError, ValueError):
        return jsonify(
            {"error": "warehouse_id, limit and offset must be integers"}
        ), 400
    if limit < 1 or limit > 200 or offset < 0:
        return jsonify(
            {"error": "limit must be 1..200 and offset must be >= 0"}
        ), 400
    try:
        has_pallet = _prewarehouse_query_bool("has_pallet")
        location_missing = _prewarehouse_query_bool("location_missing")
        import_ids = _prewarehouse_import_ids()
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    actual_locations = _prewarehouse_repeated_trimmed(
        "actual_storage_location"
    )
    delivery_notes = _prewarehouse_repeated_trimmed("delivery_note_no")
    q = (request.args.get("q") or "").strip() or None
    column_filters = _prewarehouse_in_stock_column_filters()

    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    return jsonify(
        list_prewarehouse_in_stock_objects(
            g.db,
            warehouse_id=warehouse_id,
            limit=limit,
            offset=offset,
            q=q,
            has_pallet=has_pallet,
            location_missing=location_missing is True,
            actual_storage_locations=actual_locations,
            delivery_note_nos=delivery_notes,
            import_ids=import_ids,
            **column_filters,
        )
    )


@shipyard_bp.get("/prewarehouse/in-stock-objects/filter-options")
@require_auth
@require_admin_or_page_permission("inbound")
@with_db
def get_prewarehouse_in_stock_filter_options_route():
    try:
        warehouse_id = int(request.args.get("warehouse_id", ""))
    except (TypeError, ValueError):
        return jsonify({"error": "warehouse_id must be an integer"}), 400
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    return jsonify(
        get_prewarehouse_in_stock_filter_options(
            g.db, warehouse_id=warehouse_id
        )
    )


@shipyard_bp.get("/prewarehouse/in-stock-objects/export")
@require_auth
@require_admin_or_page_permission("inbound")
@with_db
def get_prewarehouse_in_stock_objects_export():
    try:
        warehouse_id = int(request.args.get("warehouse_id", ""))
    except (TypeError, ValueError):
        return jsonify({"error": "warehouse_id must be an integer"}), 400
    try:
        has_pallet = _prewarehouse_query_bool("has_pallet")
        location_missing = _prewarehouse_query_bool("location_missing")
        import_ids = _prewarehouse_import_ids()
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    actual_locations = _prewarehouse_repeated_trimmed(
        "actual_storage_location"
    )
    delivery_notes = _prewarehouse_repeated_trimmed("delivery_note_no")
    q = (request.args.get("q") or "").strip() or None
    column_filters = _prewarehouse_in_stock_column_filters()

    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    csv_text = export_prewarehouse_in_stock_csv(
        g.db,
        warehouse_id=warehouse_id,
        q=q,
        has_pallet=has_pallet,
        location_missing=location_missing is True,
        actual_storage_locations=actual_locations,
        delivery_note_nos=delivery_notes,
        import_ids=import_ids,
        **column_filters,
    )
    timestamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    response = Response(csv_text.encode("utf-8"), status=200)
    response.headers["Content-Type"] = "text/csv; charset=utf-8"
    response.headers["Content-Disposition"] = (
        f'attachment; filename="prewarehouse-in-stock-{timestamp}.csv"'
    )
    response.headers["Cache-Control"] = "no-store"
    return response


@shipyard_bp.get("/prewarehouse/in-stock-objects/<string:object_id>")
@require_auth
@require_admin_or_page_permission("inbound")
@with_db
def get_prewarehouse_in_stock_object_detail(object_id):
    warehouse_id = get_prewarehouse_in_stock_object_warehouse_id(
        g.db,
        object_id=object_id,
    )
    if warehouse_id is None:
        if g.current_user.get("role") == "ADMIN":
            raise PreWarehousePalletGroupNotFoundError("前置仓托盘组不存在")
        # A scoped user must not distinguish a foreign UUID from an unknown one.
        return jsonify({"error": "Access denied for this warehouse"}), 403
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    payload = read_prewarehouse_in_stock_object(
        g.db,
        object_id=object_id,
    )
    if payload is None:
        raise PreWarehousePalletGroupNotFoundError("前置仓托盘组不存在")
    return jsonify(payload)


@shipyard_bp.post("/prewarehouse/in-stock-objects/<string:object_id>/moves")
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_STOCK_MOVE_WRITE_ROLES)
@require_admin_or_page_permission("inbound")
@with_db
def post_prewarehouse_in_stock_object_move(object_id):
    parsed = parse_prewarehouse_in_stock_object_id(object_id)
    if parsed is None:
        raise PreWarehouseStockMoveNotFoundError("前置仓库存对象不存在")
    warehouse_id = parsed[1]
    ok, _denied = check_warehouse_access(warehouse_id)
    if not ok:
        # Unknown ids and objects outside the user's warehouses share one 404.
        raise PreWarehouseStockMoveNotFoundError("前置仓库存对象不存在")
    payload = move_prewarehouse_in_stock_object(
        g.db,
        object_id=object_id,
        payload=request.get_json(silent=True),
        moved_by=g.current_user["username"],
    )
    return jsonify(payload), 201


@shipyard_bp.get("/prewarehouse/in-stock-locations")
@require_auth
@require_admin_or_page_permission("inbound")
@with_db
def get_prewarehouse_in_stock_locations():
    try:
        warehouse_id = int(request.args.get("warehouse_id", ""))
    except (TypeError, ValueError):
        return jsonify({"error": "warehouse_id must be an integer"}), 400
    try:
        has_pallet = _prewarehouse_query_bool("has_pallet")
        import_ids = _prewarehouse_import_ids()
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    delivery_notes = _prewarehouse_repeated_trimmed("delivery_note_no")
    q = (request.args.get("q") or "").strip() or None
    column_filters = _prewarehouse_in_stock_column_filters()

    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    return jsonify(
        list_prewarehouse_in_stock_locations(
            g.db,
            warehouse_id=warehouse_id,
            q=q,
            has_pallet=has_pallet,
            delivery_note_nos=delivery_notes,
            import_ids=import_ids,
            **column_filters,
        )
    )


@shipyard_bp.get("/prewarehouse/storage-locations")
@require_auth
@require_admin_or_page_permission("inbound")
@with_db
def get_prewarehouse_storage_locations():
    try:
        warehouse_id = int(request.args.get("warehouse_id", ""))
    except (TypeError, ValueError):
        return jsonify({"error": "warehouse_id must be an integer"}), 400
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    return jsonify(
        list_prewarehouse_storage_locations(
            g.db,
            warehouse_id=warehouse_id,
        )
    )


@shipyard_bp.get("/prewarehouse/exceptions")
@require_auth
@require_admin_or_page_permission("inbound")
@with_db
def get_prewarehouse_exceptions():
    try:
        warehouse_id = int(request.args.get("warehouse_id", ""))
        limit = int(request.args.get("limit", "50"))
        offset = int(request.args.get("offset", "0"))
    except (TypeError, ValueError):
        return jsonify(
            {"error": "warehouse_id, limit and offset must be integers"}
        ), 400
    if limit < 1 or limit > 200 or offset < 0:
        return jsonify(
            {
                "error": "limit must be 1..200 and offset must be >= 0"
            }
        ), 400
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied

    status = (request.args.get("status") or "").strip().upper() or None
    if status is not None and status not in PREWAREHOUSE_EXCEPTION_STATUSES:
        return jsonify({"error": "status must be OPEN"}), 400
    exception_type = (
        (request.args.get("exception_type") or "").strip().upper() or None
    )
    if (
        exception_type is not None
        and exception_type not in PREWAREHOUSE_EXCEPTION_TYPES
    ):
        return jsonify({"error": "exception_type must be SHORTAGE or OVER"}), 400
    raw_group_id = (request.args.get("group_id") or "").strip() or None
    group_id = None
    if raw_group_id is not None:
        try:
            group_id = str(UUID(raw_group_id))
        except (ValueError, AttributeError):
            return jsonify({"error": "group_id must be a UUID"}), 400

    return jsonify(
        list_prewarehouse_exceptions(
            g.db,
            warehouse_id=warehouse_id,
            status=status,
            exception_type=exception_type,
            group_id=group_id,
            limit=limit,
            offset=offset,
        )
    )


@shipyard_bp.get("/prewarehouse/exceptions/<uuid:exception_id>")
@require_auth
@require_admin_or_page_permission("inbound")
@with_db
def get_prewarehouse_exception_detail(exception_id):
    warehouse_id = get_prewarehouse_exception_warehouse_id(
        g.db,
        exception_id=str(exception_id),
    )
    if warehouse_id is None:
        if g.current_user.get("role") == "ADMIN":
            raise PreWarehouseExceptionNotFoundError("前置仓差异异常不存在")
        # A scoped user must not distinguish a foreign UUID from an unknown one.
        return jsonify({"error": "Access denied for this warehouse"}), 403
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    payload = get_prewarehouse_exception(g.db, exception_id=str(exception_id))
    return jsonify(payload)


@shipyard_bp.get("/prewarehouse/pallet-groups/<uuid:group_id>")
@require_auth
@require_admin_or_page_permission("inbound")
@with_db
def get_prewarehouse_pallet_group_detail(group_id):
    warehouse_id = get_prewarehouse_pallet_group_warehouse_id(
        g.db,
        group_id=str(group_id),
    )
    if warehouse_id is None:
        if g.current_user.get("role") == "ADMIN":
            raise PreWarehousePalletGroupNotFoundError("前置仓托盘组不存在")
        # A scoped user must not distinguish a foreign UUID from an unknown one.
        return jsonify({"error": "Access denied for this warehouse"}), 403
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    payload = get_prewarehouse_pallet_group(g.db, group_id=str(group_id))
    return jsonify(payload)


@shipyard_bp.post("/prewarehouse/pallet-groups/<uuid:group_id>/receipts")
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_RECEIPT_ROLES)
@require_admin_or_page_permission("inbound")
@with_db
def record_prewarehouse_pallet_receipt(group_id):
    warehouse_id = get_prewarehouse_pallet_group_warehouse_id(
        g.db,
        group_id=str(group_id),
    )
    if warehouse_id is None:
        if g.current_user.get("role") == "ADMIN":
            raise PreWarehousePalletGroupNotFoundError("前置仓托盘组不存在")
        # A scoped user must not distinguish a foreign UUID from an unknown one.
        return jsonify({"error": "Access denied for this warehouse"}), 403
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    payload = request.get_json(silent=True)
    detail = record_prewarehouse_receipt(
        g.db,
        group_id=str(group_id),
        payload=payload,
        received_by=g.current_user["username"],
    )
    return jsonify(detail), 201


@shipyard_bp.get("/prewarehouse/counting/delivery-notes")
@require_auth
@require_admin_or_page_permission("inbound")
@with_db
def get_prewarehouse_count_delivery_notes():
    try:
        warehouse_id = int(request.args.get("warehouse_id", ""))
    except (TypeError, ValueError):
        return jsonify({"error": "warehouse_id must be an integer"}), 400
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    return jsonify(
        list_prewarehouse_delivery_notes(g.db, warehouse_id=warehouse_id)
    )


@shipyard_bp.post("/prewarehouse/counting/sessions")
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_COUNT_WRITE_ROLES)
@require_admin_or_page_permission("inbound")
@with_db
def create_prewarehouse_count_session():
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return jsonify(
            {
                "error": "prewarehouse_count_request_invalid",
                "message": "请求体必须是 JSON 对象",
            }
        ), 400
    warehouse_id = payload.get("warehouse_id")
    if isinstance(warehouse_id, bool) or not isinstance(warehouse_id, int):
        return jsonify(
            {
                "error": "prewarehouse_count_request_invalid",
                "message": "warehouse_id 必须是整数",
            }
        ), 400
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    detail, created, reason = open_prewarehouse_count_session(
        g.db,
        warehouse_id=warehouse_id,
        delivery_note_no=payload.get("delivery_note_no"),
        opened_by=g.current_user["username"],
    )
    body = dict(detail)
    body["reason"] = reason
    return jsonify(body), 201 if created else 200


@shipyard_bp.get("/prewarehouse/counting/sessions/<uuid:session_id>")
@require_auth
@require_admin_or_page_permission("inbound")
@with_db
def get_prewarehouse_count_session_detail(session_id):
    session_id = str(session_id)
    warehouse_id = get_prewarehouse_count_session_warehouse_id(
        g.db, session_id=session_id
    )
    if warehouse_id is None:
        if g.current_user.get("role") == "ADMIN":
            raise PreWarehouseCountSessionNotFoundError("前置仓清点会话不存在")
        return jsonify({"error": "Access denied for this warehouse"}), 403
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    payload = read_prewarehouse_count_session(g.db, session_id=session_id)
    if payload is None:
        raise PreWarehouseCountSessionNotFoundError("前置仓清点会话不存在")
    return jsonify(payload)


@shipyard_bp.post(
    "/prewarehouse/counting/sessions/<uuid:session_id>/registrations"
)
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_COUNT_WRITE_ROLES)
@require_admin_or_page_permission("inbound")
@with_db
def post_prewarehouse_count_registration(session_id):
    session_id = str(session_id)
    warehouse_id = get_prewarehouse_count_session_warehouse_id(
        g.db, session_id=session_id
    )
    if warehouse_id is None:
        if g.current_user.get("role") == "ADMIN":
            raise PreWarehouseCountSessionNotFoundError("前置仓清点会话不存在")
        return jsonify({"error": "Access denied for this warehouse"}), 403
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    detail = record_prewarehouse_count_registration(
        g.db,
        session_id=session_id,
        payload=request.get_json(silent=True),
        recorded_by=g.current_user["username"],
    )
    body = dict(detail)
    body["reason"] = "registered"
    return jsonify(body), 201


@shipyard_bp.post("/prewarehouse/counting/sessions/<uuid:session_id>/close")
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_COUNT_WRITE_ROLES)
@require_admin_or_page_permission("inbound")
@with_db
def post_prewarehouse_count_session_close(session_id):
    session_id = str(session_id)
    warehouse_id = get_prewarehouse_count_session_warehouse_id(
        g.db, session_id=session_id
    )
    if warehouse_id is None:
        if g.current_user.get("role") == "ADMIN":
            raise PreWarehouseCountSessionNotFoundError("前置仓清点会话不存在")
        return jsonify({"error": "Access denied for this warehouse"}), 403
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    detail, reason = close_prewarehouse_count_session(
        g.db,
        session_id=session_id,
        closed_by=g.current_user["username"],
    )
    body = dict(detail)
    body["reason"] = reason
    return jsonify(body), 200


@shipyard_bp.get("/prewarehouse/counting/checklists")
@require_auth
@require_admin_or_page_permission("inbound")
@with_db
def get_prewarehouse_count_checklists():
    try:
        warehouse_id = int(request.args.get("warehouse_id", ""))
        limit = int(request.args.get("limit", "50"))
        offset = int(request.args.get("offset", "0"))
    except (TypeError, ValueError):
        return jsonify(
            {"error": "warehouse_id, limit and offset must be integers"}
        ), 400
    if limit < 1 or limit > 200 or offset < 0:
        return jsonify(
            {"error": "limit must be 1..200 and offset must be >= 0"}
        ), 400
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    return jsonify(
        list_prewarehouse_checklists(
            g.db,
            warehouse_id=warehouse_id,
            limit=limit,
            offset=offset,
        )
    )


@shipyard_bp.get("/prewarehouse/counting/checklists/<uuid:import_id>")
@require_auth
@require_admin_or_page_permission("inbound")
@with_db
def get_prewarehouse_count_checklist_detail(import_id):
    import_id = str(import_id)
    warehouse_id = get_prewarehouse_checklist_warehouse_id(
        g.db, import_id=import_id
    )
    if warehouse_id is None:
        if g.current_user.get("role") == "ADMIN":
            raise PreWarehouseChecklistNotFoundError("前置仓来源清单不存在")
        return jsonify({"error": "Access denied for this warehouse"}), 403
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    payload = get_prewarehouse_checklist(g.db, import_id=import_id)
    if payload is None:
        raise PreWarehouseChecklistNotFoundError("前置仓来源清单不存在")
    return jsonify(payload)


def _prewarehouse_drawing_count_request_invalid(message):
    return (
        jsonify(
            {
                "error": "prewarehouse_drawing_count_request_invalid",
                "message": message,
            }
        ),
        400,
    )


@shipyard_bp.get("/prewarehouse/drawing-counting/delivery-notes")
@require_auth
@require_admin_or_page_permission("inbound")
@with_db
def get_prewarehouse_drawing_count_delivery_notes():
    try:
        warehouse_id = int(request.args.get("warehouse_id", ""))
        limit = int(request.args.get("limit", "200"))
        offset = int(request.args.get("offset", "0"))
    except (TypeError, ValueError):
        return _prewarehouse_drawing_count_request_invalid(
            "warehouse_id, limit and offset must be integers"
        )
    if limit < 1 or limit > 200 or offset < 0:
        return _prewarehouse_drawing_count_request_invalid(
            "limit must be 1..200 and offset must be >= 0"
        )
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    return jsonify(
        list_prewarehouse_drawing_delivery_notes(
            g.db,
            warehouse_id=warehouse_id,
            limit=limit,
            offset=offset,
        )
    )


@shipyard_bp.post("/prewarehouse/drawing-counting/sessions")
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_DRAWING_COUNT_WRITE_ROLES)
@require_admin_or_page_permission("inbound")
@with_db
def create_prewarehouse_drawing_count_session():
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return _prewarehouse_drawing_count_request_invalid(
            "请求体必须是 JSON 对象"
        )
    warehouse_id = payload.get("warehouse_id")
    if isinstance(warehouse_id, bool) or not isinstance(warehouse_id, int):
        return _prewarehouse_drawing_count_request_invalid(
            "warehouse_id 必须是整数"
        )
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    detail, created, reason = open_prewarehouse_drawing_count_session(
        g.db,
        warehouse_id=warehouse_id,
        delivery_note_no=payload.get("delivery_note_no"),
        opened_by=g.current_user["username"],
    )
    body = dict(detail)
    body["reason"] = reason
    return jsonify(body), 201 if created else 200


@shipyard_bp.get("/prewarehouse/drawing-counting/sessions/<uuid:session_id>")
@require_auth
@require_admin_or_page_permission("inbound")
@with_db
def get_prewarehouse_drawing_count_session_detail(session_id):
    session_id = str(session_id)
    warehouse_id = get_prewarehouse_drawing_count_session_warehouse_id(
        g.db, session_id=session_id
    )
    if warehouse_id is None:
        if g.current_user.get("role") == "ADMIN":
            raise PreWarehouseDrawingCountSessionNotFoundError(
                "前置仓图号清点会话不存在"
            )
        return jsonify({"error": "Access denied for this warehouse"}), 403
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    payload = read_prewarehouse_drawing_count_session(
        g.db, session_id=session_id
    )
    if payload is None:
        raise PreWarehouseDrawingCountSessionNotFoundError(
            "前置仓图号清点会话不存在"
        )
    return jsonify(payload)


@shipyard_bp.post(
    "/prewarehouse/drawing-counting/sessions/<uuid:session_id>/label-photos"
)
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_DRAWING_COUNT_WRITE_ROLES)
@require_admin_or_page_permission("inbound")
@with_db
def post_prewarehouse_drawing_label_photo(session_id):
    session_id = str(session_id)
    warehouse_id = get_prewarehouse_drawing_count_session_warehouse_id(
        g.db, session_id=session_id
    )
    if warehouse_id is None:
        if g.current_user.get("role") == "ADMIN":
            raise PreWarehouseDrawingCountSessionNotFoundError(
                "前置仓图号清点会话不存在"
            )
        return jsonify({"error": "Access denied for this warehouse"}), 403
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    if not (request.mimetype or "").startswith("multipart/form-data"):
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
    payload = upload_prewarehouse_drawing_label_photo(
        g.db,
        session_id=session_id,
        file_name=safe_upload_name(uploaded.filename, fallback="drawing-label"),
        content_type=content_type,
        content=content,
        uploaded_by=g.current_user["username"],
    )
    return jsonify(payload), 201


@shipyard_bp.get("/prewarehouse/drawing-counting/label-photos/<uuid:photo_id>")
@require_auth
@require_admin_or_page_permission("inbound")
@with_db
def get_prewarehouse_drawing_label_photo_file(photo_id):
    photo_id = str(photo_id)
    warehouse_id = get_prewarehouse_drawing_label_photo_warehouse_id(
        g.db, photo_id=photo_id
    )
    if warehouse_id is None:
        if g.current_user.get("role") == "ADMIN":
            raise PreWarehouseDrawingLabelPhotoNotFoundError(
                "前置仓图号组吊牌照片不存在"
            )
        return jsonify({"error": "Access denied for this warehouse"}), 403
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    photo = get_prewarehouse_drawing_label_photo(g.db, photo_id=photo_id)
    if photo is None:
        raise PreWarehouseDrawingLabelPhotoNotFoundError(
            "前置仓图号组吊牌照片不存在"
        )
    return send_file(
        BytesIO(photo["file_bytes"]),
        mimetype=photo["content_type"],
        as_attachment=True,
        download_name=photo["file_name"],
        max_age=0,
    )


@shipyard_bp.post(
    "/prewarehouse/drawing-counting/sessions/<uuid:session_id>/registrations"
)
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_DRAWING_COUNT_WRITE_ROLES)
@require_admin_or_page_permission("inbound")
@with_db
def post_prewarehouse_drawing_count_registration(session_id):
    session_id = str(session_id)
    warehouse_id = get_prewarehouse_drawing_count_session_warehouse_id(
        g.db, session_id=session_id
    )
    if warehouse_id is None:
        if g.current_user.get("role") == "ADMIN":
            raise PreWarehouseDrawingCountSessionNotFoundError(
                "前置仓图号清点会话不存在"
            )
        return jsonify({"error": "Access denied for this warehouse"}), 403
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    detail = record_prewarehouse_drawing_count_registration(
        g.db,
        session_id=session_id,
        payload=request.get_json(silent=True),
        recorded_by=g.current_user["username"],
    )
    body = dict(detail)
    body["reason"] = "registered"
    return jsonify(body), 201


@shipyard_bp.post(
    "/prewarehouse/drawing-counting/sessions/<uuid:session_id>/close"
)
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_DRAWING_COUNT_WRITE_ROLES)
@require_admin_or_page_permission("inbound")
@with_db
def post_prewarehouse_drawing_count_session_close(session_id):
    session_id = str(session_id)
    warehouse_id = get_prewarehouse_drawing_count_session_warehouse_id(
        g.db, session_id=session_id
    )
    if warehouse_id is None:
        if g.current_user.get("role") == "ADMIN":
            raise PreWarehouseDrawingCountSessionNotFoundError(
                "前置仓图号清点会话不存在"
            )
        return jsonify({"error": "Access denied for this warehouse"}), 403
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    detail, reason = close_prewarehouse_drawing_count_session(
        g.db,
        session_id=session_id,
        closed_by=g.current_user["username"],
    )
    body = dict(detail)
    body["reason"] = reason
    return jsonify(body), 200


@shipyard_bp.post(
    "/prewarehouse/drawing-counting/sessions/<uuid:session_id>/unexpected-receipts"
)
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_DRAWING_COUNT_WRITE_ROLES)
@require_admin_or_page_permission("inbound")
@with_db
def post_prewarehouse_unexpected_receipt(session_id):
    session_id = str(session_id)
    warehouse_id = get_prewarehouse_drawing_count_session_warehouse_id(
        g.db, session_id=session_id
    )
    if warehouse_id is None:
        raise PreWarehouseDrawingCountSessionNotFoundError(
            "前置仓图号清点会话不存在"
        )
    ok, _denied = check_warehouse_access(warehouse_id)
    if not ok:
        raise PreWarehouseDrawingCountSessionNotFoundError(
            "前置仓图号清点会话不存在"
        )
    detail, unexpected_receipt = record_prewarehouse_unexpected_receipt(
        g.db,
        session_id=session_id,
        payload=request.get_json(silent=True),
        recorded_by=g.current_user["username"],
    )
    body = dict(detail)
    body["unexpected_receipt"] = unexpected_receipt
    body["reason"] = "unexpected_registered"
    return jsonify(body), 201


def _prewarehouse_inbound_exception_not_found():
    raise PreWarehouseInboundExceptionNotFoundError("前置仓入库异常不存在")


def _prewarehouse_inbound_request_invalid(message):
    return jsonify(
        {
            "error": "prewarehouse_inbound_exception_request_invalid",
            "message": message,
        }
    ), 400


@shipyard_bp.get("/prewarehouse/inbound-exceptions")
@require_auth
@require_admin_or_page_permission("inbound")
@with_db
def get_prewarehouse_inbound_exceptions():
    try:
        warehouse_id = int(request.args.get("warehouse_id", ""))
        limit = int(request.args.get("limit", "50"))
        offset = int(request.args.get("offset", "0"))
    except (TypeError, ValueError):
        return _prewarehouse_inbound_request_invalid(
            "warehouse_id, limit and offset must be integers"
        )
    if warehouse_id <= 0 or warehouse_id > 2147483647:
        return _prewarehouse_inbound_request_invalid(
            "warehouse_id must be a positive integer"
        )
    if limit < 1 or limit > 200 or offset < 0:
        return _prewarehouse_inbound_request_invalid(
            "limit must be 1..200 and offset must be >= 0"
        )
    status = request.args.get("status")
    if status is not None and status not in ("OPEN", "PROCESSED"):
        return _prewarehouse_inbound_request_invalid(
            "status must be OPEN or PROCESSED"
        )
    exception_type = request.args.get("type")
    if exception_type is not None and exception_type not in (
        "NOT_ARRIVED",
        "SHORT",
        "OVER",
        "UNEXPECTED",
    ):
        return _prewarehouse_inbound_request_invalid(
            "type must be NOT_ARRIVED, SHORT, OVER or UNEXPECTED"
        )
    delivery_note_no = request.args.get("delivery_note_no")
    if delivery_note_no is not None:
        delivery_note_no = delivery_note_no.strip()
        if not delivery_note_no or len(delivery_note_no) > 128:
            return _prewarehouse_inbound_request_invalid(
                "delivery_note_no must be non-empty and at most 128 characters"
            )
    ok, _denied = check_warehouse_access(warehouse_id)
    if not ok:
        _prewarehouse_inbound_exception_not_found()
    return jsonify(
        list_prewarehouse_inbound_exceptions(
            g.db,
            warehouse_id=warehouse_id,
            status=status,
            exception_type=exception_type,
            delivery_note_no=delivery_note_no,
            limit=limit,
            offset=offset,
        )
    )


@shipyard_bp.get("/prewarehouse/inbound-exceptions/<uuid:exception_id>")
@require_auth
@require_admin_or_page_permission("inbound")
@with_db
def get_prewarehouse_inbound_exception(exception_id):
    exception_id = str(exception_id)
    warehouse_id = get_prewarehouse_inbound_exception_warehouse_id(
        g.db, exception_id=exception_id
    )
    if warehouse_id is None:
        _prewarehouse_inbound_exception_not_found()
    ok, _denied = check_warehouse_access(warehouse_id)
    if not ok:
        _prewarehouse_inbound_exception_not_found()
    payload = read_prewarehouse_inbound_exception(
        g.db, exception_id=exception_id
    )
    if payload is None:
        _prewarehouse_inbound_exception_not_found()
    return jsonify(payload)


@shipyard_bp.post(
    "/prewarehouse/inbound-exceptions/<uuid:exception_id>/resolve"
)
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_DRAWING_COUNT_WRITE_ROLES)
@require_admin_or_page_permission("inbound")
@with_db
def post_prewarehouse_inbound_exception_resolve(exception_id):
    exception_id = str(exception_id)
    warehouse_id = get_prewarehouse_inbound_exception_warehouse_id(
        g.db, exception_id=exception_id
    )
    if warehouse_id is None:
        _prewarehouse_inbound_exception_not_found()
    ok, _denied = check_warehouse_access(warehouse_id)
    if not ok:
        _prewarehouse_inbound_exception_not_found()
    payload, _created = resolve_prewarehouse_inbound_exception(
        g.db,
        exception_id=exception_id,
        payload=request.get_json(silent=True),
        resolved_by=g.current_user["username"],
    )
    return jsonify(payload)


def _prewarehouse_outbound_request_invalid(message):
    return jsonify(
        {"error": "prewarehouse_outbound_request_invalid", "message": message}
    ), 400


def _prewarehouse_outbound_warehouse_for_order(order_id):
    warehouse_id = get_prewarehouse_outbound_order_warehouse_id(
        g.db, order_id=order_id
    )
    if warehouse_id is None:
        if g.current_user.get("role") == "ADMIN":
            raise PreWarehouseOutboundNotFoundError("新出库单不存在")
        return None, (jsonify({"error": "Access denied for this warehouse"}), 403)
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return None, denied
    return warehouse_id, None


def _prewarehouse_outbound_withdraw_warehouse_for_order(order_id):
    # Withdrawal deliberately does not reveal whether an unknown order exists
    # in another warehouse: missing/foreign/no-access all produce the same 404.
    warehouse_id = get_prewarehouse_outbound_order_warehouse_id(
        g.db, order_id=order_id
    )
    if warehouse_id is None:
        raise PreWarehouseOutboundNotFoundError("新出库单不存在")
    ok, _denied = check_warehouse_access(warehouse_id)
    if not ok:
        raise PreWarehouseOutboundNotFoundError("新出库单不存在")
    return warehouse_id


@shipyard_bp.post("/prewarehouse/outbound-orders")
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_OUTBOUND_WRITE_ROLES)
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def post_prewarehouse_outbound_order():
    payload = request.get_json(silent=True)
    warehouse_id = payload.get("warehouse_id") if isinstance(payload, dict) else None
    if (
        isinstance(warehouse_id, bool)
        or not isinstance(warehouse_id, int)
        or warehouse_id <= 0
        or warehouse_id > 2147483647
    ):
        raise PreWarehouseOutboundValidationError(
            "warehouse_id 必须是正整数",
            {"field": "warehouse_id"},
        )
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    detail = create_prewarehouse_outbound_order(
        g.db,
        payload=payload,
        created_by=g.current_user["username"],
    )
    return jsonify(detail), 201


@shipyard_bp.get("/prewarehouse/outbound-orders")
@require_auth
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def get_prewarehouse_outbound_orders():
    try:
        warehouse_id = int(request.args.get("warehouse_id", ""))
        limit = int(request.args.get("limit", "50"))
        offset = int(request.args.get("offset", "0"))
    except (TypeError, ValueError):
        return _prewarehouse_outbound_request_invalid(
            "warehouse_id, limit and offset must be integers"
        )
    if warehouse_id <= 0 or limit < 1 or limit > 200 or offset < 0:
        return _prewarehouse_outbound_request_invalid(
            "warehouse_id must be positive, limit 1..200 and offset >= 0"
        )
    status = (request.args.get("status") or "").strip() or None
    if status is not None and status not in ("PENDING", "PARTIAL", "COMPLETED"):
        return _prewarehouse_outbound_request_invalid(
            "status must be PENDING, PARTIAL or COMPLETED"
        )
    origin_type = (request.args.get("origin_type") or "").strip() or None
    if origin_type is not None and origin_type not in (
        "PICKUP",
        "DAILY_DELIVERY",
    ):
        raise PreWarehouseOutboundValidationError(
            "origin_type 必须是 PICKUP 或 DAILY_DELIVERY",
            {"field": "origin_type"},
        )
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    return jsonify(
        list_prewarehouse_outbound_orders(
            g.db,
            warehouse_id=warehouse_id,
            status=status,
            origin_type=origin_type,
            limit=limit,
            offset=offset,
        )
    )


@shipyard_bp.get("/prewarehouse/outbound-orders/<uuid:order_id>")
@require_auth
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def get_prewarehouse_outbound_order_detail(order_id):
    warehouse_id, denied = _prewarehouse_outbound_warehouse_for_order(str(order_id))
    if denied is not None:
        return denied
    payload = read_prewarehouse_outbound_order(g.db, order_id=str(order_id))
    if payload is None:
        raise PreWarehouseOutboundNotFoundError("新出库单不存在")
    return jsonify(payload)


@shipyard_bp.get("/prewarehouse/outbound-orders/<uuid:order_id>/dispatch-note")
@require_auth
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def get_prewarehouse_outbound_order_dispatch_note(order_id):
    _warehouse_id, denied = _prewarehouse_outbound_warehouse_for_order(
        str(order_id)
    )
    if denied is not None:
        return denied
    note = get_prewarehouse_outbound_dispatch_note(
        g.db, order_id=str(order_id)
    )
    return send_file(
        BytesIO(note["content"]),
        mimetype=XLSX_CONTENT_TYPE,
        as_attachment=True,
        download_name=note["file_name"],
        max_age=0,
    )


@shipyard_bp.post(
    "/prewarehouse/outbound-orders/<uuid:order_id>/loading"
)
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_OUTBOUND_WRITE_ROLES)
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def post_prewarehouse_outbound_loading(order_id):
    _warehouse_id, denied = _prewarehouse_outbound_warehouse_for_order(
        str(order_id)
    )
    if denied is not None:
        return denied
    payload, created = load_prewarehouse_outbound_order(
        g.db,
        order_id=str(order_id),
        payload=request.get_json(silent=True),
        loaded_by=g.current_user["username"],
    )
    return jsonify(payload), 201 if created else 200


@shipyard_bp.post(
    "/prewarehouse/outbound-orders/<uuid:order_id>/unload"
)
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_OUTBOUND_WRITE_ROLES)
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def post_prewarehouse_outbound_unload(order_id):
    _warehouse_id, denied = _prewarehouse_outbound_warehouse_for_order(
        str(order_id)
    )
    if denied is not None:
        return denied
    payload = unload_prewarehouse_outbound_order(
        g.db,
        order_id=str(order_id),
        payload=request.get_json(silent=True),
        voided_by=g.current_user["username"],
    )
    return jsonify(payload)


@shipyard_bp.post("/prewarehouse/outbound-orders/<uuid:order_id>/shipment")
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_OUTBOUND_WRITE_ROLES)
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def post_prewarehouse_outbound_shipment(order_id):
    _warehouse_id, denied = _prewarehouse_outbound_warehouse_for_order(str(order_id))
    if denied is not None:
        return denied
    payload, created = confirm_prewarehouse_outbound_shipment(
        g.db,
        order_id=str(order_id),
        payload=request.get_json(silent=True),
        confirmed_by=g.current_user["username"],
    )
    return jsonify(payload), 201 if created else 200


@shipyard_bp.post("/prewarehouse/outbound-orders/<uuid:order_id>/handover")
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_OUTBOUND_WRITE_ROLES)
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def post_prewarehouse_outbound_handover(order_id):
    _warehouse_id, denied = _prewarehouse_outbound_warehouse_for_order(str(order_id))
    if denied is not None:
        return denied
    payload, created = confirm_prewarehouse_outbound_handover(
        g.db,
        order_id=str(order_id),
        payload=request.get_json(silent=True),
        confirmed_by=g.current_user["username"],
    )
    return jsonify(payload), 201 if created else 200


@shipyard_bp.post("/prewarehouse/outbound-orders/<uuid:order_id>/signoff")
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_OUTBOUND_WRITE_ROLES)
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def post_prewarehouse_outbound_signoff(order_id):
    _warehouse_id, denied = _prewarehouse_outbound_warehouse_for_order(str(order_id))
    if denied is not None:
        return denied
    payload, created = confirm_prewarehouse_outbound_signoff(
        g.db,
        order_id=str(order_id),
        payload=request.get_json(silent=True),
        confirmed_by=g.current_user["username"],
    )
    return jsonify(payload), 201 if created else 200


@shipyard_bp.post(
    "/prewarehouse/outbound-orders/<uuid:order_id>/shipment/void"
)
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_OUTBOUND_WRITE_ROLES)
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def post_prewarehouse_outbound_shipment_void(order_id):
    _warehouse_id, denied = _prewarehouse_outbound_warehouse_for_order(str(order_id))
    if denied is not None:
        return denied
    payload = void_prewarehouse_outbound_shipment(
        g.db,
        order_id=str(order_id),
        payload=request.get_json(silent=True),
        voided_by=g.current_user["username"],
    )
    return jsonify(payload)


@shipyard_bp.post(
    "/prewarehouse/outbound-orders/<uuid:order_id>/handover/void"
)
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_OUTBOUND_WRITE_ROLES)
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def post_prewarehouse_outbound_handover_void(order_id):
    _warehouse_id, denied = _prewarehouse_outbound_warehouse_for_order(str(order_id))
    if denied is not None:
        return denied
    payload = void_prewarehouse_outbound_handover(
        g.db,
        order_id=str(order_id),
        payload=request.get_json(silent=True),
        voided_by=g.current_user["username"],
    )
    return jsonify(payload)


@shipyard_bp.post(
    "/prewarehouse/outbound-orders/<uuid:order_id>/signoff/void"
)
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_OUTBOUND_WRITE_ROLES)
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def post_prewarehouse_outbound_signoff_void(order_id):
    _warehouse_id, denied = _prewarehouse_outbound_warehouse_for_order(str(order_id))
    if denied is not None:
        return denied
    payload = void_prewarehouse_outbound_signoff(
        g.db,
        order_id=str(order_id),
        payload=request.get_json(silent=True),
        voided_by=g.current_user["username"],
    )
    return jsonify(payload)


@shipyard_bp.post(
    "/prewarehouse/outbound-orders/<uuid:order_id>/withdraw"
)
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_OUTBOUND_WRITE_ROLES)
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def post_prewarehouse_outbound_withdraw(order_id):
    _prewarehouse_outbound_withdraw_warehouse_for_order(str(order_id))
    payload, created = withdraw_prewarehouse_outbound_order(
        g.db,
        order_id=str(order_id),
        payload=request.get_json(silent=True),
        withdrawn_by=g.current_user["username"],
    )
    return jsonify(payload), 201 if created else 200


@shipyard_bp.get(
    "/prewarehouse/outbound-orders/<uuid:order_id>/lines/<uuid:line_id>/candidates"
)
@require_auth
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def get_prewarehouse_outbound_line_candidates_route(order_id, line_id):
    _warehouse_id, denied = _prewarehouse_outbound_warehouse_for_order(str(order_id))
    if denied is not None:
        return denied
    payload = get_prewarehouse_outbound_line_candidates(
        g.db,
        order_id=str(order_id),
        line_id=str(line_id),
    )
    return jsonify(payload)


@shipyard_bp.post(
    "/prewarehouse/outbound-orders/<uuid:order_id>/lines/<uuid:line_id>/confirmations"
)
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_OUTBOUND_WRITE_ROLES)
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def post_prewarehouse_outbound_confirmation(order_id, line_id):
    _warehouse_id, denied = _prewarehouse_outbound_warehouse_for_order(str(order_id))
    if denied is not None:
        return denied
    detail, created = confirm_prewarehouse_outbound_line(
        g.db,
        order_id=str(order_id),
        line_id=str(line_id),
        payload=request.get_json(silent=True),
        created_by=g.current_user["username"],
    )
    return jsonify(detail), 201 if created else 200


@shipyard_bp.post(
    "/prewarehouse/outbound-orders/<uuid:order_id>/label-photos"
)
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_OUTBOUND_WRITE_ROLES)
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def post_prewarehouse_outbound_label_photo(order_id):
    _warehouse_id, denied = _prewarehouse_outbound_warehouse_for_order(str(order_id))
    if denied is not None:
        return denied
    if not (request.mimetype or "").startswith("multipart/form-data"):
        return jsonify(
            {
                "error": "unsupported_media_type",
                "message": "请使用 multipart/form-data 上传出库照片",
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
    payload = upload_prewarehouse_outbound_label_photo(
        g.db,
        order_id=str(order_id),
        file_name=safe_upload_name(uploaded.filename, fallback="outbound-label"),
        content_type=content_type,
        content=content,
        uploaded_by=g.current_user["username"],
    )
    return jsonify(payload), 201


@shipyard_bp.get("/prewarehouse/outbound-label-photos/<uuid:photo_id>")
@require_auth
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def get_prewarehouse_outbound_label_photo_file(photo_id):
    photo_id = str(photo_id)
    warehouse_id = get_prewarehouse_outbound_label_photo_warehouse_id(
        g.db, photo_id=photo_id
    )
    if warehouse_id is None:
        if g.current_user.get("role") == "ADMIN":
            raise PreWarehouseOutboundLabelPhotoNotFoundError("新出库照片不存在")
        return jsonify({"error": "Access denied for this warehouse"}), 403
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    photo = get_prewarehouse_outbound_label_photo(g.db, photo_id=photo_id)
    if photo is None:
        raise PreWarehouseOutboundLabelPhotoNotFoundError("新出库照片不存在")
    return send_file(
        BytesIO(photo["file_bytes"]),
        mimetype=photo["content_type"],
        as_attachment=True,
        download_name=photo["file_name"],
        max_age=0,
    )


def _prewarehouse_outbound_import_warehouse_for_import(import_id):
    warehouse_id = get_prewarehouse_outbound_import_warehouse_id(
        g.db, import_id=import_id
    )
    if warehouse_id is None:
        if g.current_user.get("role") == "ADMIN":
            raise PreWarehouseOutboundImportNotFoundError("新出库导入不存在")
        return None, (jsonify({"error": "Access denied for this warehouse"}), 403)
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return None, denied
    return warehouse_id, None


@shipyard_bp.post("/prewarehouse/outbound-imports")
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_OUTBOUND_WRITE_ROLES)
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def post_prewarehouse_outbound_import():
    if not (request.mimetype or "").startswith("multipart/form-data"):
        return jsonify(
            {
                "error": "unsupported_media_type",
                "message": "请使用 multipart/form-data 上传出库需求 .xlsx 文件",
            }
        ), 415
    uploaded = request.files.get("file")
    if uploaded is None or not uploaded.filename:
        return jsonify({"error": "file_required"}), 400
    try:
        warehouse_id = int(request.form.get("warehouse_id", ""))
    except (TypeError, ValueError):
        return _prewarehouse_outbound_request_invalid(
            "warehouse_id must be a positive integer"
        )
    if warehouse_id <= 0 or warehouse_id > 2147483647:
        return _prewarehouse_outbound_request_invalid(
            "warehouse_id must be a positive integer"
        )
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied

    file_name = (
        safe_upload_name(
            uploaded.filename,
            fallback="prewarehouse-outbound-import.xlsx",
        ).strip()
        or "prewarehouse-outbound-import.xlsx"
    )
    if not file_name.lower().endswith(".xlsx"):
        raise PreWarehouseOutboundImportValidationError(
            "新出库导入仅支持 .xlsx 文件",
            {"reason": "UNSUPPORTED_FILE_TYPE", "field": "file"},
        )
    try:
        content = read_upload_bytes(uploaded)
    except UploadTooLargeError as exc:
        return jsonify({"error": "file_too_large", "message": str(exc)}), 413
    payload, created = create_prewarehouse_outbound_import(
        g.db,
        warehouse_id=warehouse_id,
        file_name=file_name,
        content=content,
        uploaded_by=g.current_user["username"],
    )
    return jsonify(payload), 201 if created else 200


@shipyard_bp.get("/prewarehouse/outbound-imports")
@require_auth
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def get_prewarehouse_outbound_imports():
    try:
        warehouse_id = int(request.args.get("warehouse_id", ""))
        limit = int(request.args.get("limit", "50"))
        offset = int(request.args.get("offset", "0"))
    except (TypeError, ValueError):
        return _prewarehouse_outbound_request_invalid(
            "warehouse_id, limit and offset must be integers"
        )
    if warehouse_id <= 0 or limit < 1 or limit > 200 or offset < 0:
        return _prewarehouse_outbound_request_invalid(
            "warehouse_id must be positive, limit 1..200 and offset >= 0"
        )
    status = (request.args.get("status") or "").strip() or None
    if status is not None and status not in ("PARSED", "CONFIRMED"):
        return _prewarehouse_outbound_request_invalid(
            "status must be PARSED or CONFIRMED"
        )
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    return jsonify(
        list_prewarehouse_outbound_imports(
            g.db,
            warehouse_id=warehouse_id,
            status=status,
            limit=limit,
            offset=offset,
        )
    )


@shipyard_bp.get("/prewarehouse/outbound-imports/<uuid:import_id>")
@require_auth
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def get_prewarehouse_outbound_import_detail(import_id):
    _warehouse_id, denied = _prewarehouse_outbound_import_warehouse_for_import(
        str(import_id)
    )
    if denied is not None:
        return denied
    payload = read_prewarehouse_outbound_import(g.db, import_id=str(import_id))
    if payload is None:
        raise PreWarehouseOutboundImportNotFoundError("新出库导入不存在")
    return jsonify(payload)


@shipyard_bp.get("/prewarehouse/outbound-imports/<uuid:import_id>/file")
@require_auth
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def get_prewarehouse_outbound_import_file_route(import_id):
    _warehouse_id, denied = _prewarehouse_outbound_import_warehouse_for_import(
        str(import_id)
    )
    if denied is not None:
        return denied
    original = get_prewarehouse_outbound_import_file(
        g.db, import_id=str(import_id)
    )
    if original is None:
        raise PreWarehouseOutboundImportNotFoundError("新出库导入不存在")
    return send_file(
        BytesIO(original["file_bytes"]),
        mimetype=XLSX_CONTENT_TYPE,
        as_attachment=True,
        download_name=original["file_name"],
        max_age=0,
    )


@shipyard_bp.post("/prewarehouse/outbound-imports/<uuid:import_id>/confirm")
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_OUTBOUND_WRITE_ROLES)
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def post_prewarehouse_outbound_import_confirm(import_id):
    _warehouse_id, denied = _prewarehouse_outbound_import_warehouse_for_import(
        str(import_id)
    )
    if denied is not None:
        return denied
    payload, created = confirm_prewarehouse_outbound_import(
        g.db,
        import_id=str(import_id),
        confirmed_by=g.current_user["username"],
    )
    return jsonify(payload), 201 if created else 200


def _prewarehouse_outbound_ocr_draft_warehouse_for(draft_id):
    warehouse_id = get_prewarehouse_outbound_ocr_draft_warehouse_id(
        g.db, draft_id=draft_id
    )
    if warehouse_id is None:
        if g.current_user.get("role") == "ADMIN":
            raise PreWarehouseOutboundOcrDraftNotFoundError("OCR 草稿不存在")
        return None, (jsonify({"error": "Access denied for this warehouse"}), 403)
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return None, denied
    return warehouse_id, None


def _prewarehouse_outbound_ocr_read_picture(uploaded, *, field):
    try:
        content = read_upload_bytes(uploaded)
        content_type = detect_image_content_type(content)
        ensure_decodable(content, content_type)
    except UploadTooLargeError as exc:
        return None, None, (
            jsonify(
                {
                    "error": "file_too_large",
                    "message": str(exc),
                    "field": field,
                }
            ),
            413,
        )
    except UnsupportedImageError as exc:
        return None, None, (
            jsonify(
                {
                    "error": "unsupported_file_type",
                    "message": str(exc),
                    "field": field,
                }
            ),
            415,
        )
    return content, content_type, None


@shipyard_bp.post("/prewarehouse/outbound-ocr-drafts")
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_OUTBOUND_WRITE_ROLES)
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def post_prewarehouse_outbound_ocr_draft():
    if not (request.mimetype or "").startswith("multipart/form-data"):
        return jsonify(
            {
                "error": "unsupported_media_type",
                "message": "请使用 multipart/form-data 上传原图和可选脱敏副本",
            }
        ), 415
    # Two independently-limited 10 MiB images plus multipart framing need a
    # slightly wider request cap. Each file is still bounded to 10 MiB below.
    request.max_content_length = 21 * 1024 * 1024
    try:
        warehouse_id = int(request.form.get("warehouse_id", ""))
    except (TypeError, ValueError):
        return _prewarehouse_outbound_request_invalid(
            "warehouse_id must be a positive integer"
        )
    if warehouse_id <= 0 or warehouse_id > 2147483647:
        return _prewarehouse_outbound_request_invalid(
            "warehouse_id must be a positive integer"
        )
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    original_uploaded = request.files.get("original_file")
    if original_uploaded is None or not original_uploaded.filename:
        return jsonify({"error": "file_required", "field": "original_file"}), 400
    ocr_uploaded = request.files.get("ocr_file")
    if ocr_uploaded is not None and not ocr_uploaded.filename:
        ocr_uploaded = None

    original_content, original_content_type, error = (
        _prewarehouse_outbound_ocr_read_picture(
            original_uploaded, field="original_file"
        )
    )
    if error is not None:
        return error
    ocr_content = None
    ocr_content_type = None
    ocr_file_name = None
    if ocr_uploaded is not None:
        ocr_content, ocr_content_type, error = (
            _prewarehouse_outbound_ocr_read_picture(
                ocr_uploaded, field="ocr_file"
            )
        )
        if error is not None:
            return error
        ocr_file_name = safe_upload_name(
            ocr_uploaded.filename,
            fallback="outbound-dispatch-ocr",
        )
    original_file_name = safe_upload_name(
        original_uploaded.filename,
        fallback="outbound-dispatch-original",
    )
    payload = create_prewarehouse_outbound_ocr_draft(
        g.db,
        warehouse_id=warehouse_id,
        original_file_name=original_file_name,
        original_content_type=original_content_type,
        original_content=original_content,
        uploaded_by=g.current_user["username"],
        ocr_file_name=ocr_file_name,
        ocr_content_type=ocr_content_type,
        ocr_content=ocr_content,
    )
    return jsonify(payload), 201


@shipyard_bp.get("/prewarehouse/outbound-ocr-drafts")
@require_auth
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def get_prewarehouse_outbound_ocr_drafts():
    try:
        warehouse_id = int(request.args.get("warehouse_id", ""))
        limit = int(request.args.get("limit", "50"))
        offset = int(request.args.get("offset", "0"))
    except (TypeError, ValueError):
        return _prewarehouse_outbound_request_invalid(
            "warehouse_id, limit and offset must be integers"
        )
    if warehouse_id <= 0 or limit < 1 or limit > 200 or offset < 0:
        return _prewarehouse_outbound_request_invalid(
            "warehouse_id must be positive, limit 1..200 and offset >= 0"
        )
    status = (request.args.get("status") or "").strip() or None
    if status is not None and status not in ("DRAFT", "CONFIRMED"):
        return _prewarehouse_outbound_request_invalid(
            "status must be DRAFT or CONFIRMED"
        )
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    return jsonify(
        list_prewarehouse_outbound_ocr_drafts(
            g.db,
            warehouse_id=warehouse_id,
            status=status,
            limit=limit,
            offset=offset,
        )
    )


@shipyard_bp.get("/prewarehouse/outbound-ocr-drafts/<uuid:draft_id>")
@require_auth
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def get_prewarehouse_outbound_ocr_draft_route(draft_id):
    _warehouse_id, denied = _prewarehouse_outbound_ocr_draft_warehouse_for(
        str(draft_id)
    )
    if denied is not None:
        return denied
    include_raw = (request.args.get("include_raw") or "").strip().lower() in (
        "1",
        "true",
        "yes",
    )
    payload = read_prewarehouse_outbound_ocr_draft(
        g.db,
        draft_id=str(draft_id),
        include_raw=include_raw,
    )
    if payload is None:
        raise PreWarehouseOutboundOcrDraftNotFoundError("OCR 草稿不存在")
    return jsonify(payload)


def _prewarehouse_outbound_ocr_file_route(draft_id, *, kind):
    _warehouse_id, denied = _prewarehouse_outbound_ocr_draft_warehouse_for(
        str(draft_id)
    )
    if denied is not None:
        return denied
    stored = get_prewarehouse_outbound_ocr_file(
        g.db,
        draft_id=str(draft_id),
        kind=kind,
    )
    if stored is None:
        if kind == "ocr":
            raise PreWarehouseOutboundOcrDraftNotFoundError("OCR 脱敏副本不存在")
        raise PreWarehouseOutboundOcrDraftNotFoundError("OCR 原始图片不存在")
    return send_file(
        BytesIO(stored["file_bytes"]),
        mimetype=stored["content_type"],
        as_attachment=True,
        download_name=stored["file_name"],
        max_age=0,
    )


@shipyard_bp.get(
    "/prewarehouse/outbound-ocr-drafts/<uuid:draft_id>/original"
)
@require_auth
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def get_prewarehouse_outbound_ocr_original(draft_id):
    return _prewarehouse_outbound_ocr_file_route(draft_id, kind="original")


@shipyard_bp.get(
    "/prewarehouse/outbound-ocr-drafts/<uuid:draft_id>/ocr-file"
)
@require_auth
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def get_prewarehouse_outbound_ocr_copy(draft_id):
    return _prewarehouse_outbound_ocr_file_route(draft_id, kind="ocr")


@shipyard_bp.put("/prewarehouse/outbound-ocr-drafts/<uuid:draft_id>")
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_OUTBOUND_WRITE_ROLES)
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def put_prewarehouse_outbound_ocr_draft(draft_id):
    _warehouse_id, denied = _prewarehouse_outbound_ocr_draft_warehouse_for(
        str(draft_id)
    )
    if denied is not None:
        return denied
    payload = update_prewarehouse_outbound_ocr_draft(
        g.db,
        draft_id=str(draft_id),
        payload=request.get_json(silent=True),
        updated_by=g.current_user["username"],
    )
    return jsonify(payload)


@shipyard_bp.post(
    "/prewarehouse/outbound-ocr-drafts/<uuid:draft_id>/recognize"
)
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_OUTBOUND_WRITE_ROLES)
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def post_prewarehouse_outbound_ocr_recognize(draft_id):
    _warehouse_id, denied = _prewarehouse_outbound_ocr_draft_warehouse_for(
        str(draft_id)
    )
    if denied is not None:
        return denied
    raw_body = request.get_data(cache=True).strip()
    if raw_body and raw_body != b"null":
        body = request.get_json(silent=True)
        if not isinstance(body, dict) or body:
            raise PreWarehouseOutboundOcrDraftValidationError(
                "识别请求不能携带图片、URL、内联内容或凭据",
                {
                    "reason": "UNEXPECTED_RECOGNIZE_INPUT",
                    "field": "body",
                },
            )
    payload = recognize_prewarehouse_outbound_ocr_draft(
        g.db,
        draft_id=str(draft_id),
        recognized_by=g.current_user["username"],
    )
    return jsonify(payload)


@shipyard_bp.post(
    "/prewarehouse/outbound-ocr-drafts/<uuid:draft_id>/confirm"
)
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_OUTBOUND_WRITE_ROLES)
@require_admin_or_page_permission(PREWAREHOUSE_OUTBOUND_PAGE_KEY)
@with_db
def post_prewarehouse_outbound_ocr_confirm(draft_id):
    _warehouse_id, denied = _prewarehouse_outbound_ocr_draft_warehouse_for(
        str(draft_id)
    )
    if denied is not None:
        return denied
    payload, created = confirm_prewarehouse_outbound_ocr_draft(
        g.db,
        draft_id=str(draft_id),
        confirmed_by=g.current_user["username"],
    )
    return jsonify(payload), 201 if created else 200

"""B194 prewarehouse daily-needs, delivery masters and application approval API."""

from __future__ import annotations

from functools import wraps
import json
import re

from flask import g, jsonify, request

from middleware.auth_middleware import (
    check_warehouse_access,
    require_admin_or_page_permission,
    require_auth,
)
from middleware.db import with_db
from services.shipyard import prewarehouse_daily_need_service as service
from services.shipyard.errors import (
    PreWarehouseDailyNeedImportValidationError,
    PreWarehouseDailyNeedNotFoundError,
    PreWarehouseDailyNeedValidationError,
)
from utils.uploads import (
    UploadTooLargeError,
    read_upload_bytes,
    safe_upload_name,
)

from . import require_shipyard_roles, shipyard_bp

PREWAREHOUSE_DAILY_NEED_PAGE_KEY = "shipyard-outbound"
PREWAREHOUSE_DAILY_NEED_WRITE_ROLES = ("SHIPYARD_MANAGER", "OUTBOUND")
PREWAREHOUSE_DAILY_NEED_IMPORT_FALLBACK_NAME = (
    "prewarehouse-daily-needs-import.xlsx"
)


def _require_prewarehouse_daily_need_manager(view):
    """Only SHIPYARD_MANAGER may decide; unlike normal writes, ADMIN is not a proxy."""

    @wraps(view)
    def wrapped(*args, **kwargs):
        if g.current_user.get("role") != "SHIPYARD_MANAGER":
            return jsonify(
                {
                    "error": "role_forbidden",
                    "required_roles": ["SHIPYARD_MANAGER"],
                }
            ), 403
        return view(*args, **kwargs)

    return wrapped


def _invalid(field: str, message: str):
    raise PreWarehouseDailyNeedValidationError(message, {"field": field})


def _actor() -> tuple[int, str]:
    return int(g.current_user["user_id"]), g.current_user["username"]


def _import_invalid(message: str, **details):
    raise PreWarehouseDailyNeedImportValidationError(
        message, {"details": details}
    )


def _import_sheet_names() -> list[str] | None:
    raw_values = request.form.getlist("sheet_names")
    names: list[str] = []
    for raw in raw_values:
        text = (raw or "").strip()
        if not text:
            continue
        if text.startswith("["):
            try:
                parsed = json.loads(text)
            except (TypeError, ValueError):
                _import_invalid(
                    "sheet_names 格式非法",
                    field="sheet_names",
                    code="invalid_sheet_names",
                )
            if not isinstance(parsed, list) or any(
                not isinstance(item, str) or not item.strip()
                for item in parsed
            ):
                _import_invalid(
                    "sheet_names 格式非法",
                    field="sheet_names",
                    code="invalid_sheet_names",
                )
            names.extend(item.strip() for item in parsed)
        else:
            names.extend(
                part.strip()
                for part in re.split(r"[,，\n;；]", text)
                if part.strip()
            )
    deduped: list[str] = []
    seen: set[str] = set()
    for name in names:
        if name not in seen:
            seen.add(name)
            deduped.append(name)
    return deduped or None


def _master_kind() -> str:
    return "worker" if "/delivery-workers" in request.path else "resource"


def _query_positive_int(name: str, *, required: bool) -> int | None:
    raw = request.args.get(name)
    if raw is None or not raw.strip():
        if required:
            _invalid(name, f"{name} 必须是正整数")
        return None
    try:
        value = int(raw)
    except (TypeError, ValueError):
        _invalid(name, f"{name} 必须是正整数")
    if value <= 0 or value > 2147483647:
        _invalid(name, f"{name} 必须是正整数")
    return value


def _query_text(name: str, *, max_length: int = 255) -> str | None:
    raw = request.args.get(name)
    if raw is None:
        return None
    cleaned = raw.strip()
    if not cleaned:
        return None
    if "\x00" in cleaned:
        _invalid(name, f"{name} 不能包含 NUL 字符")
    if len(cleaned) > max_length:
        _invalid(name, f"{name} 最多 {max_length} 个字符")
    return cleaned


def _query_text_list(name: str, *, max_length: int = 255) -> tuple[str, ...]:
    values: list[str] = []
    seen: set[str] = set()
    for raw in request.args.getlist(name):
        cleaned = raw.strip()
        if not cleaned:
            continue
        if "\x00" in cleaned:
            _invalid(name, f"{name} 不能包含 NUL 字符")
        if len(cleaned) > max_length:
            _invalid(name, f"{name} 最多 {max_length} 个字符")
        if cleaned not in seen:
            seen.add(cleaned)
            values.append(cleaned)
    return tuple(values)


def _query_limit_offset() -> tuple[int, int]:
    try:
        limit = int(request.args.get("limit", "50"))
        offset = int(request.args.get("offset", "0"))
    except (TypeError, ValueError):
        _invalid("limit", "limit 和 offset 必须是整数")
    if limit < 1 or limit > 200:
        _invalid("limit", "limit 必须在 1..200")
    if offset < 0:
        _invalid("offset", "offset 必须 >= 0")
    return limit, offset


def _query_include_inactive() -> bool:
    raw = (request.args.get("include_inactive") or "").strip().lower()
    if not raw or raw == "0":
        return False
    if raw in ("1", "true"):
        return True
    _invalid("include_inactive", "include_inactive 只接受 1/0（或 true/false）")


def _payload_warehouse_for_access(payload):
    if not isinstance(payload, dict):
        return None
    value = payload.get("warehouse_id")
    if (
        isinstance(value, bool)
        or not isinstance(value, int)
        or value <= 0
        or value > 2147483647
    ):
        return None
    return value


def _check_payload_warehouse_access(payload):
    warehouse_id = _payload_warehouse_for_access(payload)
    if warehouse_id is None:
        return None
    ok, denied = check_warehouse_access(warehouse_id)
    return denied if not ok else None


def _need_warehouse_or_denied(need_id: str):
    warehouse_id = service.get_daily_need_warehouse_id(g.db, need_id=need_id)
    if warehouse_id is None:
        raise PreWarehouseDailyNeedNotFoundError("日需不存在")
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return None, denied
    return warehouse_id, None


@shipyard_bp.get("/prewarehouse/delivery-resources")
@shipyard_bp.get("/prewarehouse/delivery-workers")
@require_auth
@require_admin_or_page_permission(PREWAREHOUSE_DAILY_NEED_PAGE_KEY)
@with_db
def get_prewarehouse_delivery_masters():
    kind = _master_kind()
    warehouse_id = _query_positive_int("warehouse_id", required=True)
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    return jsonify(
        service.list_delivery_masters(
            g.db,
            kind=kind,
            warehouse_id=warehouse_id,
            include_inactive=_query_include_inactive(),
        )
    )


@shipyard_bp.post("/prewarehouse/delivery-resources")
@shipyard_bp.post("/prewarehouse/delivery-workers")
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_DAILY_NEED_WRITE_ROLES)
@require_admin_or_page_permission(PREWAREHOUSE_DAILY_NEED_PAGE_KEY)
@with_db
def post_prewarehouse_delivery_master():
    payload = request.get_json(silent=True)
    denied = _check_payload_warehouse_access(payload)
    if denied is not None:
        return denied
    result = service.create_delivery_master(
        g.db,
        kind=_master_kind(),
        payload=payload,
        actor=g.current_user["username"],
    )
    return jsonify(result), 201


@shipyard_bp.patch("/prewarehouse/delivery-resources/<uuid:master_id>")
@shipyard_bp.patch("/prewarehouse/delivery-workers/<uuid:master_id>")
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_DAILY_NEED_WRITE_ROLES)
@require_admin_or_page_permission(PREWAREHOUSE_DAILY_NEED_PAGE_KEY)
@with_db
def patch_prewarehouse_delivery_master(master_id):
    kind = _master_kind()
    warehouse_id = service.get_delivery_master_warehouse_id(
        g.db, kind=kind, master_id=str(master_id)
    )
    if warehouse_id is None:
        raise PreWarehouseDailyNeedNotFoundError("基础资料不存在")
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    result = service.update_delivery_master(
        g.db,
        kind=kind,
        master_id=str(master_id),
        payload=request.get_json(silent=True),
        actor=g.current_user["username"],
    )
    return jsonify(result)


@shipyard_bp.get("/prewarehouse/daily-needs")
@require_auth
@require_admin_or_page_permission(PREWAREHOUSE_DAILY_NEED_PAGE_KEY)
@with_db
def get_prewarehouse_daily_needs():
    warehouse_id = _query_positive_int("warehouse_id", required=True)
    application_statuses = _query_text_list(
        "application_status", max_length=20
    )
    for status in application_statuses:
        if status not in service.DAILY_NEED_APPLICATION_STATUSES:
            _invalid(
                "application_status",
                "application_status 必须是 DRAFT、PENDING、APPROVED 或 REJECTED",
            )
    ship_nos = _query_text_list("ship_no", max_length=255)
    pallet_nos = _query_text_list("pallet_no", max_length=255)
    q = _query_text("q", max_length=200)
    limit, offset = _query_limit_offset()
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    return jsonify(
        service.list_daily_needs(
            g.db,
            warehouse_id=warehouse_id,
            application_status=application_statuses,
            ship_no=ship_nos,
            pallet_no=pallet_nos,
            q=q,
            limit=limit,
            offset=offset,
        )
    )


@shipyard_bp.get("/prewarehouse/daily-needs/filter-options")
@require_auth
@require_admin_or_page_permission(PREWAREHOUSE_DAILY_NEED_PAGE_KEY)
@with_db
def get_prewarehouse_daily_need_filter_options():
    warehouse_id = _query_positive_int("warehouse_id", required=True)
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    return jsonify(
        service.get_daily_need_filter_options(
            g.db, warehouse_id=warehouse_id
        )
    )


@shipyard_bp.get("/prewarehouse/daily-needs/summary")
@require_auth
@require_admin_or_page_permission(PREWAREHOUSE_DAILY_NEED_PAGE_KEY)
@with_db
def get_prewarehouse_daily_need_summary():
    warehouse_id = _query_positive_int("warehouse_id", required=True)
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    return jsonify(
        service.summarize_daily_needs(g.db, warehouse_id=warehouse_id)
    )


@shipyard_bp.post("/prewarehouse/daily-needs/import")
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_DAILY_NEED_WRITE_ROLES)
@require_admin_or_page_permission(PREWAREHOUSE_DAILY_NEED_PAGE_KEY)
@with_db
def post_prewarehouse_daily_need_import():
    if not (request.mimetype or "").startswith("multipart/form-data"):
        return jsonify(
            {
                "error": "unsupported_media_type",
                "message": "请使用 multipart/form-data 上传日需表 .xlsx 文件",
            }
        ), 415
    uploaded = request.files.get("file")
    if uploaded is None or not uploaded.filename:
        return jsonify(
            {"error": "file_required", "message": "请选择 .xlsx 日需表文件"}
        ), 400
    file_name = (
        safe_upload_name(
            uploaded.filename,
            fallback=PREWAREHOUSE_DAILY_NEED_IMPORT_FALLBACK_NAME,
        ).strip()
        or PREWAREHOUSE_DAILY_NEED_IMPORT_FALLBACK_NAME
    )
    if not file_name.lower().endswith(".xlsx"):
        return jsonify(
            {
                "error": "unsupported_file_type",
                "message": "日需表导入仅支持 .xlsx 文件",
            }
        ), 415
    raw_warehouse_id = (request.form.get("warehouse_id") or "").strip()
    try:
        warehouse_id = int(raw_warehouse_id)
    except (TypeError, ValueError):
        _import_invalid(
            "warehouse_id 必须是正整数",
            field="warehouse_id",
            code="invalid_warehouse_id",
        )
    if warehouse_id <= 0 or warehouse_id > 2147483647:
        _import_invalid(
            "warehouse_id 必须是正整数",
            field="warehouse_id",
            code="invalid_warehouse_id",
        )
    ok, denied = check_warehouse_access(warehouse_id)
    if not ok:
        return denied
    try:
        content = read_upload_bytes(uploaded)
    except UploadTooLargeError as exc:
        return jsonify({"error": "file_too_large", "message": str(exc)}), 413
    if not content:
        _import_invalid(
            "上传文件为空",
            field="file",
            code="empty_file",
        )
    sheet_names = _import_sheet_names()
    actor_id, actor_name = _actor()
    result = service.import_daily_needs(
        g.db,
        warehouse_id=warehouse_id,
        file_name=file_name,
        content=content,
        sheet_names=sheet_names,
        actor_id=actor_id,
        actor_name=actor_name,
    )
    return jsonify(result), 200


@shipyard_bp.post("/prewarehouse/daily-needs")
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_DAILY_NEED_WRITE_ROLES)
@require_admin_or_page_permission(PREWAREHOUSE_DAILY_NEED_PAGE_KEY)
@with_db
def post_prewarehouse_daily_need():
    payload = request.get_json(silent=True)
    denied = _check_payload_warehouse_access(payload)
    if denied is not None:
        return denied
    actor_id, actor_name = _actor()
    result = service.create_daily_need(
        g.db, payload=payload, actor_id=actor_id, actor_name=actor_name
    )
    return jsonify(result), 201


@shipyard_bp.get("/prewarehouse/daily-needs/<uuid:need_id>")
@require_auth
@require_admin_or_page_permission(PREWAREHOUSE_DAILY_NEED_PAGE_KEY)
@with_db
def get_prewarehouse_daily_need(need_id):
    _warehouse_id, denied = _need_warehouse_or_denied(str(need_id))
    if denied is not None:
        return denied
    result = service.get_daily_need(g.db, need_id=str(need_id))
    if result is None:
        raise PreWarehouseDailyNeedNotFoundError("日需不存在")
    return jsonify(result)


@shipyard_bp.patch("/prewarehouse/daily-needs/<uuid:need_id>")
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_DAILY_NEED_WRITE_ROLES)
@require_admin_or_page_permission(PREWAREHOUSE_DAILY_NEED_PAGE_KEY)
@with_db
def patch_prewarehouse_daily_need(need_id):
    _warehouse_id, denied = _need_warehouse_or_denied(str(need_id))
    if denied is not None:
        return denied
    actor_id, actor_name = _actor()
    return jsonify(
        service.update_daily_need(
            g.db,
            need_id=str(need_id),
            payload=request.get_json(silent=True),
            actor_id=actor_id,
            actor_name=actor_name,
        )
    )


@shipyard_bp.patch("/prewarehouse/daily-needs/<uuid:need_id>/site-status")
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_DAILY_NEED_WRITE_ROLES)
@require_admin_or_page_permission(PREWAREHOUSE_DAILY_NEED_PAGE_KEY)
@with_db
def patch_prewarehouse_daily_need_site_status(need_id):
    _warehouse_id, denied = _need_warehouse_or_denied(str(need_id))
    if denied is not None:
        return denied
    actor_id, actor_name = _actor()
    return jsonify(
        service.update_daily_need_site_status(
            g.db,
            need_id=str(need_id),
            payload=request.get_json(silent=True),
            actor_id=actor_id,
            actor_name=actor_name,
        )
    )


@shipyard_bp.put("/prewarehouse/daily-needs/<uuid:need_id>/assignments")
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_DAILY_NEED_WRITE_ROLES)
@require_admin_or_page_permission(PREWAREHOUSE_DAILY_NEED_PAGE_KEY)
@with_db
def put_prewarehouse_daily_need_assignments(need_id):
    _warehouse_id, denied = _need_warehouse_or_denied(str(need_id))
    if denied is not None:
        return denied
    actor_id, actor_name = _actor()
    return jsonify(
        service.replace_daily_need_assignments(
            g.db,
            need_id=str(need_id),
            payload=request.get_json(silent=True),
            actor_id=actor_id,
            actor_name=actor_name,
        )
    )


@shipyard_bp.post("/prewarehouse/daily-needs/<uuid:need_id>/application/submit")
@require_auth
@require_shipyard_roles(*PREWAREHOUSE_DAILY_NEED_WRITE_ROLES)
@require_admin_or_page_permission(PREWAREHOUSE_DAILY_NEED_PAGE_KEY)
@with_db
def post_prewarehouse_daily_need_application_submit(need_id):
    _warehouse_id, denied = _need_warehouse_or_denied(str(need_id))
    if denied is not None:
        return denied
    actor_id, actor_name = _actor()
    return jsonify(
        service.submit_daily_need_application(
            g.db,
            need_id=str(need_id),
            payload=request.get_json(silent=True),
            actor_id=actor_id,
            actor_name=actor_name,
        )
    )


@shipyard_bp.post("/prewarehouse/daily-needs/<uuid:need_id>/application/approve")
@require_auth
@_require_prewarehouse_daily_need_manager
@require_admin_or_page_permission(PREWAREHOUSE_DAILY_NEED_PAGE_KEY)
@with_db
def post_prewarehouse_daily_need_application_approve(need_id):
    _warehouse_id, denied = _need_warehouse_or_denied(str(need_id))
    if denied is not None:
        return denied
    actor_id, actor_name = _actor()
    return jsonify(
        service.approve_daily_need_application(
            g.db,
            need_id=str(need_id),
            payload=request.get_json(silent=True),
            actor_id=actor_id,
            actor_name=actor_name,
        )
    )


@shipyard_bp.post("/prewarehouse/daily-needs/<uuid:need_id>/application/reject")
@require_auth
@_require_prewarehouse_daily_need_manager
@require_admin_or_page_permission(PREWAREHOUSE_DAILY_NEED_PAGE_KEY)
@with_db
def post_prewarehouse_daily_need_application_reject(need_id):
    _warehouse_id, denied = _need_warehouse_or_denied(str(need_id))
    if denied is not None:
        return denied
    actor_id, actor_name = _actor()
    return jsonify(
        service.reject_daily_need_application(
            g.db,
            need_id=str(need_id),
            payload=request.get_json(silent=True),
            actor_id=actor_id,
            actor_name=actor_name,
        )
    )


@shipyard_bp.get("/prewarehouse/daily-needs/<uuid:need_id>/history")
@require_auth
@require_admin_or_page_permission(PREWAREHOUSE_DAILY_NEED_PAGE_KEY)
@with_db
def get_prewarehouse_daily_need_history(need_id):
    _warehouse_id, denied = _need_warehouse_or_denied(str(need_id))
    if denied is not None:
        return denied
    return jsonify(service.list_daily_need_history(g.db, need_id=str(need_id)))

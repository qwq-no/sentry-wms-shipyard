"""Shipyard inbound photo evidence download endpoint."""

from __future__ import annotations

from io import BytesIO

from flask import g, send_file

from middleware.auth_middleware import check_warehouse_access, require_admin_or_page_permission, require_auth
from middleware.db import with_db
from services.shipyard.errors import PhotoPurgedError
from services.shipyard.photo_service import get_photo

from . import shipyard_bp


@shipyard_bp.get("/photos/<uuid:photo_id>")
@require_auth
@require_admin_or_page_permission("inbound")
@with_db
def download_shipyard_photo(photo_id):
    photo = get_photo(g.db, photo_id=str(photo_id))
    ok, denied = check_warehouse_access(photo["warehouse_id"])
    if not ok:
        return denied
    if photo["file_bytes"] is None:
        # D-39: the row (and its hash) survive the retention purge, the bytes do
        # not; 410 tells the client "gone on purpose" instead of a 500.
        raise PhotoPurgedError(
            "照片原图已按保留期清理（元数据与哈希仍可查）",
            {"photo_id": photo["photo_id"], "purged_at": photo["purged_at"]},
        )
    return send_file(
        BytesIO(photo["file_bytes"]),
        mimetype=photo["content_type"],
        as_attachment=True,
        download_name=photo["file_name"],
        max_age=0,
    )

"""Typed errors used by the retained shipyard API and service layer."""

from __future__ import annotations

from typing import Any


class ShipyardServiceError(Exception):
    code = "shipyard_error"
    status_code = 400

    def __init__(self, message: str, details: dict[str, Any] | None = None):
        super().__init__(message)
        self.message = message
        self.details = details or {}


class ShipyardNotFoundError(ShipyardServiceError):
    code = "shipyard_not_found"
    status_code = 404


class ShipyardConflictError(ShipyardServiceError):
    code = "shipyard_conflict"
    status_code = 409


class DuplicatePreWarehouseImportError(ShipyardConflictError):
    """The same warehouse already imported these exact workbook bytes."""

    code = "duplicate_prewarehouse_import"


class PreWarehousePalletConflictError(ShipyardConflictError):
    """A new file would create a pallet group that already exists."""

    code = "prewarehouse_pallet_conflict"


class PreWarehousePalletGroupNotFoundError(ShipyardNotFoundError):
    code = "prewarehouse_pallet_not_found"


class PreWarehousePoolNotFoundError(ShipyardNotFoundError):
    code = "prewarehouse_pool_not_found"


class PreWarehouseReceiptValidationError(ShipyardServiceError):
    code = "prewarehouse_receipt_invalid"
    status_code = 422


class PreWarehouseReceiptAlreadyRecordedError(ShipyardConflictError):
    code = "prewarehouse_receipt_already_recorded"


class PreWarehouseReceiptStateConflictError(ShipyardConflictError):
    code = "prewarehouse_receipt_state_conflict"


class PreWarehouseExceptionNotFoundError(ShipyardNotFoundError):
    code = "prewarehouse_exception_not_found"


class PreWarehouseDeliveryNoteNotFoundError(ShipyardNotFoundError):
    code = "prewarehouse_delivery_note_not_found"


class PreWarehouseCountSessionNotFoundError(ShipyardNotFoundError):
    code = "prewarehouse_count_session_not_found"


class PreWarehouseCountSessionClosedError(ShipyardConflictError):
    code = "prewarehouse_count_session_closed"


class PreWarehouseCountAlreadyRegisteredError(ShipyardConflictError):
    code = "prewarehouse_count_already_registered"


class PreWarehouseCountRegistrationValidationError(ShipyardServiceError):
    code = "prewarehouse_count_registration_invalid"
    status_code = 422


class PreWarehouseCountRequestValidationError(ShipyardServiceError):
    code = "prewarehouse_count_request_invalid"
    status_code = 400


class PreWarehouseDrawingCountSessionNotFoundError(ShipyardNotFoundError):
    code = "prewarehouse_drawing_count_session_not_found"


class PreWarehouseDrawingCountSessionClosedError(ShipyardConflictError):
    code = "prewarehouse_drawing_count_session_closed"


class PreWarehouseDrawingCountAlreadyRegisteredError(ShipyardConflictError):
    code = "prewarehouse_drawing_count_already_registered"


class PreWarehouseDrawingCountRegistrationValidationError(ShipyardServiceError):
    code = "prewarehouse_drawing_count_registration_invalid"
    status_code = 422


class PreWarehouseDrawingCountRequestValidationError(ShipyardServiceError):
    code = "prewarehouse_drawing_count_request_invalid"
    status_code = 400


class PreWarehouseDrawingLabelPhotoNotFoundError(ShipyardNotFoundError):
    code = "prewarehouse_drawing_label_photo_not_found"


class PreWarehouseDrawingGroupNotFoundError(ShipyardNotFoundError):
    code = "prewarehouse_drawing_group_not_found"


class PreWarehouseInboundExceptionValidationError(ShipyardServiceError):
    code = "prewarehouse_inbound_exception_invalid"
    status_code = 422


class PreWarehouseInboundExceptionNotFoundError(ShipyardNotFoundError):
    code = "prewarehouse_inbound_exception_not_found"


class PreWarehouseInboundExceptionConflictError(ShipyardConflictError):
    code = "prewarehouse_inbound_exception_conflict"


class PreWarehouseChecklistNotFoundError(ShipyardNotFoundError):
    code = "prewarehouse_checklist_not_found"


class PreWarehouseOutboundValidationError(ShipyardServiceError):
    code = "prewarehouse_outbound_invalid"
    status_code = 422


class PreWarehouseOutboundNotFoundError(ShipyardNotFoundError):
    code = "prewarehouse_outbound_not_found"


class PreWarehouseOutboundLineNotFoundError(ShipyardNotFoundError):
    code = "prewarehouse_outbound_line_not_found"


class PreWarehouseOutboundConflictError(ShipyardConflictError):
    code = "prewarehouse_outbound_conflict"


class PreWarehouseOutboundLabelPhotoNotFoundError(ShipyardNotFoundError):
    code = "prewarehouse_outbound_label_photo_not_found"


class PreWarehouseOutboundImportValidationError(ShipyardServiceError):
    code = "prewarehouse_outbound_import_invalid"
    status_code = 422


class PreWarehouseOutboundImportNotFoundError(ShipyardNotFoundError):
    code = "prewarehouse_outbound_import_not_found"


class PreWarehouseOutboundImportConflictError(ShipyardConflictError):
    code = "prewarehouse_outbound_import_conflict"


class OcrUnavailableError(ShipyardServiceError):
    code = "ocr_unavailable"
    status_code = 503


class OcrProviderError(ShipyardServiceError):
    code = "ocr_provider_error"
    status_code = 502


class PreWarehouseOutboundOcrDraftValidationError(ShipyardServiceError):
    code = "prewarehouse_outbound_ocr_draft_invalid"
    status_code = 422


class PreWarehouseOutboundOcrDraftNotFoundError(ShipyardNotFoundError):
    code = "prewarehouse_outbound_ocr_draft_not_found"


class PreWarehouseOutboundOcrDraftConflictError(ShipyardConflictError):
    code = "prewarehouse_outbound_ocr_draft_conflict"


class PreWarehouseOutboundOcrUnavailableError(ShipyardServiceError):
    code = "prewarehouse_outbound_ocr_unavailable"
    status_code = 503


class PreWarehouseOutboundOcrFailedError(ShipyardServiceError):
    code = "prewarehouse_outbound_ocr_failed"
    status_code = 422


class PreWarehouseDailyNeedValidationError(ShipyardServiceError):
    code = "prewarehouse_daily_need_invalid"
    status_code = 422


class PreWarehouseDailyNeedImportValidationError(ShipyardServiceError):
    code = "prewarehouse_daily_need_import_invalid"
    status_code = 422


class PreWarehouseDailyNeedNotFoundError(ShipyardNotFoundError):
    code = "prewarehouse_daily_need_not_found"


class PreWarehouseDailyNeedConflictError(ShipyardConflictError):
    code = "prewarehouse_daily_need_conflict"


class PreWarehouseStockMoveValidationError(ShipyardServiceError):
    code = "prewarehouse_stock_move_invalid"
    status_code = 422


class PreWarehouseInStockValidationError(ShipyardServiceError):
    code = "prewarehouse_in_stock_invalid"
    status_code = 422


class PreWarehouseInboundImportValidationError(ShipyardServiceError):
    code = "prewarehouse_inbound_import_invalid"
    status_code = 422


class PreWarehouseInboundImportNotFoundError(ShipyardNotFoundError):
    code = "prewarehouse_inbound_import_not_found"


class PreWarehouseReportValidationError(ShipyardServiceError):
    code = "prewarehouse_report_invalid"
    status_code = 422


class PreWarehouseManufacturerValidationError(ShipyardServiceError):
    code = "prewarehouse_manufacturer_invalid"
    status_code = 422


class PreWarehouseManufacturerConflictError(ShipyardConflictError):
    code = "prewarehouse_manufacturer_conflict"


class PreWarehouseManufacturerNotFoundError(ShipyardNotFoundError):
    code = "prewarehouse_manufacturer_not_found"


class PreWarehouseStockMoveNotFoundError(ShipyardNotFoundError):
    code = "prewarehouse_stock_move_not_found"


class PreWarehouseStockMoveNoRemainingError(ShipyardConflictError):
    code = "NO_REMAINING_STOCK"


class PreWarehouseStockMoveSameLocationError(ShipyardConflictError):
    code = "SAME_LOCATION"

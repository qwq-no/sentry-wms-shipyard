"""Typed errors shared by the shipyard API and service layer."""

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


class ShipyardValidationError(ShipyardServiceError):
    code = "shipyard_validation_error"
    status_code = 400


class ShipyardStateError(ShipyardServiceError):
    code = "shipyard_state_conflict"
    status_code = 409


class ManifestNotFoundError(ShipyardNotFoundError):
    code = "manifest_not_found"


class ManifestStateError(ShipyardStateError):
    code = "manifest_state_conflict"


class DuplicateManifestFileError(ShipyardConflictError):
    code = "duplicate_manifest_file"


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


class PreWarehouseChecklistNotFoundError(ShipyardNotFoundError):
    code = "prewarehouse_checklist_not_found"


class ZoneConfigurationError(ShipyardServiceError):
    code = "zone_configuration_required"
    status_code = 422


class BindingConfigurationError(ShipyardServiceError):
    code = "binding_configuration_required"
    status_code = 422


class WarehouseNotFoundError(ShipyardNotFoundError):
    code = "warehouse_not_found"


class ConfigConflictError(ShipyardConflictError):
    code = "shipyard_config_conflict"


class TicketNotFoundError(ShipyardNotFoundError):
    code = "ticket_not_found"


class TicketStateError(ShipyardStateError):
    code = "ticket_state_conflict"


class PhotoValidationError(ShipyardServiceError):
    code = "photo_validation_failed"
    status_code = 422


class PhotoNotFoundError(ShipyardNotFoundError):
    code = "photo_not_found"


class PhotoPurgedError(ShipyardServiceError):
    """The bytes of this photo were cleared by the retention purge (D-39)."""

    code = "photo_purged"
    status_code = 410


class PhotoAlreadyVoidedError(ShipyardConflictError):
    """A mistaken upload can only be voided once (D-40)."""

    code = "photo_already_voided"


class OutboundManifestNotFoundError(ShipyardNotFoundError):
    code = "outbound_manifest_not_found"


class OutboundManifestStateError(ShipyardStateError):
    code = "outbound_manifest_state_conflict"


class DuplicateOutboundManifestFileError(ShipyardConflictError):
    code = "duplicate_outbound_manifest_file"


class OutboundManifestNoConflictError(ShipyardConflictError):
    code = "outbound_manifest_no_conflict"


class OutboundOrderNotFoundError(ShipyardNotFoundError):
    code = "outbound_order_not_found"


class OutboundTaskNotFoundError(ShipyardNotFoundError):
    code = "outbound_task_not_found"


class OutboundStateError(ShipyardStateError):
    code = "outbound_state_conflict"


class OutboundOrderNotLoadedError(ShipyardStateError):
    """The order is not (or is no longer) loaded, so there is nothing to void."""

    code = "outbound_order_not_loaded"


class OutboundValidationError(ShipyardValidationError):
    code = "outbound_validation_failed"
    status_code = 422


class OutboundTaskNotOutboundError(ShipyardStateError):
    code = "outbound_task_not_outbound"


class OutboundOrderLoadedError(ShipyardStateError):
    """D-32: a live loading confirmation must be voided before reversing."""

    code = "outbound_order_loaded"


class OutboundExceptionRoleError(ShipyardServiceError):
    """D-31: only a manager may release a pallet whose label is missing/damaged."""

    code = "exception_role_forbidden"
    status_code = 403


class OutboundExceptionEvidenceError(ShipyardValidationError):
    """The three photos (physical/area/note) do not prove this exception pallet."""

    code = "exception_evidence_invalid"
    status_code = 400


class OutboundReversalExistsError(ShipyardConflictError):
    code = "outbound_reversal_exists"


class OutboundOrderStateConflictError(ShipyardStateError):
    """D-27: only a LOADED order can take a ticket back into stock."""

    code = "outbound_order_state_conflict"


class OutboundReturnExistsError(ShipyardConflictError):
    """The same ticket was already returned on this outbound order."""

    code = "outbound_return_exists"


class OutboundReturnKeyReuseError(ShipyardConflictError):
    """An idempotency key was reused for a different ticket on the same order."""

    code = "outbound_return_key_conflict"


class OutboundTaskConflictError(ShipyardConflictError):
    """D-33: a ticket already has live work, so it cannot take a second task."""

    code = "outbound_task_conflict"


class OutboundReversalNotFoundError(ShipyardNotFoundError):
    code = "outbound_reversal_not_found"


class OutboundReversalNotActiveError(ShipyardStateError):
    code = "reversal_not_active"


class OcrUnavailableError(ShipyardServiceError):
    code = "ocr_unavailable"
    status_code = 503


class OcrProviderError(ShipyardServiceError):
    code = "ocr_provider_error"
    status_code = 502


class LabelRecognitionNotFoundError(ShipyardNotFoundError):
    code = "label_recognition_not_found"


class BinNotFoundError(ShipyardNotFoundError):
    code = "bin_not_found"


class BinInactiveError(ShipyardConflictError):
    code = "bin_inactive"


class TicketMoveNotAllowedError(ShipyardStateError):
    code = "ticket_move_not_allowed"


class TicketMoveNoopError(ShipyardConflictError):
    code = "ticket_move_noop"


class ZoneNotFoundError(ShipyardNotFoundError):
    code = "zone_not_found"


class ShipyardCountNotFoundError(ShipyardNotFoundError):
    code = "shipyard_count_not_found"


class CountNotEditableError(ShipyardStateError):
    code = "count_not_editable"


class CountStateConflictError(ShipyardStateError):
    code = "count_state_conflict"


class CountLinesIncompleteError(ShipyardStateError):
    code = "count_lines_incomplete"


class CountWouldGoNegativeError(ShipyardStateError):
    code = "count_would_go_negative"


class InvalidCountLineError(ShipyardValidationError):
    code = "invalid_count_line"


class ReceiptBatchNotFoundError(ShipyardNotFoundError):
    """Inbound stage 1 receipt batch does not exist (B101)."""

    code = "receipt_batch_not_found"


class InboundScanNotFoundError(ShipyardNotFoundError):
    """Stage 1 scan pallet does not exist in the given batch (B101)."""

    code = "inbound_scan_not_found"


class InboundScanStateError(ShipyardStateError):
    """Stage 1 scan cannot be changed once its batch is void/frozen (B101)."""

    code = "inbound_scan_state_conflict"


class InboundBatchFinalizedError(ShipyardStateError):
    """Batch was already finalized; assignment cannot change it (B103)."""

    code = "inbound_batch_finalized"


class InboundExceptionNotFoundError(ShipyardNotFoundError):
    """New-flow inbound exception does not exist (B110)."""

    code = "inbound_exception_not_found"


class InboundExceptionStateError(ShipyardStateError):
    """New-flow inbound exception is already processed (B110)."""

    code = "inbound_exception_state_conflict"


class InvalidWarehouseError(ShipyardValidationError):
    """Read-only ticket-status query received a missing/inactive warehouse."""

    code = "invalid_warehouse_id"

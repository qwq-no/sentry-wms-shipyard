"""Request schemas for the shipyard warehouse domain."""

from datetime import date
from decimal import Decimal
from typing import Any, Literal
from uuid import UUID

from pydantic import (
    AwareDatetime,
    BaseModel,
    ConfigDict,
    Field,
    field_validator,
    model_validator,
)

from constants import (
    SHIPYARD_STATUS_ACTIVE,
    SHIPYARD_STATUS_INACTIVE,
)


def _strip_text(value: str | None) -> str | None:
    if value is None:
        return None
    return value.strip()


def _strip_required_text(value: str) -> str:
    text = value.strip()
    if not text:
        raise ValueError("must not be blank")
    return text


class CreateProjectBindingRequest(BaseModel):
    ship_no: str = Field(..., min_length=1, max_length=64)
    engineering_no: str = Field(default="", max_length=64)
    production_drawing_no: str = Field(default="", max_length=128)
    manufacturer_name: str = Field(default="", max_length=200)
    effective_from: AwareDatetime | None = None

    @field_validator("ship_no")
    @classmethod
    def strip_required_ship_no(cls, value: str) -> str:
        return _strip_required_text(value)

    @field_validator(
        "engineering_no",
        "production_drawing_no",
        "manufacturer_name",
    )
    @classmethod
    def strip_binding_fields(cls, value: str) -> str:
        return value.strip()


class UpdateProjectBindingRequest(BaseModel):
    ship_no: str | None = Field(None, min_length=1, max_length=64)
    engineering_no: str | None = Field(None, max_length=64)
    production_drawing_no: str | None = Field(None, max_length=128)
    manufacturer_name: str | None = Field(None, max_length=200)
    status: str | None = Field(None, max_length=16)
    effective_from: AwareDatetime | None = None
    effective_to: AwareDatetime | None = None

    @field_validator("ship_no")
    @classmethod
    def strip_optional_ship_no(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return _strip_required_text(value)

    @field_validator(
        "engineering_no",
        "production_drawing_no",
        "manufacturer_name",
    )
    @classmethod
    def strip_optional_binding_fields(cls, value: str | None) -> str | None:
        return _strip_text(value)

    @field_validator("status")
    @classmethod
    def validate_status(cls, value: str | None) -> str | None:
        if value is not None and value not in (
            SHIPYARD_STATUS_ACTIVE,
            SHIPYARD_STATUS_INACTIVE,
        ):
            raise ValueError("status must be ACTIVE or INACTIVE")
        return value


class CreateZoneShipMappingRequest(BaseModel):
    warehouse_id: int = Field(..., gt=0)
    bin_id: int = Field(..., gt=0)
    ship_no: str = Field(..., min_length=1, max_length=64)
    is_primary: bool = True
    effective_from: AwareDatetime | None = None
    effective_to: AwareDatetime | None = None

    @field_validator("ship_no")
    @classmethod
    def strip_ship_no(cls, value: str) -> str:
        return _strip_required_text(value)


class UpdateZoneShipMappingRequest(BaseModel):
    bin_id: int | None = Field(None, gt=0)
    ship_no: str | None = Field(None, min_length=1, max_length=64)
    is_primary: bool | None = None
    status: str | None = Field(None, max_length=16)
    effective_from: AwareDatetime | None = None
    effective_to: AwareDatetime | None = None

    @field_validator("ship_no")
    @classmethod
    def strip_optional_ship_no(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return _strip_required_text(value)

    @field_validator("status")
    @classmethod
    def validate_status(cls, value: str | None) -> str | None:
        if value is not None and value not in (
            SHIPYARD_STATUS_ACTIVE,
            SHIPYARD_STATUS_INACTIVE,
        ):
            raise ValueError("status must be ACTIVE or INACTIVE")
        return value


class ConfirmInboundManifestRequest(BaseModel):
    """Confirmation intentionally carries no editable location or quantity."""


class VoidInboundManifestRequest(BaseModel):
    reason: str = Field(..., min_length=1, max_length=500)

    @field_validator("reason")
    @classmethod
    def strip_reason(cls, value: str) -> str:
        return _strip_required_text(value)


class ConfirmOutboundManifestRequest(BaseModel):
    """Confirmation uses the server-side allocation preview."""


class OutboundPalletEvidenceRequest(BaseModel):
    tag_suffix: str = Field(..., pattern=r"^[1-9][0-9]*-[1-9][0-9]*$")
    photo_id: UUID
    label_recognition_id: UUID

    @field_validator("tag_suffix")
    @classmethod
    def strip_outbound_scan_suffix(cls, value: str) -> str:
        return _strip_required_text(value)


class OutboundExceptionEvidenceRequest(BaseModel):
    """One pallet released without OCR: three photos + a reason (D-31).

    The photos are ids of pictures already uploaded through
    ``POST /outbound/tasks/<task_id>/exception-photos``; the server re-checks
    kind, owner and uniqueness so a photo cannot be reused across pallets.
    """

    model_config = ConfigDict(extra="forbid")

    tag_suffix: str = Field(..., pattern=r"^[1-9][0-9]*-[1-9][0-9]*$")
    reason: str = Field(..., min_length=1, max_length=500)
    physical_photo_id: UUID
    area_photo_id: UUID
    note_photo_id: UUID

    @field_validator("tag_suffix")
    @classmethod
    def strip_exception_suffix(cls, value: str) -> str:
        return _strip_required_text(value)

    @field_validator("reason")
    @classmethod
    def strip_exception_reason(cls, value: str) -> str:
        return _strip_required_text(value)


class ConfirmOutboundTaskRequest(BaseModel):
    idempotency_key: str = Field(..., min_length=8, max_length=128)
    client_device_id: str | None = Field(None, max_length=128)
    # A ticket may be confirmed with only exception pallets, only scanned
    # pallets, or a mix; the service requires at least one of the two.
    pallets: list[OutboundPalletEvidenceRequest] = Field(
        default_factory=list,
        max_length=100,
    )
    exceptions: list[OutboundExceptionEvidenceRequest] = Field(
        default_factory=list,
        max_length=100,
    )

    @field_validator("idempotency_key", mode="before")
    @classmethod
    def strip_outbound_idempotency_key(cls, value: str) -> str:
        return _strip_required_text(value)

    @field_validator("client_device_id")
    @classmethod
    def strip_outbound_client_device(cls, value: str | None) -> str | None:
        return _strip_text(value) or None


class ConfirmOutboundLoadingRequest(BaseModel):
    idempotency_key: str = Field(..., min_length=8, max_length=128)
    client_device_id: str | None = Field(None, max_length=128)
    notes: str | None = Field(None, max_length=500)

    @field_validator("idempotency_key", mode="before")
    @classmethod
    def strip_loading_idempotency_key(cls, value: str) -> str:
        return _strip_required_text(value)

    @field_validator("client_device_id", "notes")
    @classmethod
    def strip_loading_optional(cls, value: str | None) -> str | None:
        return _strip_text(value) or None


class UnloadOutboundOrderRequest(BaseModel):
    """Void a loading confirmation (撤装车, B41 / D-26).

    Only the reason is accepted: where the cargo actually is cannot be
    declared in the system, so nothing else may be forced by the caller.
    """

    model_config = ConfigDict(extra="forbid")

    reason: str = Field(..., min_length=1, max_length=500)

    @field_validator("reason")
    @classmethod
    def strip_unload_reason(cls, value: str) -> str:
        return _strip_required_text(value)


class CreateOutboundReturnRequest(BaseModel):
    """Put one whole ticket of a loaded order back into stock (退回入库, B53).

    The quantity is never accepted from the caller: it is derived from the
    ticket's latest OUTBOUND ledger row (D-27), so a return can only undo the
    movement the system itself recorded.
    """

    model_config = ConfigDict(extra="forbid")

    ticket_id: UUID
    reason: str = Field(..., min_length=1, max_length=500)
    idempotency_key: str = Field(..., min_length=8, max_length=128)
    client_device_id: str | None = Field(None, max_length=128)

    @field_validator("reason", "idempotency_key", mode="before")
    @classmethod
    def strip_return_required(cls, value: str) -> str:
        return _strip_required_text(value)

    @field_validator("client_device_id")
    @classmethod
    def strip_return_client_device(cls, value: str | None) -> str | None:
        return _strip_text(value) or None


# --- Manual outbound manifest (B22) ---------------------------------------
# A manual manifest is created directly as PARSED, so every NOT NULL column of
# shipyard_outbound_manifest_lines must be produced here; a field left out
# would only fail at confirm time instead of answering 422 on creation.
class ManualOutboundManifestLine(BaseModel):
    model_config = ConfigDict(extra="forbid")

    ship_no: str = Field(..., min_length=1, max_length=64)
    engineering_no: str | None = Field(default=None, max_length=64)
    production_drawing_no: str = Field(..., min_length=1, max_length=128)
    manufacturer_name: str | None = Field(default=None, max_length=200)
    material_code: str = Field(..., min_length=1, max_length=128)
    item_name: str = Field(..., min_length=1, max_length=255)
    item_spec: str | None = Field(default=None, max_length=500)
    demand_quantity: Decimal = Field(..., gt=0, max_digits=18, decimal_places=3)
    unit: str | None = Field(default=None, max_length=32)
    demand_date: date | None = None
    expected_pallet_count: int | None = Field(default=None, gt=0)

    # Blank required columns are rejected here instead of at INSERT time, so a
    # hand-typed " " answers 422 rather than a database constraint error.
    @field_validator("ship_no", "production_drawing_no", "material_code", "item_name")
    @classmethod
    def strip_manual_required_text(cls, value: str) -> str:
        return _strip_required_text(value)

    @field_validator("engineering_no", "manufacturer_name")
    @classmethod
    def strip_manual_optional_text(cls, value: str | None) -> str | None:
        return _strip_text(value) or None

    @field_validator("item_spec")
    @classmethod
    def strip_manual_spec(cls, value: str | None) -> str | None:
        return _strip_text(value) or None

    @field_validator("unit")
    @classmethod
    def strip_manual_unit(cls, value: str | None) -> str | None:
        text = _strip_text(value)
        if text is not None and not text:
            raise ValueError("must not be blank")
        return text


class ManualOutboundManifestRequest(BaseModel):
    """Handwritten outbound demand; the warehouse is part of the body.

    The route checks warehouse_id before pydantic so a missing or non-integer
    warehouse answers 400 invalid_warehouse_id instead of 422.

    ``parent_manifest_id`` + ``change_reason`` turn the request into a change
    order (D-29): the new manifest is still built from the typed ``lines``, the
    pair only records what it was derived from. The route enforces that the two
    fields are given together (400), so a payload without a parent stays byte
    for byte the pre-B46 one.
    """

    model_config = ConfigDict(extra="forbid")

    warehouse_id: int
    factory_shipment_no: str = Field(..., min_length=1, max_length=128)
    manifest_no: str | None = Field(default=None, max_length=128)
    parent_manifest_id: UUID | None = None
    change_reason: str | None = Field(default=None, max_length=500)
    lines: list[ManualOutboundManifestLine] = Field(
        ...,
        min_length=1,
        max_length=200,
    )

    @field_validator("factory_shipment_no")
    @classmethod
    def strip_manual_factory_no(cls, value: str) -> str:
        return _strip_required_text(value)

    @field_validator("manifest_no")
    @classmethod
    def strip_manual_manifest_no(cls, value: str | None) -> str | None:
        return _strip_text(value) or None

    @field_validator("change_reason")
    @classmethod
    def strip_manual_change_reason(cls, value: str | None) -> str | None:
        return _strip_text(value) or None


class TicketMoveRequest(BaseModel):
    """Move an in-stock cargo ticket to another bin (区域改派, B24).

    The warehouse is not part of the body: it is derived from the ticket so a
    caller cannot address a bin of a warehouse it has no access to.

    ``temporary`` (B44 / D-28) is tri-state and defaults to "leave the marker
    alone": ``true`` marks the ticket as parked temporarily (reason reused as
    the temporary reason), ``false`` clears the marker.
    """

    bin_id: int = Field(..., gt=0)
    reason: str = Field(..., min_length=1, max_length=500)
    temporary: bool | None = None

    @field_validator("reason")
    @classmethod
    def strip_move_reason(cls, value: str) -> str:
        return _strip_required_text(value)


class ReverseOutboundTaskRequest(BaseModel):
    """Reverse one whole-ticket outbound confirmation (出库撤销, B26).

    Only the reason is accepted: the warehouse comes from the outbound task
    and the effect is derived server-side, so no quantity or status can be
    forced by the caller.
    """

    model_config = ConfigDict(extra="forbid")

    reason: str = Field(..., min_length=1, max_length=500)

    @field_validator("reason")
    @classmethod
    def strip_reverse_reason(cls, value: str) -> str:
        return _strip_required_text(value)


class ResolveOutboundReversalRequest(BaseModel):
    """Resolve a pending reversal: restock the ticket or return it (B26)."""

    model_config = ConfigDict(extra="forbid")

    note: str | None = Field(None, max_length=500)

    @field_validator("note")
    @classmethod
    def strip_reversal_note(cls, value: str | None) -> str | None:
        if value is None:
            return None
        note = value.strip()
        return note or None


class CreateCountSessionRequest(BaseModel):
    """Open one cycle count for a first-level zone (盘点, B28)."""

    model_config = ConfigDict(extra="forbid")

    warehouse_id: int = Field(..., gt=0)
    zone_id: int = Field(..., gt=0)
    note: str | None = Field(None, max_length=500)

    @field_validator("note")
    @classmethod
    def strip_count_note(cls, value: str | None) -> str | None:
        if value is None:
            return None
        note = value.strip()
        return note or None


class CountLineEntry(BaseModel):
    """One counted quantity inside a bulk line update."""

    model_config = ConfigDict(extra="forbid")

    line_id: UUID
    counted_quantity: Decimal | None = Field(
        None, ge=0, max_digits=18, decimal_places=3
    )
    note: str | None = Field(None, max_length=500)

    @field_validator("note")
    @classmethod
    def strip_line_note(cls, value: str | None) -> str | None:
        if value is None:
            return None
        note = value.strip()
        return note or None


class UpdateCountLinesRequest(BaseModel):
    """Record counted quantities on a DRAFT count (盘点录入, B28).

    A null ``counted_quantity`` means "not counted yet", which keeps the
    session out of SUBMITTED. Only lines belonging to the count may be sent.
    """

    model_config = ConfigDict(extra="forbid")

    lines: list[CountLineEntry] = Field(..., min_length=1, max_length=500)


class PurgeShipyardPhotosRequest(BaseModel):
    """Clear the bytes of photos past the retention window (D-39, B61).

    ``confirm`` is a literal so an accidental POST without the operator typing
    the word cannot wipe a photo library. ``limit`` guards the blast radius of
    one call; the service clamps it to 1..1000 with a 200 default.
    """

    model_config = ConfigDict(extra="forbid")

    confirm: Literal["PURGE"]
    limit: int | None = Field(None, gt=0, le=1000)

class VoidShipyardPhotoRequest(BaseModel):
    """Mark a mistaken upload as void (D-40, B61).

    The bytes stay: a voided photo is still readable and its digest still
    matches, so the record survives while the upload is marked as a mistake.
    """

    model_config = ConfigDict(extra="forbid")

    reason: str = Field(..., min_length=1, max_length=500)

    @field_validator("reason")
    @classmethod
    def strip_void_reason(cls, value: str) -> str:
        reason = value.strip()
        if not reason:
            raise ValueError("必须填写作废原因")
        return reason


class CreateReceiptBatchRequest(BaseModel):
    """Open an inbound stage 1 receipt batch (B101).

    A batch is either tied to one inbound manifest or is a no-ticket batch.
    ``source`` may be omitted; the server derives it from ``manifest_id``.
    """

    model_config = ConfigDict(extra="forbid")

    warehouse_id: int = Field(..., gt=0)
    manifest_id: UUID | None = None
    source: Literal["MANIFEST", "NO_TICKET"] | None = None
    delivery_note_no: str | None = Field(None, max_length=128)
    arrival_date: date | None = None

    @field_validator("delivery_note_no")
    @classmethod
    def strip_delivery_note(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        return cleaned or None

    @model_validator(mode="after")
    def resolve_source(self):
        if self.manifest_id is not None:
            if self.source not in (None, "MANIFEST"):
                raise ValueError("manifest_id 批次不能标记为 NO_TICKET")
            self.source = "MANIFEST"
        elif self.source != "NO_TICKET":
            raise ValueError("无清单批次必须使用 source=NO_TICKET")
        return self


class UpdateInboundScanPalletRequest(BaseModel):
    """Correct stage 1 scan fields after scanning (B101).

    Only supplied keys change. An explicit ``null`` clears ``tag_suffix``,
    ``physical_bin_id``, ``quality_reason`` or ``note``.
    """

    model_config = ConfigDict(extra="forbid")

    actual_quantity: int | None = Field(None, gt=0)
    quality_status: Literal["QUALIFIED", "UNQUALIFIED"] | None = None
    quality_reason: str | None = Field(None, max_length=500)
    quality_source: str | None = Field(None, max_length=32)
    tag_suffix: str | None = Field(None, max_length=32)
    physical_bin_id: int | None = Field(None, gt=0)
    note: str | None = Field(None, max_length=500)

    @field_validator(
        "quality_reason",
        "quality_source",
        "tag_suffix",
        "note",
    )
    @classmethod
    def strip_optional_scan_text(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        return cleaned or None

    @model_validator(mode="after")
    def require_change(self):
        if not self.model_fields_set:
            raise ValueError("至少提供一个要修改的字段")
        return self


class VoidInboundScanPalletRequest(BaseModel):
    """Void an unposted stage 1 scan pallet (B108)."""

    model_config = ConfigDict(extra="forbid")

    reason: str | None = Field(None, max_length=500)

    @field_validator("reason")
    @classmethod
    def strip_void_reason(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("reason 不能为空")
        return cleaned


class AssignInboundScanPalletRequest(BaseModel):
    """Stage 2 allocation/classification for one scan pallet (B103).

    Only supplied keys change. ``allocation_type`` must be NORMAL, OVER or
    NO_TICKET; NORMAL/OVER require ``ticket_id`` and NO_TICKET clears it.
    """

    model_config = ConfigDict(extra="forbid")

    ticket_id: UUID | None = None
    allocation_type: Literal["NORMAL", "OVER", "NO_TICKET"] | None = None
    quality_status: Literal["QUALIFIED", "UNQUALIFIED"] | None = None
    quality_reason: str | None = Field(None, max_length=500)
    actual_quantity: int | None = Field(None, gt=0)
    physical_bin_id: int | None = Field(None, gt=0)
    note: str | None = Field(None, max_length=500)
    change_reason: str | None = Field(None, max_length=500)

    @field_validator(
        "quality_reason",
        "note",
        "change_reason",
    )
    @classmethod
    def strip_optional_stage2_text(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        return cleaned or None

    @model_validator(mode="after")
    def require_change(self):
        if not self.model_fields_set:
            raise ValueError("至少提供一个要修改的字段")
        if "allocation_type" in self.model_fields_set and self.allocation_type is None:
            raise ValueError("allocation_type 不能为空")
        return self


class ProcessInboundExceptionRequest(BaseModel):
    """Manually process one stage 2 inbound exception (B110/B112).

    The per-exception-type allowlist and all stock/bin/ticket checks are
    enforced by the service layer. ``ticket_id`` is required only for the
    no-ticket claim action.
    """

    model_config = ConfigDict(extra="forbid")

    handling_method: Literal[
        "QUARANTINE",
        "RETURN",
        "SCRAP",
        "CLOSE",
        "RECHECK_QUALIFIED",
        "ACCEPT_OVER",
        "CLAIM_NO_TICKET",
    ]
    note: str
    ticket_id: UUID | None = None

    @model_validator(mode="after")
    def validate_claim_target(self):
        if self.handling_method == "CLAIM_NO_TICKET":
            if self.ticket_id is None:
                raise ValueError("无票认领必须指定目标票货 ticket_id")
        elif self.ticket_id is not None:
            raise ValueError("只有无票认领可以指定目标票货 ticket_id")
        return self

    @field_validator("note")
    @classmethod
    def validate_note(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("note 不能为空")
        if len(cleaned) > 500:
            raise ValueError("note 不能超过 500 个字符")
        return cleaned

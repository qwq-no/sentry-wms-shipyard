"""Manual maintenance of a cargo ticket's inbound pallet plan (B94).

Only the two expected-plan fields change. Stock, receipts, pallet rows and the
ticket status are deliberately untouched; the plan is a receipt hint.
"""

from __future__ import annotations

from typing import Any

from sqlalchemy import text

from constants import (
    ACTION_SHIPYARD_TICKET_PALLET_PLAN_UPDATED,
    SHIPYARD_TICKET_EXPECTED,
    SHIPYARD_TICKET_PARTIAL,
)
from services.audit_service import write_audit_log
from services.shipyard.errors import (
    ShipyardValidationError,
    TicketNotFoundError,
    TicketStateError,
)
from services.shipyard.inventory_query_service import get_ticket
from services.shipyard.tag_suffixes import TagSuffixError, normalize_tag_suffix

PALLET_PLAN_ALLOWED_STATUSES = (SHIPYARD_TICKET_EXPECTED, SHIPYARD_TICKET_PARTIAL)


def _normalize_suffixes(values: list[str]) -> list[str]:
    normalized: list[str] = []
    for value in values:
        try:
            suffix = normalize_tag_suffix(value)
        except TagSuffixError as exc:
            raise ShipyardValidationError(
                "预计托盘后缀格式无效", {"tag_suffix": value}
            ) from exc
        if suffix is None:
            raise ShipyardValidationError(
                "预计托盘后缀不能为空", {"tag_suffix": value}
            )
        normalized.append(suffix)
    if len(set(normalized)) != len(normalized):
        raise ShipyardValidationError(
            "预计托盘后缀存在重复",
            {"expected_tag_suffixes": normalized},
        )
    return normalized


def update_ticket_pallet_plan(
    db,
    *,
    warehouse_id: int,
    ticket_id: str,
    expected_pallet_count: int | None,
    expected_tag_suffixes: list[str],
    updated_by: str,
) -> dict[str, Any]:
    ticket = db.execute(
        text(
            """
            SELECT t.ticket_id, t.ticket_no, t.status,
                   t.expected_pallet_count, t.expected_tag_suffixes,
                   m.warehouse_id
              FROM shipyard_cargo_tickets t
              JOIN shipyard_inbound_lines l ON l.line_id = t.inbound_line_id
              JOIN shipyard_inbound_manifests m
                ON m.manifest_id = l.manifest_id
             WHERE t.ticket_id = :ticket_id
               AND m.warehouse_id = :warehouse_id
             FOR UPDATE OF t
            """
        ),
        {"ticket_id": ticket_id, "warehouse_id": warehouse_id},
    ).fetchone()
    if ticket is None:
        raise TicketNotFoundError("票货不存在")
    if ticket.status not in PALLET_PLAN_ALLOWED_STATUSES:
        raise TicketStateError(
            "当前票货状态不允许维护预计托盘",
            {
                "ticket_id": str(ticket.ticket_id),
                "status": ticket.status,
                "allowed_statuses": list(PALLET_PLAN_ALLOWED_STATUSES),
            },
        )

    normalized = _normalize_suffixes(list(expected_tag_suffixes))
    if expected_pallet_count is not None:
        if expected_pallet_count <= 0:
            raise ShipyardValidationError(
                "预计托盘数必须为正整数",
                {"expected_pallet_count": expected_pallet_count},
            )
        if normalized and len(normalized) != expected_pallet_count:
            raise ShipyardValidationError(
                "托盘后缀数量与预计托盘数不一致",
                {
                    "expected_pallet_count": expected_pallet_count,
                    "suffix_count": len(normalized),
                },
            )

    registered_suffixes = {
        row.tag_suffix
        for row in db.execute(
            text(
                """
                SELECT tag_suffix
                  FROM shipyard_pallet_units
                 WHERE ticket_id = :ticket_id
                """
            ),
            {"ticket_id": ticket_id},
        ).fetchall()
        if row.tag_suffix
    }
    missing_registered = sorted(registered_suffixes - set(normalized))
    if missing_registered:
        raise ShipyardValidationError(
            "预计托盘后缀清单必须包含已登记托盘后缀",
            {
                "ticket_id": str(ticket.ticket_id),
                "missing_tag_suffixes": missing_registered,
                "registered_tag_suffixes": sorted(registered_suffixes),
            },
        )
    registered_pallet_count = int(
        db.execute(
            text(
                """
                SELECT COUNT(*)::int
                  FROM shipyard_pallet_units
                 WHERE ticket_id = :ticket_id
                """
            ),
            {"ticket_id": ticket_id},
        ).scalar_one()
    )
    if (
        expected_pallet_count is not None
        and expected_pallet_count < registered_pallet_count
    ):
        raise ShipyardValidationError(
            "预计托盘数不能小于已登记托盘数",
            {
                "ticket_id": str(ticket.ticket_id),
                "expected_pallet_count": expected_pallet_count,
                "registered_pallet_count": registered_pallet_count,
            },
        )

    old_pallet_count = ticket.expected_pallet_count
    old_suffixes = list(ticket.expected_tag_suffixes or [])
    db.execute(
        text(
            """
            UPDATE shipyard_cargo_tickets
               SET expected_pallet_count = :expected_pallet_count,
                   expected_tag_suffixes = :expected_tag_suffixes,
                   updated_at = NOW()
             WHERE ticket_id = :ticket_id
            """
        ),
        {
            "ticket_id": ticket_id,
            "expected_pallet_count": expected_pallet_count,
            "expected_tag_suffixes": normalized,
        },
    )
    write_audit_log(
        db,
        action_type=ACTION_SHIPYARD_TICKET_PALLET_PLAN_UPDATED,
        entity_type="shipyard_cargo_ticket",
        entity_id=0,
        user_id=updated_by,
        warehouse_id=warehouse_id,
        details={
            "ticket_id": str(ticket.ticket_id),
            "ticket_no": ticket.ticket_no,
            "old_expected_pallet_count": old_pallet_count,
            "old_expected_tag_suffixes": old_suffixes,
            "new_expected_pallet_count": expected_pallet_count,
            "new_expected_tag_suffixes": normalized,
        },
    )
    db.commit()
    payload = get_ticket(db, warehouse_id=warehouse_id, ticket_id=ticket_id)
    if payload is None:  # pragma: no cover - defensive, row was just updated
        raise TicketNotFoundError("票货不存在")
    return {"ticket": payload}

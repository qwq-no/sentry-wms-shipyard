"""Read-only shipyard workbench summary (B99).

The admin workbench shows a handful of headline numbers without issuing one
request per source screen. Every number below is defined here; the route and
the frontend must not re-derive a different meaning:

* ``pending_receiving_tickets`` -- tickets still ``EXPECTED`` or ``PARTIAL``
  under a non-VOID manifest of the warehouse;
* ``pending_outbound_tickets`` -- tickets in ``ALLOCATED`` (allocated to an
  outbound task, not yet confirmed outbound);
* ``shortage_tickets`` -- non-VOID ``EXPECTED``/``PARTIAL`` tickets whose
  ``shortage_status`` is still unfinished (``PENDING_REPORT``, ``REPORTED``,
  ``IN_TRANSIT`` or ``PARTIAL_REPLENISHMENT``);
* ``open_receipt_exceptions`` -- ``OPEN`` receipt exceptions of the warehouse;
* ``quarantined_tickets`` -- tickets in ``QUARANTINED``;
* ``active_reversals`` -- ``ACTIVE`` outbound reversals of the warehouse;
* ``open_exception_total`` -- ``open_receipt_exceptions +
  quarantined_tickets + active_reversals`` (no cross-document dedup);
* ``overdue_receiving_tickets`` -- the same overdue pending-receipt definition
  as :func:`services.shipyard.manifest_service.inbound_arrival_summary`:
  ``EXPECTED``/``PARTIAL`` tickets under a non-VOID manifest whose
  ``expected_arrival_date`` is before the current date.

All counts are scoped to ``warehouse_id`` and exclude VOID inbound manifests.
The endpoint only runs SELECTs; it never writes stock or audit rows.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import text

from constants import (
    SHIPYARD_MANIFEST_VOID,
    SHIPYARD_OUTBOUND_REVERSAL_ACTIVE,
    SHIPYARD_RECEIPT_EXCEPTION_OPEN,
    SHIPYARD_SHORTAGE_IN_TRANSIT,
    SHIPYARD_SHORTAGE_PARTIAL_REPLENISHMENT,
    SHIPYARD_SHORTAGE_PENDING_REPORT,
    SHIPYARD_SHORTAGE_REPORTED,
    SHIPYARD_TICKET_ALLOCATED,
    SHIPYARD_TICKET_EXPECTED,
    SHIPYARD_TICKET_PARTIAL,
    SHIPYARD_TICKET_QUARANTINED,
)
from services.shipyard.errors import WarehouseNotFoundError

_TICKET_SCOPE = """
    FROM shipyard_cargo_tickets t
    JOIN shipyard_inbound_lines l
      ON l.line_id = t.inbound_line_id
    JOIN shipyard_inbound_manifests m
      ON m.manifest_id = l.manifest_id
   WHERE m.warehouse_id = :warehouse_id
     AND m.status <> :void_status
"""


def _ensure_warehouse(db, warehouse_id: int) -> None:
    row = db.execute(
        text(
            """
            SELECT warehouse_id
              FROM warehouses
             WHERE warehouse_id = :warehouse_id
               AND is_active = TRUE
            """
        ),
        {"warehouse_id": warehouse_id},
    ).fetchone()
    if row is None:
        raise WarehouseNotFoundError("仓库不存在或已停用")


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.isoformat()
    return str(value)


def workbench_summary(db, *, warehouse_id: int) -> dict[str, Any]:
    """Return the workbench headline counts for one warehouse (read-only)."""
    _ensure_warehouse(db, warehouse_id)
    base_params = {
        "warehouse_id": warehouse_id,
        "void_status": SHIPYARD_MANIFEST_VOID,
        "expected_status": SHIPYARD_TICKET_EXPECTED,
        "partial_status": SHIPYARD_TICKET_PARTIAL,
        "allocated_status": SHIPYARD_TICKET_ALLOCATED,
        "quarantined_status": SHIPYARD_TICKET_QUARANTINED,
        "shortage_pending_report": SHIPYARD_SHORTAGE_PENDING_REPORT,
        "shortage_reported": SHIPYARD_SHORTAGE_REPORTED,
        "shortage_in_transit": SHIPYARD_SHORTAGE_IN_TRANSIT,
        "shortage_partial": SHIPYARD_SHORTAGE_PARTIAL_REPLENISHMENT,
        "exception_open": SHIPYARD_RECEIPT_EXCEPTION_OPEN,
        "reversal_active": SHIPYARD_OUTBOUND_REVERSAL_ACTIVE,
    }
    row = db.execute(
        text(
            f"""
            SELECT NOW() AS generated_at,
                   (SELECT COUNT(*)
                      {_TICKET_SCOPE}
                       AND t.status IN (:expected_status, :partial_status)
                   ) AS pending_receiving_tickets,
                   (SELECT COUNT(*)
                      {_TICKET_SCOPE}
                       AND t.status = :allocated_status
                   ) AS pending_outbound_tickets,
                   (SELECT COUNT(*)
                      {_TICKET_SCOPE}
                       AND t.status IN (:expected_status, :partial_status)
                       AND t.shortage_status IN (
                           :shortage_pending_report,
                           :shortage_reported,
                           :shortage_in_transit,
                           :shortage_partial
                       )
                   ) AS shortage_tickets,
                   (SELECT COUNT(*)
                      FROM shipyard_receipt_exceptions e
                      JOIN shipyard_inbound_manifests m
                        ON m.manifest_id = e.manifest_id
                     WHERE e.warehouse_id = :warehouse_id
                       AND e.status = :exception_open
                       AND m.status <> :void_status
                   ) AS open_receipt_exceptions,
                   (SELECT COUNT(*)
                      {_TICKET_SCOPE}
                       AND t.status = :quarantined_status
                   ) AS quarantined_tickets,
                   (SELECT COUNT(*)
                      FROM shipyard_outbound_reversals r
                      JOIN shipyard_cargo_tickets t
                        ON t.ticket_id = r.ticket_id
                      JOIN shipyard_inbound_lines l
                        ON l.line_id = t.inbound_line_id
                      JOIN shipyard_inbound_manifests m
                        ON m.manifest_id = l.manifest_id
                     WHERE r.warehouse_id = :warehouse_id
                       AND r.status = :reversal_active
                       AND m.status <> :void_status
                   ) AS active_reversals,
                   (SELECT COUNT(*)
                      {_TICKET_SCOPE}
                       AND t.status IN (:expected_status, :partial_status)
                       AND m.expected_arrival_date < CURRENT_DATE
                   ) AS overdue_receiving_tickets
            """
        ),
        base_params,
    ).fetchone()
    open_receipt_exceptions = int(row.open_receipt_exceptions)
    quarantined_tickets = int(row.quarantined_tickets)
    active_reversals = int(row.active_reversals)
    return {
        "warehouse_id": warehouse_id,
        "generated_at": _iso(row.generated_at),
        "pending_receiving_tickets": int(row.pending_receiving_tickets),
        "pending_outbound_tickets": int(row.pending_outbound_tickets),
        "shortage_tickets": int(row.shortage_tickets),
        "open_receipt_exceptions": open_receipt_exceptions,
        "quarantined_tickets": quarantined_tickets,
        "active_reversals": active_reversals,
        "open_exception_total": (
            open_receipt_exceptions + quarantined_tickets + active_reversals
        ),
        "overdue_receiving_tickets": int(row.overdue_receiving_tickets),
    }

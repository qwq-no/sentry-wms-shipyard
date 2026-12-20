"""Warehouse lookup for a cargo ticket (moved out of the retired receipt service)."""

from __future__ import annotations

from sqlalchemy import text

from services.shipyard.errors import TicketNotFoundError


def _ticket_context(db, ticket_id: str, *, for_update: bool = False):
    # Only a fixed server-side SQL fragment is interpolated; ticket_id remains
    # a bound parameter and never reaches this string.
    lock_clause = "FOR UPDATE OF t" if for_update else ""
    query = f"""
        SELECT t.ticket_id, t.ticket_no, t.inbound_line_id, t.item_id,
               t.declared_quantity, t.received_quantity,
               t.on_hand_quantity, t.expected_pallet_count,
               t.expected_tag_suffixes,
               t.assigned_bin_id, t.location_path_snapshot,
               t.stock_lot_number, t.status, t.shortage_status,
               t.shortage_note,
               l.line_id, l.source_row_no, l.ship_no,
               l.engineering_no, l.production_drawing_no,
               l.declared_quantity AS line_declared_quantity,
               l.drawing_name, l.manufacturer_name, l.material_code, l.item_name,
               l.item_spec, l.unit, l.project_binding_id,
               m.manifest_id, m.manifest_no, m.warehouse_id,
               m.status AS manifest_status,
               b.bin_code, z.zone_code, z.zone_name,
               COALESCE(
                   NULLIF(l.engineering_no, ''),
                   pb.engineering_no,
                   ''
               ) AS expected_engineering_no,
               COALESCE(
                   NULLIF(l.production_drawing_no, ''),
                   pb.production_drawing_no,
                   ''
               ) AS expected_production_drawing_no,
               COALESCE(
                   NULLIF(l.manufacturer_name, ''),
                   pb.manufacturer_name,
                   ''
               ) AS expected_manufacturer_name,
               (
                   SELECT COUNT(*)
                     FROM shipyard_pallet_units p
                    WHERE p.ticket_id = t.ticket_id
               ) AS pallet_count
          FROM shipyard_cargo_tickets t
          JOIN shipyard_inbound_lines l
            ON l.line_id = t.inbound_line_id
          JOIN shipyard_inbound_manifests m
            ON m.manifest_id = l.manifest_id
          JOIN bins b ON b.bin_id = t.assigned_bin_id
          LEFT JOIN zones z ON z.zone_id = b.zone_id
          LEFT JOIN shipyard_project_bindings pb
            ON pb.binding_id = l.project_binding_id
         WHERE t.ticket_id = :ticket_id
         {lock_clause}
    """  # nosec B608
    return db.execute(
        text(query),
        {"ticket_id": ticket_id},
    ).fetchone()


def get_ticket_context(db, ticket_id: str):
    context = _ticket_context(db, ticket_id)
    if context is None:
        raise TicketNotFoundError("票货不存在")
    return context

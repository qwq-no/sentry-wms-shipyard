"""Migration 113 restores the final inbound ticket constraints (B120)."""

import hashlib
import os
import uuid
from pathlib import Path

import psycopg2

MIGRATION_PATH = (
    Path(__file__).resolve().parents[2]
    / "db"
    / "migrations"
    / "113_shipyard_final_inbound_constraints.sql"
)
SCHEMA_PATH = Path(__file__).resolve().parents[2] / "db" / "schema.sql"

EXPECTED_STATUSES = (
    "EXPECTED",
    "PARTIAL",
    "IN_STOCK",
    "ALLOCATED",
    "OUTBOUND",
    "CANCELLED",
    "EXCEPTION",
)


def _apply_migration(connection):
    connection.cursor().execute(MIGRATION_PATH.read_text(encoding="utf-8"))


def _seed_line(cursor, suffix):
    cursor.execute("SELECT bin_id FROM bins ORDER BY bin_id LIMIT 1")
    bin_id = cursor.fetchone()[0]
    manifest_no = f"IN-113-{suffix}-{uuid.uuid4().hex[:10]}"
    cursor.execute(
        """
        INSERT INTO shipyard_inbound_manifests
            (warehouse_id, manifest_no, source_type, source_file_name,
             source_file_sha256, source_template_version, status,
             metadata, created_by)
        VALUES (1, %s, 'EXCEL', 'inbound.xlsx', %s, 'v1',
                'PARSED', '{}'::jsonb, 'tester')
        RETURNING manifest_id
        """,
        (
            manifest_no,
            hashlib.sha256(manifest_no.encode("utf-8")).hexdigest(),
        ),
    )
    manifest_id = cursor.fetchone()[0]
    cursor.execute(
        """
        INSERT INTO shipyard_inbound_lines
            (manifest_id, source_row_no, source_row_hash, ship_no,
             engineering_no, production_drawing_no, manufacturer_name,
             item_name, item_spec, declared_quantity, assigned_bin_id,
             raw_data, status)
        VALUES (%s, %s, %s, 'H1633', 'H1633', '132ME201EM', '上海杰宇',
                '舾装件', '一托', 45, %s, '{}'::jsonb, 'PENDING')
        RETURNING line_id
        """,
        (
            manifest_id,
            suffix,
            hashlib.sha256(f"{manifest_id}:{suffix}".encode("utf-8")).hexdigest(),
            bin_id,
        ),
    )
    return cursor.fetchone()[0], bin_id


def _insert_ticket(cursor, line_id, bin_id, suffix, status="EXPECTED"):
    ticket_id = uuid.uuid4()
    cursor.execute(
        """
        INSERT INTO shipyard_cargo_tickets
            (ticket_id, ticket_no, inbound_line_id, item_id,
             declared_quantity, received_quantity, expected_pallet_count,
             assigned_bin_id, location_path_snapshot, stock_lot_number,
             status, created_by)
        VALUES (%s, %s, %s, 1, 45, 0, 1, %s, 'A / A1', %s, %s, 'tester')
        """,
        (
            str(ticket_id),
            f"TICKET-113-{suffix}-{uuid.uuid4().hex[:8]}",
            line_id,
            bin_id,
            str(ticket_id),
            status,
        ),
    )


def test_migration_113_restores_constraints_and_is_idempotent():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    try:
        _apply_migration(connection)
        _apply_migration(connection)

        cursor = connection.cursor()
        cursor.execute(
            """
            SELECT conname, pg_get_constraintdef(oid)
              FROM pg_constraint
             WHERE conrelid = 'public.shipyard_cargo_tickets'::regclass
               AND conname IN (
                   'uq_shipyard_cargo_ticket_line',
                   'shipyard_cargo_ticket_status',
                   'uq_shipyard_cargo_ticket_line_part'
               )
            """
        )
        constraints = {name: definition for name, definition in cursor.fetchall()}

        assert "uq_shipyard_cargo_ticket_line_part" not in constraints
        assert "uq_shipyard_cargo_ticket_line" in constraints
        assert "UNIQUE (inbound_line_id)" in constraints[
            "uq_shipyard_cargo_ticket_line"
        ]

        status_check = constraints["shipyard_cargo_ticket_status"]
        for status in EXPECTED_STATUSES:
            assert f"'{status}'" in status_check
        assert "QUARANTINED" not in status_check
    finally:
        connection.close()


def test_migration_113_rejects_duplicate_line_and_quarantined_status():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    try:
        _apply_migration(connection)
        connection.autocommit = False
        cursor = connection.cursor()

        line_id, bin_id = _seed_line(cursor, "dup-a")
        _insert_ticket(cursor, line_id, bin_id, "dup-a")
        try:
            _insert_ticket(cursor, line_id, bin_id, "dup-b")
            assert False, "second ticket for one inbound line should violate UNIQUE"
        except psycopg2.errors.UniqueViolation:
            connection.rollback()

        line_id, bin_id = _seed_line(cursor, "quarantine")
        try:
            _insert_ticket(
                cursor, line_id, bin_id, "quarantine", status="QUARANTINED"
            )
            assert False, "QUARANTINED status should violate the narrowed CHECK"
        except psycopg2.errors.CheckViolation:
            connection.rollback()
        finally:
            connection.rollback()
    finally:
        connection.close()


def test_schema_sql_mirrors_migration_113():
    schema = SCHEMA_PATH.read_text(encoding="utf-8")
    assert "CONSTRAINT uq_shipyard_cargo_ticket_line UNIQUE (inbound_line_id)" in schema
    assert "CONSTRAINT shipyard_cargo_ticket_status" in schema
    assert "QUARANTINED" not in schema
    assert "uq_shipyard_cargo_ticket_line_part" not in schema
    for status in EXPECTED_STATUSES:
        assert f"'{status}'" in schema

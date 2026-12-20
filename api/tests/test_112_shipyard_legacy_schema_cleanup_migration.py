"""Migration 112 removes the legacy inbound tables and ticket columns (B117)."""

import os
from pathlib import Path

import psycopg2

MIGRATION_PATH = (
    Path(__file__).resolve().parents[2]
    / "db"
    / "migrations"
    / "112_shipyard_legacy_schema_cleanup.sql"
)
SCHEMA_PATH = Path(__file__).resolve().parents[2] / "db" / "schema.sql"

LEGACY_TABLES = {
    "shipyard_acceptance_sheets",
    "shipyard_receipt_exceptions",
    "shipyard_receipt_exception_lines",
    "shipyard_label_mismatches",
    "shipyard_ticket_splits",
}
LEGACY_COLUMNS = {
    "part_index",
    "split_from_ticket_id",
    "quarantined_at",
    "quarantine_reason",
}
LEGACY_INDEXES = {
    "ix_shipyard_cargo_ticket_quarantine",
    "uq_shipyard_cargo_ticket_line_part",
}
LEGACY_CONSTRAINTS = {
    "uq_shipyard_cargo_ticket_line_part",
    "shipyard_cargo_tickets_split_from_ticket_id_fkey",
    "shipyard_cargo_ticket_quarantine_reason",
}


def _apply_migration(connection):
    connection.cursor().execute(MIGRATION_PATH.read_text(encoding="utf-8"))


def test_migration_112_removes_legacy_schema_and_is_idempotent():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    try:
        _apply_migration(connection)
        _apply_migration(connection)

        cursor = connection.cursor()
        cursor.execute(
            """
            SELECT tablename
              FROM pg_tables
             WHERE schemaname = 'public'
               AND tablename = ANY(%s)
            """,
            (list(LEGACY_TABLES),),
        )
        assert {row[0] for row in cursor.fetchall()} == set()

        cursor.execute(
            """
            SELECT column_name
              FROM information_schema.columns
             WHERE table_schema = 'public'
               AND table_name = 'shipyard_cargo_tickets'
               AND column_name = ANY(%s)
            """,
            (list(LEGACY_COLUMNS),),
        )
        assert {row[0] for row in cursor.fetchall()} == set()

        cursor.execute(
            """
            SELECT indexname
              FROM pg_indexes
             WHERE schemaname = 'public'
               AND indexname = ANY(%s)
            """,
            (list(LEGACY_INDEXES),),
        )
        assert {row[0] for row in cursor.fetchall()} == set()

        cursor.execute(
            """
            SELECT conname
              FROM pg_constraint
             WHERE connamespace = 'public'::regnamespace
               AND conname = ANY(%s)
            """,
            (list(LEGACY_CONSTRAINTS),),
        )
        assert {row[0] for row in cursor.fetchall()} == set()

        # The current inbound tables used by the two-stage flow must remain.
        cursor.execute(
            """
            SELECT tablename
              FROM pg_tables
             WHERE schemaname = 'public'
               AND tablename IN (
                   'shipyard_receipts',
                   'shipyard_inbound_exceptions',
                   'shipyard_receipt_batches',
                   'shipyard_inbound_scan_pallets'
               )
            """
        )
        assert {row[0] for row in cursor.fetchall()} == {
            "shipyard_receipts",
            "shipyard_inbound_exceptions",
            "shipyard_receipt_batches",
            "shipyard_inbound_scan_pallets",
        }
    finally:
        connection.close()


def test_schema_sql_omits_legacy_tables_and_columns():
    schema = SCHEMA_PATH.read_text(encoding="utf-8")
    for name in (
        LEGACY_TABLES
        | LEGACY_COLUMNS
        | LEGACY_INDEXES
        | LEGACY_CONSTRAINTS
    ):
        assert name not in schema
    assert "CREATE TABLE IF NOT EXISTS shipyard_cargo_tickets (" in schema
    assert "CREATE TABLE IF NOT EXISTS shipyard_receipts (" in schema
    assert "CREATE TABLE IF NOT EXISTS shipyard_inbound_exceptions (" in schema
    assert "CREATE TABLE IF NOT EXISTS shipyard_receipt_batches (" in schema

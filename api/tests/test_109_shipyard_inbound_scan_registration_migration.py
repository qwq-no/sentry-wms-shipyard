"""Migration 109 adds inbound stage 1 receipt batches and scan pallets (B101)."""

import os
from pathlib import Path

import psycopg2

MIGRATION_PATH = (
    Path(__file__).resolve().parents[2]
    / "db"
    / "migrations"
    / "109_shipyard_inbound_scan_registration.sql"
)
SCHEMA_PATH = Path(__file__).resolve().parents[2] / "db" / "schema.sql"


def _apply_migration(connection):
    connection.cursor().execute(MIGRATION_PATH.read_text(encoding="utf-8"))


def test_scan_registration_schema_is_added_and_idempotent():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    try:
        _apply_migration(connection)
        _apply_migration(connection)

        cursor = connection.cursor()
        cursor.execute(
            """
            SELECT table_name, column_name, data_type, is_nullable
              FROM information_schema.columns
             WHERE table_schema = 'public'
               AND table_name IN (
                   'shipyard_receipt_batches',
                   'shipyard_inbound_scan_pallets'
               )
             ORDER BY table_name, ordinal_position
            """
        )
        columns = {
            (row[0], row[1]): (row[2], row[3]) for row in cursor.fetchall()
        }
        assert ("shipyard_receipt_batches", "batch_id") in columns
        assert ("shipyard_receipt_batches", "manifest_id") in columns
        assert columns[("shipyard_receipt_batches", "manifest_id")][1] == "YES"
        assert ("shipyard_inbound_scan_pallets", "tag_suffix") in columns
        assert (
            columns[("shipyard_inbound_scan_pallets", "actual_quantity")][1]
            == "NO"
        )
        assert (
            columns[("shipyard_inbound_scan_pallets", "photo_id")][1] == "NO"
        )
        assert (
            columns[("shipyard_inbound_scan_pallets", "status")][1] == "NO"
        )
        assert (
            columns[("shipyard_inbound_scan_pallets", "tag_suffix")][1]
            == "YES"
        )

        cursor.execute(
            """
            SELECT is_nullable
              FROM information_schema.columns
             WHERE table_schema = 'public'
               AND table_name = 'shipyard_label_recognitions'
               AND column_name = 'ticket_id'
            """
        )
        assert cursor.fetchone()[0] == "YES"

        cursor.execute(
            """
            SELECT is_nullable
              FROM information_schema.columns
             WHERE table_schema = 'public'
               AND table_name = 'shipyard_photos'
               AND column_name = 'receipt_batch_id'
            """
        )
        assert cursor.fetchone()[0] == "YES"

        cursor.execute(
            """
            SELECT pg_get_constraintdef(oid)
              FROM pg_constraint
             WHERE conrelid = 'shipyard_photos'::regclass
               AND conname = 'shipyard_photo_anchor'
            """
        )
        anchor = cursor.fetchone()[0]
        assert "receipt_batch_id" in anchor
        assert "ticket_id" in anchor
        assert "outbound_order_id" in anchor
    finally:
        connection.close()


def test_schema_sql_mirrors_migration_109():
    schema = SCHEMA_PATH.read_text(encoding="utf-8")
    assert "-- mig 109: inbound stage 1 scan batches" in schema
    assert "CREATE TABLE IF NOT EXISTS shipyard_receipt_batches (" in schema
    assert "CREATE TABLE IF NOT EXISTS shipyard_inbound_scan_pallets (" in schema
    assert "ALTER TABLE shipyard_label_recognitions\n    ALTER COLUMN ticket_id DROP NOT NULL;" in schema
    assert "ADD COLUMN IF NOT EXISTS receipt_batch_id UUID" in schema
    assert "shipyard_photos_receipt_batch_immutable" in schema

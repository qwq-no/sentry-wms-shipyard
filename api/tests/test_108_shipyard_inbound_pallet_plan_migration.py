"""Migration 108 adds optional inbound pallet plan fields (B94)."""

import os
from pathlib import Path

import psycopg2

MIGRATION_PATH = (
    Path(__file__).resolve().parents[2]
    / "db"
    / "migrations"
    / "108_shipyard_inbound_pallet_plan.sql"
)
SCHEMA_PATH = Path(__file__).resolve().parents[2] / "db" / "schema.sql"


def _apply_migration(connection):
    connection.cursor().execute(MIGRATION_PATH.read_text(encoding="utf-8"))


def test_inbound_pallet_plan_columns_are_added_and_idempotent():
    connection = psycopg2.connect(os.environ["DATABASE_URL"])
    connection.autocommit = True
    try:
        # Both runs must succeed: re-applying the migration is a no-op.
        _apply_migration(connection)
        _apply_migration(connection)

        cursor = connection.cursor()
        cursor.execute(
            """
            SELECT table_name, column_name, data_type, is_nullable, column_default
              FROM information_schema.columns
             WHERE table_schema = 'public'
               AND (
                   (table_name = 'shipyard_inbound_lines'
                    AND column_name IN (
                        'expected_pallet_count', 'expected_tag_suffixes'
                    ))
                   OR (table_name = 'shipyard_cargo_tickets'
                       AND column_name = 'expected_tag_suffixes')
               )
             ORDER BY table_name, column_name
            """
        )
        columns = {
            (row[0], row[1]): (row[2], row[3], row[4])
            for row in cursor.fetchall()
        }
        assert set(columns) == {
            ("shipyard_inbound_lines", "expected_pallet_count"),
            ("shipyard_inbound_lines", "expected_tag_suffixes"),
            ("shipyard_cargo_tickets", "expected_tag_suffixes"),
        }
        assert columns[("shipyard_inbound_lines", "expected_pallet_count")][:2] == (
            "integer",
            "YES",
        )
        for key in (
            ("shipyard_inbound_lines", "expected_tag_suffixes"),
            ("shipyard_cargo_tickets", "expected_tag_suffixes"),
        ):
            data_type, nullable, default = columns[key]
            assert (data_type, nullable) == ("ARRAY", "NO")
            assert "{}" in default
    finally:
        connection.close()


def test_schema_sql_mirrors_migration_108():
    schema = SCHEMA_PATH.read_text(encoding="utf-8")
    assert "-- mig 108: optional inbound pallet plan" in schema
    assert "expected_tag_suffixes   TEXT[] NOT NULL DEFAULT '{}'" in schema
    assert "expected_pallet_count   INT,\n    expected_tag_suffixes" in schema

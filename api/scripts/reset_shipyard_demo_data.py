#!/usr/bin/env python3
"""Clear the shipyard demo/business data in a development database (B120).

Only the 30 shipyard business tables are truncated.  Base data, the two
shipyard configuration tables, users/permissions, audit_log and all sequences
are preserved.  The script never runs automatically and refuses databases
other than ``sentry`` / ``sentry_test``.
"""

from __future__ import annotations

import argparse
import os
import sys

import psycopg2

ALLOWED_DATABASES = {"sentry", "sentry_test"}

TABLES = (
    "shipyard_photos",
    "shipyard_outbound_exception_pallets",
    "shipyard_outbound_confirmation_pallets",
    "shipyard_outbound_confirmations",
    "shipyard_outbound_loading_confirmations",
    "shipyard_outbound_handovers",
    "shipyard_outbound_returns",
    "shipyard_outbound_reversals",
    "shipyard_outbound_tasks",
    "shipyard_outbound_order_lines",
    "shipyard_outbound_orders",
    "shipyard_outbound_manifest_changes",
    "shipyard_outbound_manifest_files",
    "shipyard_outbound_manifest_lines",
    "shipyard_outbound_manifests",
    "shipyard_inbound_exceptions",
    "shipyard_receipt_pallets",
    "shipyard_receipts",
    "shipyard_inbound_scan_pallets",
    "shipyard_label_recognitions",
    "shipyard_pallet_units",
    "shipyard_ticket_moves",
    "shipyard_count_lines",
    "shipyard_count_sessions",
    "shipyard_stock_ledger",
    "shipyard_cargo_tickets",
    "shipyard_inbound_lines",
    "shipyard_manifest_files",
    "shipyard_inbound_manifests",
    "shipyard_receipt_batches",
)


def _parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "TRUNCATE the 30 shipyard business tables in sentry/sentry_test. "
            "Use --dry-run to print counts without changing anything."
        )
    )
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument(
        "--dry-run",
        action="store_true",
        help="print before counts only; do not truncate",
    )
    mode.add_argument(
        "--confirm",
        action="store_true",
        help="actually truncate the business tables",
    )
    return parser.parse_args(argv)


def _counts(cursor) -> dict[str, int]:
    counts = {}
    for table in TABLES:
        cursor.execute(f"SELECT COUNT(*) FROM {table}")
        counts[table] = cursor.fetchone()[0]
    return counts


def _print_counts(title: str, counts: dict[str, int]) -> None:
    print(title)
    for table in TABLES:
        print(f"  {table}: {counts[table]}")


def main(argv: list[str] | None = None) -> int:
    args = _parse_args(sys.argv[1:] if argv is None else argv)

    database_url = os.getenv("DATABASE_URL")
    if not database_url:
        print("DATABASE_URL is required", file=sys.stderr)
        return 2
    if os.getenv("FLASK_ENV", "").lower() == "production":
        print("Refusing to reset shipyard data in production", file=sys.stderr)
        return 2

    connection = psycopg2.connect(database_url)
    try:
        cursor = connection.cursor()
        cursor.execute("SELECT current_database()")
        database_name = cursor.fetchone()[0]
        if database_name not in ALLOWED_DATABASES:
            print(
                "Refusing to reset database "
                f"{database_name!r}; only {sorted(ALLOWED_DATABASES)} are allowed",
                file=sys.stderr,
            )
            connection.rollback()
            return 2

        before = _counts(cursor)
        mode = "dry-run" if args.dry_run else "confirm"
        print(f"database={database_name} mode={mode} tables={len(TABLES)}")

        if args.dry_run:
            _print_counts("Before (dry-run, no changes):", before)
            connection.rollback()
            return 0

        # One statement, no CASCADE and no RESTART IDENTITY, inside the
        # current transaction.  The append-only photo guard is not disabled.
        cursor.execute("TRUNCATE TABLE " + ", ".join(TABLES))
        after = _counts(cursor)
        connection.commit()

        _print_counts("Before:", before)
        _print_counts("After:", after)
        print(f"Truncated {len(TABLES)} shipyard business tables.")
        return 0
    except Exception:
        connection.rollback()
        raise
    finally:
        connection.close()


if __name__ == "__main__":
    raise SystemExit(main())

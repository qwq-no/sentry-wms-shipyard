-- 112: retire the legacy inbound tables and ticket columns (B117).
--
-- B114 removed the legacy handlers and B116 removed the admin entry points, so
-- the old acceptance sheets, receipt exceptions, label mismatches and ticket
-- splits no longer have any application readers or writers.  This migration
-- deletes only that retired schema; existing business rows in current tables
-- are untouched.  The old ticket split columns are dropped without merging or
-- rewriting historical parent/child tickets.  Restoring the one-ticket-per-line
-- unique constraint and closing the QUARANTINED status check is intentionally
-- deferred to migration 113 after B118 clears the old business data.
--
-- Re-running this migration must be safe (IF EXISTS everywhere).
--
-- Legacy tables in FK order: exception lines first, then their headers.  The
-- remaining three tables have no dependants of their own.

SET lock_timeout = '5s';
SET statement_timeout = '120s';

BEGIN;

DROP TABLE IF EXISTS shipyard_receipt_exception_lines;
DROP TABLE IF EXISTS shipyard_receipt_exceptions;
DROP TABLE IF EXISTS shipyard_ticket_splits;
DROP TABLE IF EXISTS shipyard_acceptance_sheets;
DROP TABLE IF EXISTS shipyard_label_mismatches;

-- Columns and indexes that only served ticket splitting / quarantine tickets.
DROP INDEX IF EXISTS ix_shipyard_cargo_ticket_quarantine;

ALTER TABLE shipyard_cargo_tickets
    DROP CONSTRAINT IF EXISTS uq_shipyard_cargo_ticket_line_part;
ALTER TABLE shipyard_cargo_tickets
    DROP CONSTRAINT IF EXISTS shipyard_cargo_tickets_split_from_ticket_id_fkey;
ALTER TABLE shipyard_cargo_tickets
    DROP CONSTRAINT IF EXISTS shipyard_cargo_ticket_quarantine_reason;

ALTER TABLE shipyard_cargo_tickets
    DROP COLUMN IF EXISTS part_index,
    DROP COLUMN IF EXISTS split_from_ticket_id,
    DROP COLUMN IF EXISTS quarantined_at,
    DROP COLUMN IF EXISTS quarantine_reason;

COMMIT;

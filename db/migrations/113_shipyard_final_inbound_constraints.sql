-- 113: restore one ticket per inbound line and close the QUARANTINED status
-- (B120).
--
-- This migration is run only after the old shipyard business data has been
-- cleared by api/scripts/reset_shipyard_demo_data.py.  It intentionally does
-- not delete or merge business rows: duplicate inbound_line_id values or a
-- ticket still in QUARANTINED make the constraint change fail so the operator
-- must decide what to do with the data.
--
-- Re-running this migration must be safe.  The unique constraint is added
-- only when absent; the status check is always rebuilt with the final value
-- set.  FAILURE of either change rolls the whole transaction back.

SET lock_timeout = '5s';
SET statement_timeout = '120s';

BEGIN;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM pg_constraint
         WHERE conname = 'uq_shipyard_cargo_ticket_line'
           AND conrelid = 'shipyard_cargo_tickets'::regclass
    ) THEN
        ALTER TABLE shipyard_cargo_tickets
            ADD CONSTRAINT uq_shipyard_cargo_ticket_line
            UNIQUE (inbound_line_id);
    END IF;
END $$;

ALTER TABLE shipyard_cargo_tickets
    DROP CONSTRAINT IF EXISTS shipyard_cargo_ticket_status;

ALTER TABLE shipyard_cargo_tickets
    ADD CONSTRAINT shipyard_cargo_ticket_status
    CHECK (status IN (
        'EXPECTED', 'PARTIAL', 'IN_STOCK', 'ALLOCATED', 'OUTBOUND',
        'CANCELLED', 'EXCEPTION'
    ));

COMMIT;

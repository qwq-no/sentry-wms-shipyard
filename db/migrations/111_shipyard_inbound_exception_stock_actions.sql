-- 111: allow explicit inbound exception stock actions to increase received
-- quantity beyond declared (B112).
--
-- Only the new explicit exception handling actions (ACCEPT_OVER, RECHECK and
-- CLAIM_NO_TICKET) may create an over-received ticket. Ordinary receipt and
-- batch finalization still reject overages in the service layer. Re-running is
-- safe.

SET lock_timeout = '5s';
SET statement_timeout = '120s';

BEGIN;

ALTER TABLE shipyard_cargo_tickets
    DROP CONSTRAINT IF EXISTS shipyard_cargo_ticket_received_not_over_declared;

COMMIT;

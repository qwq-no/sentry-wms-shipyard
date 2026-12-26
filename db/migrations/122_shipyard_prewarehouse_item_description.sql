-- 122: preserve pallet description per prewarehouse delivery-detail item row (B157).
--
-- The legacy group column remains a summary only. Existing rows predate the
-- per-row column and can only inherit their own group's single value; new
-- imports write the original value to each item even when one pallet has
-- several descriptions. A null row value for a new mixed group is intentional
-- and is not guessed here because such a group's summary is NULL.
--
-- Re-running is safe: the column addition and conditional backfill are idempotent.

SET lock_timeout = '5s';
SET statement_timeout = '120s';

BEGIN;

ALTER TABLE shipyard_prewarehouse_items
    ADD COLUMN IF NOT EXISTS pallet_description VARCHAR(500);

COMMENT ON COLUMN shipyard_prewarehouse_items.pallet_description
    IS '逐行保留的交货明细托盘描述（B157）；旧行仅从同组单值回填，不覆盖已存行值';

UPDATE shipyard_prewarehouse_items i
   SET pallet_description = g.pallet_description
  FROM shipyard_prewarehouse_pallet_groups g
 WHERE i.group_id = g.group_id
   AND i.pallet_description IS NULL
   AND g.pallet_description IS NOT NULL
   AND NOT EXISTS (
       SELECT 1
         FROM shipyard_prewarehouse_items conflicting
        WHERE conflicting.group_id = i.group_id
          AND conflicting.pallet_description IS NOT NULL
          AND conflicting.pallet_description <> g.pallet_description
   );

COMMIT;

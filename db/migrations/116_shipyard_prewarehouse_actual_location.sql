-- 116: actual storage location for prewarehouse receipt headers (B134).
--
-- The actual location is entered with the actual receipt. It is deliberately
-- nullable for B133 receipts created before this migration; no value is
-- guessed or backfilled. A location is not a master-data key and multiple
-- pallet groups may share it, so its index is not unique. Re-running this
-- migration is safe.

SET lock_timeout = '5s';
SET statement_timeout = '120s';

BEGIN;

ALTER TABLE shipyard_prewarehouse_receipts
    ADD COLUMN IF NOT EXISTS actual_storage_location VARCHAR(255);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM pg_constraint
         WHERE conname = 'ck_shipyard_prewarehouse_receipt_actual_location'
           AND conrelid = 'shipyard_prewarehouse_receipts'::regclass
    ) THEN
        ALTER TABLE shipyard_prewarehouse_receipts
            ADD CONSTRAINT ck_shipyard_prewarehouse_receipt_actual_location
            CHECK (
                actual_storage_location IS NULL
                OR btrim(actual_storage_location) <> ''
            );
    END IF;
END
$$;

CREATE INDEX IF NOT EXISTS ix_shipyard_prewarehouse_receipt_actual_location
    ON shipyard_prewarehouse_receipts
        (warehouse_id, actual_storage_location);

COMMENT ON COLUMN shipyard_prewarehouse_receipts.actual_storage_location
    IS '实收时手录的实际库位（trim 后原值）；旧实收允许 NULL，同库位可放多托';

COMMIT;

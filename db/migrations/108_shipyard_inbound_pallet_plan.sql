-- 108: inbound pallet plan fields (入库预计托盘数与后缀清单, B94).
--
-- The inbound manifest template may carry an expected pallet count and a
-- suffix list. They are optional: historical rows and templates without the
-- columns keep NULL / an empty array. The values are copied to cargo tickets
-- when a manifest is confirmed so receipt validation can check the plan.
--
-- Schema changes:
--
--   1. shipyard_inbound_lines.expected_pallet_count INT NULL;
--   2. shipyard_inbound_lines.expected_tag_suffixes TEXT[] NOT NULL DEFAULT '{}';
--   3. shipyard_cargo_tickets.expected_tag_suffixes TEXT[] NOT NULL DEFAULT '{}'
--      (expected_pallet_count already exists).
--
-- No existing data is rewritten. Re-running must be safe (IF NOT EXISTS).

SET lock_timeout = '5s';
SET statement_timeout = '120s';

BEGIN;

ALTER TABLE shipyard_inbound_lines
    ADD COLUMN IF NOT EXISTS expected_pallet_count INTEGER,
    ADD COLUMN IF NOT EXISTS expected_tag_suffixes TEXT[] NOT NULL DEFAULT '{}';

ALTER TABLE shipyard_cargo_tickets
    ADD COLUMN IF NOT EXISTS expected_tag_suffixes TEXT[] NOT NULL DEFAULT '{}';

COMMENT ON COLUMN shipyard_inbound_lines.expected_pallet_count IS
    'B94：入库清单行预计托盘数；未提供时为 NULL';
COMMENT ON COLUMN shipyard_inbound_lines.expected_tag_suffixes IS
    'B94：入库清单行预计托盘后缀清单；未提供时为空数组';
COMMENT ON COLUMN shipyard_cargo_tickets.expected_tag_suffixes IS
    'B94：票货预计托盘后缀清单；清单确认时从行复制，未提供时为空数组';

COMMIT;

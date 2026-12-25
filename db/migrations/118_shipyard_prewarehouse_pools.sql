-- 118: pending same-name pools for pallet-less prewarehouse delivery rows (B146).
--
-- A pool is keyed by warehouse + ship + item name + specification. The
-- specification is the trimmed original pallet description; an empty
-- description is its own non-NULL bucket. Pool lines retain one source row
-- and never fabricate a pallet number, actual quantity or stock state.
--
-- Re-running is safe: tables and indexes use IF NOT EXISTS, added columns
-- use IF NOT EXISTS and the new count constraint is guarded by catalog checks.

SET lock_timeout = '5s';
SET statement_timeout = '120s';

BEGIN;

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_pools (
    pool_id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    warehouse_id        INT NOT NULL REFERENCES warehouses(warehouse_id)
                            ON DELETE RESTRICT,
    ship_no             VARCHAR(255) NOT NULL,
    item_name           VARCHAR(500) NOT NULL,
    specification       VARCHAR(500) NOT NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_shipyard_prewarehouse_pool_key
        UNIQUE (warehouse_id, ship_no, item_name, specification),
    CONSTRAINT ck_shipyard_prewarehouse_pool_keys
        CHECK (btrim(ship_no) <> '' AND btrim(item_name) <> ''),
    CONSTRAINT ck_shipyard_prewarehouse_pool_specification
        CHECK (specification = btrim(specification))
);

CREATE INDEX IF NOT EXISTS ix_shipyard_prewarehouse_pool_warehouse_sort
    ON shipyard_prewarehouse_pools
        (warehouse_id, ship_no, item_name, specification, pool_id);

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_pool_lines (
    line_id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    pool_id             UUID NOT NULL
                            REFERENCES shipyard_prewarehouse_pools(pool_id)
                            ON DELETE RESTRICT,
    import_id           UUID NOT NULL
                            REFERENCES shipyard_prewarehouse_imports(import_id)
                            ON DELETE RESTRICT,
    source_row_no       INTEGER NOT NULL,
    drawing_no          VARCHAR(255),
    unit                VARCHAR(64),
    weight_kg           NUMERIC(18, 4),
    listed_quantity     NUMERIC(18, 4) NOT NULL,
    delivery_note_no    VARCHAR(128),
    po_no               VARCHAR(128),
    po_line_no          VARCHAR(64),
    change_order_no     VARCHAR(128),
    supplier            VARCHAR(255),
    receipt_date        DATE,
    storage_location    VARCHAR(255),
    remark              TEXT,
    raw_data            JSONB NOT NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_shipyard_prewarehouse_pool_line_source
        UNIQUE (import_id, source_row_no),
    CONSTRAINT ck_shipyard_prewarehouse_pool_line_row
        CHECK (source_row_no > 0),
    CONSTRAINT ck_shipyard_prewarehouse_pool_line_listed
        CHECK (listed_quantity > 0),
    CONSTRAINT ck_shipyard_prewarehouse_pool_line_weight
        CHECK (weight_kg IS NULL OR weight_kg >= 0),
    CONSTRAINT ck_shipyard_prewarehouse_pool_line_raw_object
        CHECK (jsonb_typeof(raw_data) = 'object')
);

CREATE INDEX IF NOT EXISTS ix_shipyard_prewarehouse_pool_line_pool
    ON shipyard_prewarehouse_pool_lines (pool_id, source_row_no, line_id);

CREATE INDEX IF NOT EXISTS ix_shipyard_prewarehouse_pool_line_import
    ON shipyard_prewarehouse_pool_lines (import_id);

ALTER TABLE shipyard_prewarehouse_imports
    ADD COLUMN IF NOT EXISTS pool_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE shipyard_prewarehouse_imports
    ADD COLUMN IF NOT EXISTS pool_line_count INTEGER NOT NULL DEFAULT 0;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM pg_constraint
         WHERE conname = 'ck_shipyard_prewarehouse_import_pool_counts'
           AND conrelid = 'shipyard_prewarehouse_imports'::regclass
    ) THEN
        ALTER TABLE shipyard_prewarehouse_imports
            ADD CONSTRAINT ck_shipyard_prewarehouse_import_pool_counts
            CHECK (pool_count >= 0 AND pool_line_count >= 0);
    END IF;
END
$$;

COMMENT ON COLUMN shipyard_prewarehouse_imports.pool_count
    IS '本文件命中的同名货池去重数；历史导入保持 0';
COMMENT ON COLUMN shipyard_prewarehouse_imports.pool_line_count
    IS '本文件写入同名货池的来源行数；历史导入保持 0';
COMMENT ON COLUMN shipyard_prewarehouse_pools.specification
    IS '原始托盘描述 trim 后的同名货池规格；空字符串是独立空规格桶';

COMMIT;

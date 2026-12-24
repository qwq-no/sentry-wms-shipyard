-- 114: prewarehouse v1 core for pallet-based delivery-detail imports (B130).
--
-- This domain is intentionally separate from the legacy shipyard_* inbound
-- tables. A delivery detail only creates pallet groups and their material
-- lines. It never writes ticket, pallet-unit, stock-ledger, actual-receipt or
-- outbound rows.
--
-- Listed quantity is only the delivery-list quantity. Actual quantity is
-- deliberately nullable and has no default. Inventory is a generated column
-- (`actual_quantity - outbound_quantity`), so a missing actual quantity always
-- yields a missing inventory quantity instead of borrowing the listed amount.
--
-- Re-running is safe: tables/indexes use IF NOT EXISTS. No existing table or
-- row is touched.

SET lock_timeout = '5s';
SET statement_timeout = '120s';

BEGIN;

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_imports (
    import_id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    warehouse_id               INT NOT NULL REFERENCES warehouses(warehouse_id)
                                   ON DELETE RESTRICT,
    source_file_name           VARCHAR(255) NOT NULL,
    source_file_sha256         VARCHAR(64) NOT NULL,
    source_file_size           INTEGER NOT NULL,
    source_file_bytes          BYTEA NOT NULL,
    source_sheet_name          VARCHAR(255) NOT NULL,
    header_row_no              INTEGER NOT NULL,
    accepted_row_count         INTEGER NOT NULL DEFAULT 0,
    pallet_group_count         INTEGER NOT NULL DEFAULT 0,
    item_count                 INTEGER NOT NULL DEFAULT 0,
    skipped_no_pallet_count    INTEGER NOT NULL DEFAULT 0,
    skipped_no_pallet_rows     JSONB NOT NULL DEFAULT '[]'::jsonb,
    imported_by                VARCHAR(100) NOT NULL,
    imported_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_shipyard_prewarehouse_import_file
        UNIQUE (warehouse_id, source_file_sha256),
    CONSTRAINT ck_shipyard_prewarehouse_import_sha256
        CHECK (source_file_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT ck_shipyard_prewarehouse_import_size
        CHECK (source_file_size > 0),
    CONSTRAINT ck_shipyard_prewarehouse_import_header_row
        CHECK (header_row_no > 0),
    CONSTRAINT ck_shipyard_prewarehouse_import_counts
        CHECK (
            accepted_row_count >= 0
            AND pallet_group_count >= 0
            AND item_count >= 0
            AND skipped_no_pallet_count >= 0
        ),
    CONSTRAINT ck_shipyard_prewarehouse_import_skipped_shape
        CHECK (jsonb_typeof(skipped_no_pallet_rows) = 'array'),
    CONSTRAINT ck_shipyard_prewarehouse_import_names
        CHECK (
            btrim(source_file_name) <> ''
            AND btrim(source_sheet_name) <> ''
            AND btrim(imported_by) <> ''
        )
);

CREATE INDEX IF NOT EXISTS ix_shipyard_prewarehouse_import_warehouse
    ON shipyard_prewarehouse_imports (warehouse_id, imported_at DESC);

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_pallet_groups (
    group_id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    import_id           UUID NOT NULL REFERENCES shipyard_prewarehouse_imports(import_id)
                             ON DELETE RESTRICT,
    warehouse_id        INT NOT NULL REFERENCES warehouses(warehouse_id)
                             ON DELETE RESTRICT,
    ship_no             VARCHAR(255) NOT NULL,
    pallet_no           VARCHAR(128) NOT NULL,
    pallet_description  VARCHAR(500),
    storage_location    VARCHAR(255),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_shipyard_prewarehouse_group_pallet
        UNIQUE (warehouse_id, ship_no, pallet_no),
    CONSTRAINT ck_shipyard_prewarehouse_group_keys
        CHECK (btrim(ship_no) <> '' AND btrim(pallet_no) <> '')
);

CREATE INDEX IF NOT EXISTS ix_shipyard_prewarehouse_group_import
    ON shipyard_prewarehouse_pallet_groups (import_id);

CREATE INDEX IF NOT EXISTS ix_shipyard_prewarehouse_group_warehouse
    ON shipyard_prewarehouse_pallet_groups
        (warehouse_id, created_at DESC, group_id);

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_items (
    item_id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    group_id            UUID NOT NULL
                            REFERENCES shipyard_prewarehouse_pallet_groups(group_id)
                            ON DELETE RESTRICT,
    import_id           UUID NOT NULL
                            REFERENCES shipyard_prewarehouse_imports(import_id)
                            ON DELETE RESTRICT,
    source_row_no       INTEGER NOT NULL,
    drawing_no          VARCHAR(255),
    item_name           VARCHAR(500) NOT NULL,
    unit                VARCHAR(64),
    weight_kg           NUMERIC(18, 4),
    listed_quantity     NUMERIC(18, 4) NOT NULL,
    actual_quantity     NUMERIC(18, 4),
    outbound_quantity   NUMERIC(18, 4) NOT NULL DEFAULT 0,
    inventory_quantity  NUMERIC(18, 4)
                            GENERATED ALWAYS AS (actual_quantity - outbound_quantity)
                            STORED,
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
    CONSTRAINT uq_shipyard_prewarehouse_item_source
        UNIQUE (group_id, source_row_no),
    CONSTRAINT ck_shipyard_prewarehouse_item_row
        CHECK (source_row_no > 0),
    CONSTRAINT ck_shipyard_prewarehouse_item_name
        CHECK (btrim(item_name) <> ''),
    CONSTRAINT ck_shipyard_prewarehouse_item_listed
        CHECK (listed_quantity > 0),
    CONSTRAINT ck_shipyard_prewarehouse_item_weight
        CHECK (weight_kg IS NULL OR weight_kg >= 0),
    CONSTRAINT ck_shipyard_prewarehouse_item_actual
        CHECK (actual_quantity IS NULL OR actual_quantity >= 0),
    CONSTRAINT ck_shipyard_prewarehouse_item_outbound
        CHECK (outbound_quantity >= 0),
    CONSTRAINT ck_shipyard_prewarehouse_item_raw_object
        CHECK (jsonb_typeof(raw_data) = 'object')
);

CREATE INDEX IF NOT EXISTS ix_shipyard_prewarehouse_item_group
    ON shipyard_prewarehouse_items (group_id, source_row_no);

CREATE INDEX IF NOT EXISTS ix_shipyard_prewarehouse_item_import
    ON shipyard_prewarehouse_items (import_id);

COMMENT ON COLUMN shipyard_prewarehouse_items.listed_quantity
    IS '厂家交货明细「到货数量」原文数值；只记清单数量，不代表实收';
COMMENT ON COLUMN shipyard_prewarehouse_items.actual_quantity
    IS '现场实收数量；B130 无写入入口，保持 NULL';
COMMENT ON COLUMN shipyard_prewarehouse_items.outbound_quantity
    IS '累计出库数量；B130 无出库扣减入口，初始为 0';
COMMENT ON COLUMN shipyard_prewarehouse_items.inventory_quantity
    IS '库存 = 实收数量 - 累计出库；实收为空时自动为空';

COMMIT;

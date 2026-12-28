-- 131: prewarehouse outbound origin and daily-need links (B197).
--
-- Existing outbound orders have no reliable source evidence, so all existing
-- rows are backfilled as PICKUP. New DAILY_DELIVERY orders can link one or many
-- APPROVED daily needs at creation time; one need belongs to at most one order.
-- No daily need content, existing outbound content, stock or legacy table is
-- changed. Re-running is safe: columns/constraints/tables/indexes are added
-- only when missing and every new object name is unique.

SET lock_timeout = '5s';
SET statement_timeout = '120s';

BEGIN;

ALTER TABLE shipyard_prewarehouse_outbound_orders
    ADD COLUMN IF NOT EXISTS origin_type VARCHAR(20) NOT NULL DEFAULT 'PICKUP';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM pg_constraint
         WHERE conname = 'ck_spwout_order_origin_type'
           AND conrelid = 'shipyard_prewarehouse_outbound_orders'::regclass
    ) THEN
        ALTER TABLE shipyard_prewarehouse_outbound_orders
            ADD CONSTRAINT ck_spwout_order_origin_type
            CHECK (origin_type IN ('PICKUP', 'DAILY_DELIVERY'));
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS ix_spwout_order_warehouse_origin_page
    ON shipyard_prewarehouse_outbound_orders
        (warehouse_id, origin_type, created_at DESC, order_id DESC);

-- Composite same-warehouse foreign keys need a matching unique key on the
-- daily-needs side. The existing primary key remains unchanged.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM pg_constraint
         WHERE conname = 'uq_spwdn_need_scope'
           AND conrelid = 'shipyard_prewarehouse_daily_needs'::regclass
    ) THEN
        ALTER TABLE shipyard_prewarehouse_daily_needs
            ADD CONSTRAINT uq_spwdn_need_scope UNIQUE (need_id, warehouse_id);
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_daily_need_outbound_links (
    need_id      UUID NOT NULL,
    order_id     UUID NOT NULL,
    warehouse_id INT NOT NULL REFERENCES warehouses(warehouse_id)
                     ON DELETE RESTRICT,
    created_by   VARCHAR(100) NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT pk_spwdn_outbound_link PRIMARY KEY (need_id),
    CONSTRAINT fk_spwdn_outbound_link_need_scope
        FOREIGN KEY (need_id, warehouse_id)
        REFERENCES shipyard_prewarehouse_daily_needs (need_id, warehouse_id)
        ON DELETE RESTRICT,
    CONSTRAINT fk_spwdn_outbound_link_order_scope
        FOREIGN KEY (order_id, warehouse_id)
        REFERENCES shipyard_prewarehouse_outbound_orders (order_id, warehouse_id)
        ON DELETE RESTRICT,
    CONSTRAINT ck_spwdn_outbound_link_creator
        CHECK (btrim(created_by) <> '')
);

CREATE INDEX IF NOT EXISTS ix_spwdn_outbound_link_order
    ON shipyard_prewarehouse_daily_need_outbound_links (order_id, warehouse_id);

CREATE INDEX IF NOT EXISTS ix_spwdn_outbound_link_warehouse_created
    ON shipyard_prewarehouse_daily_need_outbound_links
        (warehouse_id, created_at DESC, need_id DESC);

COMMENT ON COLUMN shipyard_prewarehouse_outbound_orders.origin_type
    IS 'B197 出库来源：PICKUP 别人来拉（含全部历史行），DAILY_DELIVERY 日需送货';
COMMENT ON TABLE shipyard_prewarehouse_daily_need_outbound_links
    IS 'B197 日需与出库单创建时关联：一单可多需，一需最多一单，两端复合 FK 同仓';
COMMENT ON COLUMN shipyard_prewarehouse_daily_need_outbound_links.created_by
    IS '创建关联（即创建出库单）的登录用户名，只读';

COMMIT;

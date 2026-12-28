-- 133: prewarehouse pre-signoff whole-order withdrawal and source locations (B212).
--
-- Confirming an outbound allocation snapshots the object's current effective
-- actual location. A withdrawal appends one header per order and one item per
-- original allocation; it never rewrites allocations, confirmations, orders,
-- lines, loading or logistics facts. Re-running is safe: every new object has a
-- unique name and is created only when absent.

SET lock_timeout = '5s';
SET statement_timeout = '120s';

BEGIN;

CREATE OR REPLACE FUNCTION shipyard_prewarehouse_source_locations_valid(value jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
    SELECT value IS NULL OR (
        jsonb_typeof(value) = 'array'
        AND NOT EXISTS (
            SELECT 1
              FROM jsonb_array_elements(value) AS element
             WHERE jsonb_typeof(element) <> 'string'
        )
        AND NOT EXISTS (
            SELECT 1
              FROM jsonb_array_elements_text(value) AS location
             WHERE location <> btrim(location)
                OR char_length(location) NOT BETWEEN 1 AND 255
        )
        AND jsonb_array_length(value) = (
            SELECT COUNT(DISTINCT location)
              FROM jsonb_array_elements_text(value) AS location
        )
    );
$$;

ALTER TABLE shipyard_prewarehouse_outbound_allocations
    ADD COLUMN IF NOT EXISTS source_locations JSONB;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM pg_constraint
         WHERE conname = 'ck_spwout_alloc_source_locations'
           AND conrelid = 'shipyard_prewarehouse_outbound_allocations'::regclass
    ) THEN
        ALTER TABLE shipyard_prewarehouse_outbound_allocations
            ADD CONSTRAINT ck_spwout_alloc_source_locations
            CHECK (shipyard_prewarehouse_source_locations_valid(source_locations));
    END IF;
END $$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM pg_constraint
         WHERE conname = 'uq_spwout_alloc_scope'
           AND conrelid = 'shipyard_prewarehouse_outbound_allocations'::regclass
    ) THEN
        ALTER TABLE shipyard_prewarehouse_outbound_allocations
            ADD CONSTRAINT uq_spwout_alloc_scope
            UNIQUE (allocation_id, warehouse_id);
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_outbound_withdrawals (
    withdrawal_id          UUID NOT NULL DEFAULT gen_random_uuid(),
    order_id               UUID NOT NULL,
    warehouse_id           INT NOT NULL,
    client_request_id      VARCHAR(255) NOT NULL,
    request_fingerprint    CHAR(64) NOT NULL,
    reason                 VARCHAR(500) NOT NULL,
    withdrawn_by           VARCHAR(100) NOT NULL,
    withdrawn_at           TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    released_daily_need_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
    CONSTRAINT pk_spwout_withdrawal PRIMARY KEY (withdrawal_id),
    CONSTRAINT uq_spwout_withdrawal_order UNIQUE (order_id),
    CONSTRAINT uq_spwout_withdrawal_scope UNIQUE (withdrawal_id, warehouse_id),
    CONSTRAINT uq_spwout_withdrawal_idempotency
        UNIQUE (warehouse_id, client_request_id),
    CONSTRAINT fk_spwout_withdrawal_warehouse
        FOREIGN KEY (warehouse_id)
        REFERENCES warehouses(warehouse_id)
        ON DELETE RESTRICT,
    CONSTRAINT fk_spwout_withdrawal_order_scope
        FOREIGN KEY (order_id, warehouse_id)
        REFERENCES shipyard_prewarehouse_outbound_orders
            (order_id, warehouse_id)
        ON DELETE RESTRICT,
    CONSTRAINT ck_spwout_withdrawal_request_id
        CHECK (
            client_request_id = btrim(client_request_id)
            AND char_length(client_request_id) BETWEEN 1 AND 255
        ),
    CONSTRAINT ck_spwout_withdrawal_fingerprint
        CHECK (request_fingerprint ~ '^[0-9a-f]{64}$'),
    CONSTRAINT ck_spwout_withdrawal_reason
        CHECK (
            reason = btrim(reason)
            AND char_length(reason) BETWEEN 1 AND 500
        ),
    CONSTRAINT ck_spwout_withdrawal_by
        CHECK (
            withdrawn_by = btrim(withdrawn_by)
            AND char_length(withdrawn_by) BETWEEN 1 AND 100
        ),
    CONSTRAINT ck_spwout_withdrawal_released
        CHECK (jsonb_typeof(released_daily_need_ids) = 'array')
);

CREATE INDEX IF NOT EXISTS ix_spwout_withdrawal_warehouse_time
    ON shipyard_prewarehouse_outbound_withdrawals
        (warehouse_id, withdrawn_at);

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_outbound_withdrawal_items (
    item_id            UUID NOT NULL DEFAULT gen_random_uuid(),
    withdrawal_id      UUID NOT NULL,
    allocation_id      UUID NOT NULL,
    line_id            UUID NOT NULL,
    warehouse_id       INT NOT NULL,
    object_type        VARCHAR(16) NOT NULL,
    ship_no            VARCHAR(255) NOT NULL,
    pallet_no          VARCHAR(128),
    drawing_no         VARCHAR(255),
    item_name          VARCHAR(500),
    delivery_note_no   VARCHAR(128),
    material_spec      VARCHAR(500),
    quantity           NUMERIC NOT NULL,
    source_locations   JSONB,
    to_location        VARCHAR(255) NOT NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT pk_spwout_withdrawal_item PRIMARY KEY (item_id),
    CONSTRAINT uq_spwout_withdrawal_item_allocation UNIQUE (allocation_id),
    CONSTRAINT fk_spwout_withdrawal_item_head
        FOREIGN KEY (withdrawal_id, warehouse_id)
        REFERENCES shipyard_prewarehouse_outbound_withdrawals
            (withdrawal_id, warehouse_id)
        ON DELETE RESTRICT,
    CONSTRAINT fk_spwout_withdrawal_item_allocation
        FOREIGN KEY (allocation_id, warehouse_id)
        REFERENCES shipyard_prewarehouse_outbound_allocations
            (allocation_id, warehouse_id)
        ON DELETE RESTRICT,
    CONSTRAINT ck_spwout_withdrawal_item_type
        CHECK (object_type IN ('PALLET', 'DRAWING', 'MANUAL')),
    CONSTRAINT ck_spwout_withdrawal_item_ship
        CHECK (ship_no = btrim(ship_no) AND ship_no <> ''),
    CONSTRAINT ck_spwout_withdrawal_item_pallet
        CHECK (
            pallet_no IS NULL
            OR (pallet_no = btrim(pallet_no) AND pallet_no <> '')
        ),
    CONSTRAINT ck_spwout_withdrawal_item_spec
        CHECK (
            material_spec IS NULL
            OR (
                material_spec = btrim(material_spec)
                AND material_spec <> ''
            )
        ),
    CONSTRAINT ck_spwout_withdrawal_item_quantity
        CHECK (
            quantity > 0
            AND quantity < 'Infinity'::numeric
            AND quantity <> 'NaN'::numeric
        ),
    CONSTRAINT ck_spwout_withdrawal_item_source_locations
        CHECK (shipyard_prewarehouse_source_locations_valid(source_locations)),
    CONSTRAINT ck_spwout_withdrawal_item_to_location
        CHECK (
            to_location = btrim(to_location)
            AND char_length(to_location) BETWEEN 1 AND 255
        ),
    CONSTRAINT ck_spwout_withdrawal_item_object_shape
        CHECK (
            (
                object_type = 'PALLET'
                AND pallet_no IS NOT NULL
                AND pallet_no = btrim(pallet_no)
                AND pallet_no <> ''
                AND pallet_no NOT IN ('/', '／')
                AND drawing_no IS NULL
                AND item_name IS NULL
                AND delivery_note_no IS NULL
            )
            OR (
                object_type = 'DRAWING'
                AND drawing_no IS NOT NULL
                AND drawing_no = btrim(drawing_no)
                AND drawing_no <> ''
                AND drawing_no NOT IN ('/', '／')
                AND pallet_no IS NULL
                AND item_name IS NULL
                AND delivery_note_no IS NOT NULL
                AND delivery_note_no = btrim(delivery_note_no)
                AND delivery_note_no <> ''
            )
            OR (
                object_type = 'MANUAL'
                AND item_name IS NOT NULL
                AND item_name = btrim(item_name)
                AND item_name <> ''
                AND pallet_no IS NULL
                AND drawing_no IS NULL
                AND delivery_note_no IS NOT NULL
                AND delivery_note_no = btrim(delivery_note_no)
                AND delivery_note_no <> ''
            )
        )
);

CREATE INDEX IF NOT EXISTS ix_spwout_withdrawal_item_warehouse_time
    ON shipyard_prewarehouse_outbound_withdrawal_items
        (warehouse_id, created_at ASC, item_id ASC);

CREATE INDEX IF NOT EXISTS ix_spwout_withdrawal_item_head
    ON shipyard_prewarehouse_outbound_withdrawal_items
        (withdrawal_id, item_id ASC);

CREATE OR REPLACE FUNCTION shipyard_prewarehouse_outbound_withdrawals_append_only()
RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION
        'shipyard_prewarehouse_outbound_withdrawals is append-only: % is not allowed',
        TG_OP
        USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_shipyard_prewarehouse_outbound_withdrawals_append_only
    ON shipyard_prewarehouse_outbound_withdrawals;
CREATE TRIGGER trg_shipyard_prewarehouse_outbound_withdrawals_append_only
    BEFORE UPDATE OR DELETE ON shipyard_prewarehouse_outbound_withdrawals
    FOR EACH ROW
    EXECUTE FUNCTION shipyard_prewarehouse_outbound_withdrawals_append_only();

CREATE OR REPLACE FUNCTION shipyard_prewarehouse_outbound_withdrawal_items_append_only()
RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION
        'shipyard_prewarehouse_outbound_withdrawal_items is append-only: % is not allowed',
        TG_OP
        USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_shipyard_prewarehouse_outbound_withdrawal_items_append_only
    ON shipyard_prewarehouse_outbound_withdrawal_items;
CREATE TRIGGER trg_shipyard_prewarehouse_outbound_withdrawal_items_append_only
    BEFORE UPDATE OR DELETE ON shipyard_prewarehouse_outbound_withdrawal_items
    FOR EACH ROW
    EXECUTE FUNCTION shipyard_prewarehouse_outbound_withdrawal_items_append_only();

COMMENT ON COLUMN shipyard_prewarehouse_outbound_allocations.source_locations
    IS 'B212 出库确认时该对象当前有效库位快照 JSON 数组；历史行保持 NULL';
COMMENT ON TABLE shipyard_prewarehouse_outbound_withdrawals
    IS 'B212 签收前整单撤回撤回头：每单最多一条、只追加；保留原出库/物流历史';
COMMENT ON COLUMN shipyard_prewarehouse_outbound_withdrawals.released_daily_need_ids
    IS '撤回时释放的原关联日需 ID（按 need_id 升序）；用于旧单详情还原展示';
COMMENT ON TABLE shipyard_prewarehouse_outbound_withdrawal_items
    IS 'B212 撤回/入库明细：每条原 allocation 一行，只追加；复制来源快照并记录目标库位';

COMMIT;

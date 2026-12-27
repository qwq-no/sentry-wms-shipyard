-- 127: whole-order loading and unloading confirmations for new prewarehouse
-- outbound orders (B182).
--
-- Loading is a logistics fact, not a stock movement. A confirmation never
-- touches receipts, allocations, line confirmations, label photos or the
-- B169 order/line statuses. Unloading only voids the current live confirmation;
-- every confirmation row is retained for history. Re-running is safe.

SET lock_timeout = '5s';
SET statement_timeout = '120s';

BEGIN;

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_outbound_loading_confirmations (
    loading_id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    warehouse_id          INT NOT NULL
                              REFERENCES warehouses(warehouse_id)
                              ON DELETE RESTRICT,
    order_id              UUID NOT NULL,
    client_request_id     VARCHAR(255) NOT NULL,
    request_fingerprint   CHAR(64) NOT NULL,
    notes                 VARCHAR(500),
    loaded_by             VARCHAR(100) NOT NULL,
    loaded_at             TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    voided_by             VARCHAR(100),
    voided_at             TIMESTAMPTZ,
    void_reason           VARCHAR(500),
    CONSTRAINT fk_spwload_order_scope
        FOREIGN KEY (order_id, warehouse_id)
        REFERENCES shipyard_prewarehouse_outbound_orders (order_id, warehouse_id)
        ON DELETE RESTRICT,
    CONSTRAINT uq_spwload_warehouse_request
        UNIQUE (warehouse_id, client_request_id),
    CONSTRAINT ck_spwload_request_id
        CHECK (
            client_request_id = btrim(client_request_id)
            AND client_request_id <> ''
        ),
    CONSTRAINT ck_spwload_fingerprint
        CHECK (request_fingerprint ~ '^[0-9a-f]{64}$'),
    CONSTRAINT ck_spwload_notes
        CHECK (
            notes IS NULL
            OR (
                notes = btrim(notes)
                AND notes <> ''
                AND char_length(notes) <= 500
            )
        ),
    CONSTRAINT ck_spwload_loaded_by
        CHECK (loaded_by = btrim(loaded_by) AND loaded_by <> ''),
    CONSTRAINT ck_spwload_void_binding
        CHECK (
            (
                voided_by IS NULL
                AND voided_at IS NULL
                AND void_reason IS NULL
            )
            OR (
                voided_by IS NOT NULL
                AND voided_by = btrim(voided_by)
                AND voided_by <> ''
                AND voided_at IS NOT NULL
                AND void_reason IS NOT NULL
                AND void_reason = btrim(void_reason)
                AND void_reason <> ''
                AND char_length(void_reason) <= 500
            )
        )
);

-- Only one live loading fact may exist for one whole order. Voided rows remain
-- forever, so later load cycles append a new row and history stays complete.
CREATE UNIQUE INDEX IF NOT EXISTS uq_spwload_live_order
    ON shipyard_prewarehouse_outbound_loading_confirmations (order_id)
    WHERE voided_at IS NULL;

-- Detail/history reads use the same chronological stable order as the API.
CREATE INDEX IF NOT EXISTS ix_spwload_order_history
    ON shipyard_prewarehouse_outbound_loading_confirmations
        (order_id, loaded_at ASC, loading_id ASC);

CREATE INDEX IF NOT EXISTS ix_spwload_warehouse_history
    ON shipyard_prewarehouse_outbound_loading_confirmations
        (warehouse_id, loaded_at DESC, loading_id DESC);

COMMENT ON TABLE shipyard_prewarehouse_outbound_loading_confirmations
    IS 'B182 新出库整单装车确认：一次装车一行；卸车仅作废并永久保留历史';
COMMENT ON COLUMN shipyard_prewarehouse_outbound_loading_confirmations.request_fingerprint
    IS '规范化装载请求 SHA-256：订单 UUID + trim/空转 null 的备注';
COMMENT ON COLUMN shipyard_prewarehouse_outbound_loading_confirmations.loaded_at
    IS '装车成功时间；只读，不表示签收或发运';
COMMENT ON COLUMN shipyard_prewarehouse_outbound_loading_confirmations.voided_at
    IS '卸车作废时间；为 NULL 表示当前 live 装车确认';
COMMENT ON COLUMN shipyard_prewarehouse_outbound_loading_confirmations.void_reason
    IS '卸车作废原因（trim 后非空，最多 500 字符），与 voided_by/at 同时写入';

COMMIT;

-- 128: whole-order shipment, handover and signoff confirmations for new
-- prewarehouse outbound orders (B184).
--
-- These are logistics facts, not stock movements. Confirming or voiding a
-- stage never touches receipts, allocations, line confirmations, label photos,
-- order/line statuses or quantities. Only the current last stage may be
-- voided; rows are retained forever and history is read chronologically.

SET lock_timeout = '5s';
SET statement_timeout = '120s';

BEGIN;

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_outbound_logistics_confirmations (
    logistics_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    warehouse_id          INT NOT NULL
                              REFERENCES warehouses(warehouse_id)
                              ON DELETE RESTRICT,
    order_id              UUID NOT NULL,
    stage                 VARCHAR(16) NOT NULL,
    client_request_id     VARCHAR(255) NOT NULL,
    request_fingerprint   CHAR(64) NOT NULL,
    counterparty          VARCHAR(100),
    notes                 VARCHAR(500),
    confirmed_by          VARCHAR(100) NOT NULL,
    confirmed_at          TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    voided_by             VARCHAR(100),
    voided_at             TIMESTAMPTZ,
    void_reason           VARCHAR(500),
    CONSTRAINT fk_spwlog_order_scope
        FOREIGN KEY (order_id, warehouse_id)
        REFERENCES shipyard_prewarehouse_outbound_orders (order_id, warehouse_id)
        ON DELETE RESTRICT,
    CONSTRAINT uq_spwlog_warehouse_request
        UNIQUE (warehouse_id, client_request_id),
    CONSTRAINT ck_spwlog_stage
        CHECK (stage IN ('SHIPPED', 'HANDED_OVER', 'SIGNED')),
    CONSTRAINT ck_spwlog_request_id
        CHECK (
            client_request_id = btrim(client_request_id)
            AND client_request_id <> ''
        ),
    CONSTRAINT ck_spwlog_fingerprint
        CHECK (request_fingerprint ~ '^[0-9a-f]{64}$'),
    CONSTRAINT ck_spwlog_counterparty
        CHECK (
            (
                stage = 'SHIPPED'
                AND counterparty IS NULL
            )
            OR (
                stage IN ('HANDED_OVER', 'SIGNED')
                AND counterparty IS NOT NULL
                AND counterparty = btrim(counterparty)
                AND counterparty <> ''
                AND char_length(counterparty) <= 100
            )
        ),
    CONSTRAINT ck_spwlog_notes
        CHECK (
            notes IS NULL
            OR (
                notes = btrim(notes)
                AND notes <> ''
                AND char_length(notes) <= 500
            )
        ),
    CONSTRAINT ck_spwlog_confirmed_by
        CHECK (confirmed_by = btrim(confirmed_by) AND confirmed_by <> ''),
    CONSTRAINT ck_spwlog_void_binding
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

-- One warehouse-global request key is shared by all three stages. A key is
-- never replayed as a different order, stage or payload.
-- The named UNIQUE constraint above also creates uq_spwlog_warehouse_request.

-- One live fact per stage and whole order. Voided facts stay in history, so a
-- later cycle appends a new row after the previous one was voided.
CREATE UNIQUE INDEX IF NOT EXISTS uq_spwlog_live_order_stage
    ON shipyard_prewarehouse_outbound_logistics_confirmations (order_id, stage)
    WHERE voided_at IS NULL;

-- Detail and history reads share this deterministic chronological order.
CREATE INDEX IF NOT EXISTS ix_spwlog_order_history
    ON shipyard_prewarehouse_outbound_logistics_confirmations
        (order_id, confirmed_at ASC, logistics_id ASC);

CREATE INDEX IF NOT EXISTS ix_spwlog_warehouse_history
    ON shipyard_prewarehouse_outbound_logistics_confirmations
        (warehouse_id, confirmed_at DESC, logistics_id DESC);

COMMENT ON TABLE shipyard_prewarehouse_outbound_logistics_confirmations
    IS 'B184 新出库整单发运/交接/签收确认：每阶段一次一条；作废只填 void 字段并永久保留历史';
COMMENT ON COLUMN shipyard_prewarehouse_outbound_logistics_confirmations.stage
    IS '物流阶段：SHIPPED 发运、HANDED_OVER 交接、SIGNED 签收；同单同阶段仅一条 live';
COMMENT ON COLUMN shipyard_prewarehouse_outbound_logistics_confirmations.request_fingerprint
    IS '规范化请求 SHA-256：订单 UUID + stage + trim/空转 null 的 counterparty 与 notes';
COMMENT ON COLUMN shipyard_prewarehouse_outbound_logistics_confirmations.counterparty
    IS '交接/签收对方（trim 后非空，最多 100 字符）；发运必须为 NULL';
COMMENT ON COLUMN shipyard_prewarehouse_outbound_logistics_confirmations.confirmed_at
    IS '阶段确认成功时间，仅服务端当前时间，只读';
COMMENT ON COLUMN shipyard_prewarehouse_outbound_logistics_confirmations.voided_at
    IS '作废当前阶段的时间；为 NULL 表示当前 live 记录';
COMMENT ON COLUMN shipyard_prewarehouse_outbound_logistics_confirmations.void_reason
    IS '作废原因（trim 后非空，最多 500 字符），与 voided_by/voided_at 同时写入';

COMMIT;

-- 119: delivery-note prewarehouse counting sessions, registrations and lines (B148).
--
-- Counting is deliberately a separate domain from the legacy pallet receipts.
-- A session belongs to one warehouse and one delivery note; registration rows
-- and their lines only record what actually arrived in that session. Nothing
-- here writes item actual_quantity, receipts, inventory or exceptions.
--
-- Re-running is safe: all tables and indexes use IF NOT EXISTS.

SET lock_timeout = '5s';
SET statement_timeout = '120s';

BEGIN;

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_count_sessions (
    session_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    warehouse_id        INT NOT NULL REFERENCES warehouses(warehouse_id)
                            ON DELETE RESTRICT,
    delivery_note_no    VARCHAR(128) NOT NULL,
    status              VARCHAR(16) NOT NULL DEFAULT 'OPEN',
    opened_by           VARCHAR(100) NOT NULL,
    opened_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    closed_by           VARCHAR(100),
    closed_at           TIMESTAMPTZ,
    CONSTRAINT uq_shipyard_prewarehouse_count_session_note
        UNIQUE (warehouse_id, delivery_note_no),
    CONSTRAINT ck_shipyard_prewarehouse_count_session_note
        CHECK (btrim(delivery_note_no) <> ''),
    CONSTRAINT ck_shipyard_prewarehouse_count_session_status
        CHECK (status IN ('OPEN', 'CLOSED')),
    CONSTRAINT ck_shipyard_prewarehouse_count_session_opened_by
        CHECK (btrim(opened_by) <> ''),
    CONSTRAINT ck_shipyard_prewarehouse_count_session_closed
        CHECK (
            (
                status = 'OPEN'
                AND closed_by IS NULL
                AND closed_at IS NULL
            )
            OR (
                status = 'CLOSED'
                AND closed_by IS NOT NULL
                AND btrim(closed_by) <> ''
                AND closed_at IS NOT NULL
            )
        )
);

CREATE INDEX IF NOT EXISTS ix_shipyard_prewarehouse_count_session_warehouse
    ON shipyard_prewarehouse_count_sessions
        (warehouse_id, status, delivery_note_no);

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_count_records (
    record_id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id              UUID NOT NULL
                                REFERENCES shipyard_prewarehouse_count_sessions(session_id)
                                ON DELETE RESTRICT,
    object_type             VARCHAR(16) NOT NULL,
    pallet_group_id         UUID
                                REFERENCES shipyard_prewarehouse_pallet_groups(group_id)
                                ON DELETE RESTRICT,
    pool_id                 UUID
                                REFERENCES shipyard_prewarehouse_pools(pool_id)
                                ON DELETE RESTRICT,
    actual_storage_location VARCHAR(255) NOT NULL,
    recorded_by             VARCHAR(100) NOT NULL,
    recorded_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT ck_shipyard_prewarehouse_count_record_object
        CHECK (
            (
                object_type = 'PALLET_GROUP'
                AND pallet_group_id IS NOT NULL
                AND pool_id IS NULL
            )
            OR (
                object_type = 'POOL'
                AND pool_id IS NOT NULL
                AND pallet_group_id IS NULL
            )
        ),
    CONSTRAINT ck_shipyard_prewarehouse_count_record_location
        CHECK (btrim(actual_storage_location) <> ''),
    CONSTRAINT ck_shipyard_prewarehouse_count_record_recorded_by
        CHECK (btrim(recorded_by) <> '')
);

CREATE INDEX IF NOT EXISTS ix_shipyard_prewarehouse_count_record_session
    ON shipyard_prewarehouse_count_records (session_id, recorded_at, record_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_shipyard_prewarehouse_count_record_pallet
    ON shipyard_prewarehouse_count_records (session_id, pallet_group_id)
    WHERE pallet_group_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_shipyard_prewarehouse_count_record_pool
    ON shipyard_prewarehouse_count_records (session_id, pool_id)
    WHERE pool_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_count_lines (
    line_id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    record_id         UUID NOT NULL
                          REFERENCES shipyard_prewarehouse_count_records(record_id)
                          ON DELETE RESTRICT,
    line_kind         VARCHAR(16) NOT NULL,
    pallet_item_id    UUID
                          REFERENCES shipyard_prewarehouse_items(item_id)
                          ON DELETE RESTRICT,
    pool_line_id      UUID
                          REFERENCES shipyard_prewarehouse_pool_lines(line_id)
                          ON DELETE RESTRICT,
    actual_quantity   NUMERIC(18, 4) NOT NULL,
    CONSTRAINT ck_shipyard_prewarehouse_count_line_kind
        CHECK (
            (
                line_kind = 'PALLET_ITEM'
                AND pallet_item_id IS NOT NULL
                AND pool_line_id IS NULL
            )
            OR (
                line_kind = 'POOL_LINE'
                AND pool_line_id IS NOT NULL
                AND pallet_item_id IS NULL
            )
        ),
    CONSTRAINT ck_shipyard_prewarehouse_count_line_quantity
        CHECK (
            actual_quantity >= 0
            AND actual_quantity < 'Infinity'::numeric
            AND actual_quantity <= 99999999999999.9999
            AND actual_quantity <> 'NaN'::numeric
        )
);

CREATE INDEX IF NOT EXISTS ix_shipyard_prewarehouse_count_line_record
    ON shipyard_prewarehouse_count_lines (record_id, line_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_shipyard_prewarehouse_count_line_item
    ON shipyard_prewarehouse_count_lines (pallet_item_id)
    WHERE pallet_item_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_shipyard_prewarehouse_count_line_pool
    ON shipyard_prewarehouse_count_lines (pool_line_id)
    WHERE pool_line_id IS NOT NULL;

COMMENT ON TABLE shipyard_prewarehouse_count_sessions
    IS '前置仓按仓+送货单唯一的清点会话；CLOSED 后不再接受登记且不重开';
COMMENT ON TABLE shipyard_prewarehouse_count_records
    IS '清点中一个对象一次实际到达的登记头；一对象在一会话最多一条';
COMMENT ON TABLE shipyard_prewarehouse_count_lines
    IS '清点登记逐 expected 行的实际数量；不写旧 receipt/actual/库存/异常';
COMMENT ON COLUMN shipyard_prewarehouse_count_sessions.status
    IS 'OPEN 进行中；CLOSED 已结束，未登记行读齐套时按 0';

COMMIT;

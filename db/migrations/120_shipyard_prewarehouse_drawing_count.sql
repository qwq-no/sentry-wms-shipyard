-- 120: drawing-group prewarehouse counting domain (B152).
--
-- This is a separate write domain from the 119 line-level counting tables.
-- A registration header owns one whole drawing group (or one manual
-- ship+item group) and stores its single actual quantity. The child rows are
-- immutable source-line snapshots; they do not carry a per-line quantity.
-- Nothing here changes receipts, item actual quantity, inventory or exceptions.
--
-- Re-running is safe: tables and indexes use IF NOT EXISTS.

SET lock_timeout = '5s';
SET statement_timeout = '120s';

BEGIN;

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_drawing_count_sessions (
    session_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    warehouse_id        INT NOT NULL REFERENCES warehouses(warehouse_id)
                            ON DELETE RESTRICT,
    delivery_note_no    VARCHAR(128) NOT NULL,
    status              VARCHAR(16) NOT NULL DEFAULT 'OPEN',
    opened_by           VARCHAR(100) NOT NULL,
    opened_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    closed_by           VARCHAR(100),
    closed_at           TIMESTAMPTZ,
    CONSTRAINT uq_shipyard_prewarehouse_drawing_count_session_note
        UNIQUE (warehouse_id, delivery_note_no),
    CONSTRAINT ck_shipyard_prewarehouse_drawing_count_session_note
        CHECK (btrim(delivery_note_no) <> ''),
    CONSTRAINT ck_shipyard_prewarehouse_drawing_count_session_status
        CHECK (status IN ('OPEN', 'CLOSED')),
    CONSTRAINT ck_shipyard_prewarehouse_drawing_count_session_opened_by
        CHECK (btrim(opened_by) <> ''),
    CONSTRAINT ck_shipyard_prewarehouse_drawing_count_session_closed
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

CREATE INDEX IF NOT EXISTS ix_shipyard_prewarehouse_drawing_count_session_wh
    ON shipyard_prewarehouse_drawing_count_sessions
        (warehouse_id, status, delivery_note_no);

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_drawing_count_records (
    record_id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id              UUID NOT NULL
                                REFERENCES shipyard_prewarehouse_drawing_count_sessions(session_id)
                                ON DELETE RESTRICT,
    group_kind              VARCHAR(16) NOT NULL,
    ship_no                 VARCHAR(255) NOT NULL,
    drawing_key             VARCHAR(500) NOT NULL,
    actual_quantity         NUMERIC(18, 4) NOT NULL,
    actual_storage_location VARCHAR(255) NOT NULL,
    recorded_by             VARCHAR(100) NOT NULL,
    recorded_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_shipyard_prewarehouse_drawing_count_record_group
        UNIQUE (session_id, group_kind, ship_no, drawing_key),
    CONSTRAINT ck_shipyard_prewarehouse_drawing_count_record_kind
        CHECK (group_kind IN ('DRAWING', 'MANUAL')),
    CONSTRAINT ck_shipyard_prewarehouse_drawing_count_record_ship
        CHECK (ship_no = btrim(ship_no) AND btrim(ship_no) <> ''),
    CONSTRAINT ck_shipyard_prewarehouse_drawing_count_record_key
        CHECK (
            drawing_key = btrim(drawing_key)
            AND btrim(drawing_key) <> ''
            AND (
                (
                    group_kind = 'DRAWING'
                    AND drawing_key NOT IN ('/', '／')
                    AND char_length(drawing_key) <= 255
                )
                OR group_kind = 'MANUAL'
            )
        ),
    CONSTRAINT ck_shipyard_prewarehouse_drawing_count_record_quantity
        CHECK (
            actual_quantity >= 0
            AND actual_quantity < 'Infinity'::numeric
            AND actual_quantity <= 99999999999999.9999
            AND actual_quantity <> 'NaN'::numeric
        ),
    CONSTRAINT ck_shipyard_prewarehouse_drawing_count_record_location
        CHECK (btrim(actual_storage_location) <> ''),
    CONSTRAINT ck_shipyard_prewarehouse_drawing_count_record_recorded_by
        CHECK (btrim(recorded_by) <> '')
);

CREATE INDEX IF NOT EXISTS ix_shipyard_prewarehouse_drawing_count_record_session
    ON shipyard_prewarehouse_drawing_count_records
        (session_id, recorded_at, record_id);

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_drawing_count_lines (
    snapshot_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    record_id         UUID NOT NULL
                          REFERENCES shipyard_prewarehouse_drawing_count_records(record_id)
                          ON DELETE RESTRICT,
    line_kind         VARCHAR(16) NOT NULL,
    pallet_item_id    UUID
                          REFERENCES shipyard_prewarehouse_items(item_id)
                          ON DELETE RESTRICT,
    pool_line_id      UUID
                          REFERENCES shipyard_prewarehouse_pool_lines(line_id)
                          ON DELETE RESTRICT,
    pallet_group_id   UUID
                          REFERENCES shipyard_prewarehouse_pallet_groups(group_id)
                          ON DELETE RESTRICT,
    pool_id           UUID
                          REFERENCES shipyard_prewarehouse_pools(pool_id)
                          ON DELETE RESTRICT,
    import_id         UUID NOT NULL
                          REFERENCES shipyard_prewarehouse_imports(import_id)
                          ON DELETE RESTRICT,
    source_row_no     INTEGER NOT NULL,
    pallet_no         VARCHAR(128),
    pallet_description VARCHAR(500),
    drawing_no        VARCHAR(255),
    item_name         VARCHAR(500) NOT NULL,
    unit              VARCHAR(64),
    listed_quantity   NUMERIC(18, 4) NOT NULL,
    delivery_note_no  VARCHAR(128) NOT NULL,
    CONSTRAINT ck_shipyard_prewarehouse_drawing_count_line_kind
        CHECK (
            (
                line_kind = 'PALLET_ITEM'
                AND pallet_item_id IS NOT NULL
                AND pallet_group_id IS NOT NULL
                AND pool_line_id IS NULL
                AND pool_id IS NULL
            )
            OR (
                line_kind = 'POOL_LINE'
                AND pool_line_id IS NOT NULL
                AND pool_id IS NOT NULL
                AND pallet_item_id IS NULL
                AND pallet_group_id IS NULL
            )
        ),
    CONSTRAINT ck_shipyard_prewarehouse_drawing_count_line_row
        CHECK (source_row_no > 0),
    CONSTRAINT ck_shipyard_prewarehouse_drawing_count_line_item
        CHECK (item_name = btrim(item_name) AND btrim(item_name) <> ''),
    CONSTRAINT ck_shipyard_prewarehouse_drawing_count_line_listed
        CHECK (listed_quantity > 0),
    CONSTRAINT ck_shipyard_prewarehouse_drawing_count_line_note
        CHECK (delivery_note_no = btrim(delivery_note_no) AND btrim(delivery_note_no) <> '')
);

CREATE INDEX IF NOT EXISTS ix_shipyard_prewarehouse_drawing_count_line_record
    ON shipyard_prewarehouse_drawing_count_lines
        (record_id, source_row_no, snapshot_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_shipyard_prewarehouse_drawing_count_line_item
    ON shipyard_prewarehouse_drawing_count_lines (pallet_item_id)
    WHERE pallet_item_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_shipyard_prewarehouse_drawing_count_line_pool
    ON shipyard_prewarehouse_drawing_count_lines (pool_line_id)
    WHERE pool_line_id IS NOT NULL;

COMMENT ON TABLE shipyard_prewarehouse_drawing_count_sessions
    IS '前置仓图号组清点会话；按仓+送货单唯一，CLOSED 后不重开';
COMMENT ON TABLE shipyard_prewarehouse_drawing_count_records
    IS '图号组/DRAWING 或无图号船号+物资名组/MANUAL 的一次整组实收登记；每组仅一个 actual_quantity';
COMMENT ON TABLE shipyard_prewarehouse_drawing_count_lines
    IS '登记时整组来源行快照（PALLET_ITEM/POOL_LINE）；仅保留来源与清单值，不存逐行实收';
COMMENT ON COLUMN shipyard_prewarehouse_drawing_count_records.actual_quantity
    IS '整组唯一实收总数，来源为吊牌物资数量或人工清点；不分摊到子行';

COMMIT;

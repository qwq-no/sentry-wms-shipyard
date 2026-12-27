-- 123: receipt prewarehouse pallet arrivals by inventory object x material spec (B163).
--
-- The B152/B153 drawing-group registration tables are retained verbatim but
-- are no longer read or written. A registration is now an event with one or
-- more object/spec receipts and immutable source snapshots. The original
-- session and photo-byte tables are reused; photos bind to events instead of
-- the retired record table.
--
-- Re-running is safe: tables, indexes and constraints use IF NOT EXISTS.

SET lock_timeout = '5s';
SET statement_timeout = '120s';

BEGIN;

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_drawing_count_events (
    event_id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    warehouse_id       INT NOT NULL REFERENCES warehouses(warehouse_id)
                           ON DELETE RESTRICT,
    session_id         UUID NOT NULL,
    entry_mode         VARCHAR(16) NOT NULL,
    reported_quantity  NUMERIC(18, 4) NOT NULL,
    ship_no            VARCHAR(255) NOT NULL,
    pallet_no          VARCHAR(128),
    drawing_no         VARCHAR(255),
    item_name          VARCHAR(500),
    recorded_by        VARCHAR(100) NOT NULL,
    recorded_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_spwdc_event_scope
        UNIQUE (event_id, session_id),
    CONSTRAINT fk_spwdc_event_session_wh
        FOREIGN KEY (session_id, warehouse_id)
        REFERENCES shipyard_prewarehouse_drawing_count_sessions
            (session_id, warehouse_id)
        ON DELETE RESTRICT,
    CONSTRAINT ck_spwdc_event_entry_mode
        CHECK (entry_mode IN ('PALLET', 'DRAWING', 'MANUAL')),
    CONSTRAINT ck_spwdc_event_quantity
        CHECK (
            reported_quantity >= 0
            AND reported_quantity < 'Infinity'::numeric
            AND reported_quantity <= 99999999999999.9999
            AND reported_quantity <> 'NaN'::numeric
        ),
    CONSTRAINT ck_spwdc_event_ship
        CHECK (ship_no = btrim(ship_no) AND btrim(ship_no) <> ''),
    CONSTRAINT ck_spwdc_event_selection
        CHECK (
            (
                entry_mode = 'PALLET'
                AND pallet_no IS NOT NULL
                AND pallet_no = btrim(pallet_no)
                AND pallet_no <> ''
                AND pallet_no NOT IN ('/', '／')
                AND drawing_no IS NULL
                AND item_name IS NULL
            )
            OR (
                entry_mode = 'DRAWING'
                AND drawing_no IS NOT NULL
                AND drawing_no = btrim(drawing_no)
                AND drawing_no <> ''
                AND drawing_no NOT IN ('/', '／')
                AND pallet_no IS NULL
                AND item_name IS NULL
            )
            OR (
                entry_mode = 'MANUAL'
                AND item_name IS NOT NULL
                AND item_name = btrim(item_name)
                AND item_name <> ''
                AND pallet_no IS NULL
                AND drawing_no IS NULL
            )
        ),
    CONSTRAINT ck_spwdc_event_recorded_by
        CHECK (btrim(recorded_by) <> '')
);

CREATE INDEX IF NOT EXISTS ix_spwdc_event_session_time
    ON shipyard_prewarehouse_drawing_count_events
        (session_id, recorded_at, event_id);

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_drawing_count_receipts (
    receipt_id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id                UUID NOT NULL,
    session_id              UUID NOT NULL,
    target_kind             VARCHAR(16) NOT NULL,
    ship_no                 VARCHAR(255) NOT NULL,
    pallet_no               VARCHAR(128),
    drawing_no              VARCHAR(255),
    item_name               VARCHAR(500),
    material_spec           VARCHAR(500),
    actual_quantity         NUMERIC(18, 4) NOT NULL,
    actual_storage_location VARCHAR(255) NOT NULL,
    CONSTRAINT uq_spwdc_receipt_scope
        UNIQUE (receipt_id, session_id),
    CONSTRAINT fk_spwdc_receipt_event_session
        FOREIGN KEY (event_id, session_id)
        REFERENCES shipyard_prewarehouse_drawing_count_events (event_id, session_id)
        ON DELETE RESTRICT,
    CONSTRAINT ck_spwdc_receipt_kind
        CHECK (target_kind IN ('PALLET', 'DRAWING', 'MANUAL')),
    CONSTRAINT ck_spwdc_receipt_ship
        CHECK (ship_no = btrim(ship_no) AND btrim(ship_no) <> ''),
    CONSTRAINT ck_spwdc_receipt_object
        CHECK (
            (
                target_kind = 'PALLET'
                AND pallet_no IS NOT NULL
                AND pallet_no = btrim(pallet_no)
                AND pallet_no <> ''
                AND pallet_no NOT IN ('/', '／')
                AND drawing_no IS NULL
                AND item_name IS NULL
            )
            OR (
                target_kind = 'DRAWING'
                AND drawing_no IS NOT NULL
                AND drawing_no = btrim(drawing_no)
                AND drawing_no <> ''
                AND drawing_no NOT IN ('/', '／')
                AND pallet_no IS NULL
                AND item_name IS NULL
            )
            OR (
                target_kind = 'MANUAL'
                AND item_name IS NOT NULL
                AND item_name = btrim(item_name)
                AND item_name <> ''
                AND pallet_no IS NULL
                AND drawing_no IS NULL
            )
        ),
    CONSTRAINT ck_spwdc_receipt_spec
        CHECK (
            material_spec IS NULL
            OR (material_spec = btrim(material_spec) AND material_spec <> '')
        ),
    CONSTRAINT ck_spwdc_receipt_quantity
        CHECK (
            actual_quantity >= 0
            AND actual_quantity < 'Infinity'::numeric
            AND actual_quantity <= 99999999999999.9999
            AND actual_quantity <> 'NaN'::numeric
        ),
    CONSTRAINT ck_spwdc_receipt_location
        CHECK (
            actual_storage_location = btrim(actual_storage_location)
            AND actual_storage_location <> ''
        )
);

-- NULL material_spec means "has no specification"; empty input is normalised
-- to NULL by the service, so both forms map to the same unique bucket.
CREATE UNIQUE INDEX IF NOT EXISTS uq_spwdc_receipt_session_bucket
    ON shipyard_prewarehouse_drawing_count_receipts
        (
            session_id,
            target_kind,
            ship_no,
            COALESCE(pallet_no, ''),
            COALESCE(drawing_no, ''),
            COALESCE(item_name, ''),
            COALESCE(material_spec, '')
        );

CREATE INDEX IF NOT EXISTS ix_spwdc_receipt_event
    ON shipyard_prewarehouse_drawing_count_receipts
        (event_id, target_kind, ship_no, receipt_id);

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_drawing_count_receipt_sources (
    snapshot_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    receipt_id          UUID NOT NULL,
    session_id          UUID NOT NULL,
    line_kind           VARCHAR(16) NOT NULL,
    pallet_item_id      UUID REFERENCES shipyard_prewarehouse_items(item_id)
                             ON DELETE RESTRICT,
    pool_line_id        UUID REFERENCES shipyard_prewarehouse_pool_lines(line_id)
                             ON DELETE RESTRICT,
    pallet_group_id     UUID REFERENCES shipyard_prewarehouse_pallet_groups(group_id)
                             ON DELETE RESTRICT,
    pool_id             UUID REFERENCES shipyard_prewarehouse_pools(pool_id)
                             ON DELETE RESTRICT,
    line_id             UUID GENERATED ALWAYS AS
                             (COALESCE(pallet_item_id, pool_line_id)) STORED,
    import_id           UUID NOT NULL
                             REFERENCES shipyard_prewarehouse_imports(import_id)
                             ON DELETE RESTRICT,
    source_row_no       INTEGER NOT NULL,
    pallet_no           VARCHAR(128),
    pallet_description  VARCHAR(500),
    drawing_no          VARCHAR(255),
    item_name           VARCHAR(500) NOT NULL,
    unit                VARCHAR(64),
    listed_quantity     NUMERIC(18, 4) NOT NULL,
    delivery_note_no    VARCHAR(128) NOT NULL,
    CONSTRAINT fk_spwdc_source_receipt_session
        FOREIGN KEY (receipt_id, session_id)
        REFERENCES shipyard_prewarehouse_drawing_count_receipts (receipt_id, session_id)
        ON DELETE RESTRICT,
    CONSTRAINT ck_spwdc_source_kind
        CHECK (line_kind IN ('PALLET_ITEM', 'POOL_LINE')),
    CONSTRAINT ck_spwdc_source_shape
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
    CONSTRAINT ck_spwdc_source_row
        CHECK (source_row_no > 0),
    CONSTRAINT ck_spwdc_source_item
        CHECK (item_name = btrim(item_name) AND btrim(item_name) <> ''),
    CONSTRAINT ck_spwdc_source_listed
        CHECK (
            listed_quantity > 0
            AND listed_quantity < 'Infinity'::numeric
            AND listed_quantity <= 99999999999999.9999
            AND listed_quantity <> 'NaN'::numeric
        ),
    CONSTRAINT ck_spwdc_source_note
        CHECK (delivery_note_no = btrim(delivery_note_no) AND btrim(delivery_note_no) <> '')
);

CREATE INDEX IF NOT EXISTS ix_spwdc_source_receipt
    ON shipyard_prewarehouse_drawing_count_receipt_sources
        (receipt_id, source_row_no, snapshot_id);

CREATE INDEX IF NOT EXISTS ix_spwdc_source_import
    ON shipyard_prewarehouse_drawing_count_receipt_sources
        (import_id);

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_drawing_count_event_label_photos (
    photo_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    warehouse_id     INT NOT NULL REFERENCES warehouses(warehouse_id)
                         ON DELETE RESTRICT,
    session_id       UUID NOT NULL,
    event_id         UUID,
    file_name        VARCHAR(255) NOT NULL,
    content_type     VARCHAR(32) NOT NULL,
    file_size        BIGINT NOT NULL,
    file_sha256      CHAR(64) NOT NULL,
    file_bytes       BYTEA NOT NULL,
    uploaded_by      VARCHAR(100) NOT NULL,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT fk_spwdc_event_photo_session_wh
        FOREIGN KEY (session_id, warehouse_id)
        REFERENCES shipyard_prewarehouse_drawing_count_sessions
            (session_id, warehouse_id)
        ON DELETE RESTRICT,
    CONSTRAINT fk_spwdc_event_photo_event_session
        FOREIGN KEY (event_id, session_id)
        REFERENCES shipyard_prewarehouse_drawing_count_events (event_id, session_id)
        ON DELETE RESTRICT,
    CONSTRAINT ck_spwdc_event_photo_file_name
        CHECK (btrim(file_name) <> ''),
    CONSTRAINT ck_spwdc_event_photo_content_type
        CHECK (content_type IN ('image/jpeg', 'image/png', 'image/webp')),
    CONSTRAINT ck_spwdc_event_photo_file_size
        CHECK (file_size > 0 AND file_size <= 10485760),
    CONSTRAINT ck_spwdc_event_photo_sha256
        CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT ck_spwdc_event_photo_uploaded_by
        CHECK (btrim(uploaded_by) <> '')
);

CREATE INDEX IF NOT EXISTS ix_spwdc_event_photo_session
    ON shipyard_prewarehouse_drawing_count_event_label_photos
        (session_id, created_at, photo_id);

CREATE INDEX IF NOT EXISTS ix_spwdc_event_photo_event
    ON shipyard_prewarehouse_drawing_count_event_label_photos
        (event_id, created_at, photo_id)
    WHERE event_id IS NOT NULL;

COMMENT ON TABLE shipyard_prewarehouse_drawing_count_events
    IS 'B163 入库登记事件：entry_mode/总数/选择键/人时；旧 B152 records 不再使用';
COMMENT ON TABLE shipyard_prewarehouse_drawing_count_receipts
    IS 'B163 对象×物资规格实收；同一会话同一桶只允许一条，规格 NULL 与空按同一桶';
COMMENT ON TABLE shipyard_prewarehouse_drawing_count_receipt_sources
    IS 'B163 实收来源行不可变快照；只保存给定对象×规格的来源与清单值，不复制实收数量';
COMMENT ON TABLE shipyard_prewarehouse_drawing_count_event_label_photos
    IS 'B163 吊牌整张原图；未绑时 event_id 为空，绑定后同一事件的多桶实收共用该图';

COMMIT;

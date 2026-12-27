-- 124: prewarehouse outbound orders, manually confirmed allocations and
-- their original label photos (B169).
--
-- Receiving receipts are immutable. Outbound quantities are append-only
-- allocation rows tied to a confirmation; all status and fulfilled totals
-- are derived from these rows by the service. Re-running is safe.

SET lock_timeout = '5s';
SET statement_timeout = '120s';

BEGIN;

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_outbound_orders (
    order_id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    warehouse_id         INT NOT NULL REFERENCES warehouses(warehouse_id)
                             ON DELETE RESTRICT,
    source_document_no   VARCHAR(255),
    status               VARCHAR(16) NOT NULL DEFAULT 'PENDING',
    created_by           VARCHAR(100) NOT NULL,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT uq_spwout_order_scope UNIQUE (order_id, warehouse_id),
    CONSTRAINT ck_spwout_order_status
        CHECK (status IN ('PENDING', 'PARTIAL', 'COMPLETED')),
    CONSTRAINT ck_spwout_order_source
        CHECK (
            source_document_no IS NULL
            OR (
                source_document_no = btrim(source_document_no)
                AND source_document_no <> ''
            )
        ),
    CONSTRAINT ck_spwout_order_creator
        CHECK (btrim(created_by) <> '')
);

CREATE INDEX IF NOT EXISTS ix_spwout_order_warehouse_page
    ON shipyard_prewarehouse_outbound_orders
        (warehouse_id, created_at DESC, order_id DESC);

CREATE INDEX IF NOT EXISTS ix_spwout_order_warehouse_status
    ON shipyard_prewarehouse_outbound_orders
        (warehouse_id, status, created_at DESC, order_id DESC);

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_outbound_order_lines (
    line_id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id             UUID NOT NULL,
    warehouse_id         INT NOT NULL,
    line_no              INTEGER NOT NULL,
    ship_no              VARCHAR(255) NOT NULL,
    pallet_no            VARCHAR(128),
    material_spec        VARCHAR(500),
    requested_quantity   NUMERIC(18, 4) NOT NULL,
    -- Aggregates can exceed one receipt's NUMERIC(18,4) range because a
    -- PALLET may combine several receipts and several specifications.
    fulfilled_quantity   NUMERIC NOT NULL DEFAULT 0,
    status               VARCHAR(16) NOT NULL DEFAULT 'PENDING',
    CONSTRAINT fk_spwout_line_order
        FOREIGN KEY (order_id, warehouse_id)
        REFERENCES shipyard_prewarehouse_outbound_orders (order_id, warehouse_id)
        ON DELETE RESTRICT,
    CONSTRAINT uq_spwout_line_order_no UNIQUE (order_id, line_no),
    CONSTRAINT uq_spwout_line_scope UNIQUE (line_id, order_id, warehouse_id),
    CONSTRAINT ck_spwout_line_no CHECK (line_no > 0),
    CONSTRAINT ck_spwout_line_ship
        CHECK (ship_no = btrim(ship_no) AND ship_no <> ''),
    CONSTRAINT ck_spwout_line_pallet
        CHECK (
            pallet_no IS NULL
            OR (pallet_no = btrim(pallet_no) AND pallet_no <> '')
        ),
    CONSTRAINT ck_spwout_line_spec
        CHECK (
            material_spec IS NULL
            OR (
                material_spec = btrim(material_spec)
                AND material_spec <> ''
            )
        ),
    CONSTRAINT ck_spwout_line_requested
        CHECK (
            requested_quantity > 0
            AND requested_quantity < 'Infinity'::numeric
            AND requested_quantity <= 99999999999999.9999
            AND requested_quantity <> 'NaN'::numeric
        ),
    CONSTRAINT ck_spwout_line_fulfilled
        CHECK (
            fulfilled_quantity >= 0
            AND fulfilled_quantity < 'Infinity'::numeric
            AND fulfilled_quantity <> 'NaN'::numeric
        ),
    CONSTRAINT ck_spwout_line_status
        CHECK (status IN ('PENDING', 'PARTIAL', 'COMPLETED')),
    CONSTRAINT ck_spwout_line_status_qty
        CHECK (
            (status = 'PENDING' AND fulfilled_quantity = 0)
            OR (
                status = 'PARTIAL'
                AND fulfilled_quantity > 0
                AND fulfilled_quantity < requested_quantity
            )
            OR (
                status = 'COMPLETED'
                AND fulfilled_quantity >= requested_quantity
            )
        )
);

CREATE INDEX IF NOT EXISTS ix_spwout_line_order
    ON shipyard_prewarehouse_outbound_order_lines
        (order_id, line_no, line_id);

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_outbound_confirmations (
    record_id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id             UUID NOT NULL,
    line_id              UUID NOT NULL,
    warehouse_id         INT NOT NULL,
    client_request_id    VARCHAR(255) NOT NULL,
    request_fingerprint  CHAR(64) NOT NULL,
    mode                 VARCHAR(16) NOT NULL,
    created_by           VARCHAR(100) NOT NULL,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT fk_spwout_conf_line
        FOREIGN KEY (line_id, order_id, warehouse_id)
        REFERENCES shipyard_prewarehouse_outbound_order_lines
            (line_id, order_id, warehouse_id)
        ON DELETE RESTRICT,
    CONSTRAINT uq_spwout_conf_scope
        UNIQUE (record_id, order_id, line_id, warehouse_id),
    CONSTRAINT uq_spwout_conf_photo_scope
        UNIQUE (record_id, order_id, warehouse_id),
    CONSTRAINT uq_spwout_conf_idempotency
        UNIQUE (warehouse_id, client_request_id),
    CONSTRAINT ck_spwout_conf_request_id
        CHECK (
            client_request_id = btrim(client_request_id)
            AND client_request_id <> ''
        ),
    CONSTRAINT ck_spwout_conf_fingerprint
        CHECK (request_fingerprint ~ '^[0-9a-f]{64}$'),
    CONSTRAINT ck_spwout_conf_mode
        CHECK (mode IN ('PALLET', 'SPEC')),
    CONSTRAINT ck_spwout_conf_creator
        CHECK (btrim(created_by) <> '')
);

CREATE INDEX IF NOT EXISTS ix_spwout_conf_line
    ON shipyard_prewarehouse_outbound_confirmations
        (line_id, created_at, record_id);

CREATE INDEX IF NOT EXISTS ix_spwout_conf_order
    ON shipyard_prewarehouse_outbound_confirmations
        (order_id, created_at, record_id);

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_outbound_allocations (
    allocation_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    record_id            UUID NOT NULL,
    order_id             UUID NOT NULL,
    line_id              UUID NOT NULL,
    warehouse_id         INT NOT NULL,
    object_type          VARCHAR(16) NOT NULL,
    ship_no              VARCHAR(255) NOT NULL,
    pallet_no            VARCHAR(128),
    drawing_no           VARCHAR(255),
    item_name            VARCHAR(500),
    delivery_note_no     VARCHAR(128),
    material_spec        VARCHAR(500),
    -- Unbounded NUMERIC is intentional: a whole-pallet confirmation must
    -- be able to record a single allocation above the per-receipt limit.
    quantity             NUMERIC NOT NULL,
    CONSTRAINT fk_spwout_alloc_confirmation
        FOREIGN KEY (record_id, order_id, line_id, warehouse_id)
        REFERENCES shipyard_prewarehouse_outbound_confirmations
            (record_id, order_id, line_id, warehouse_id)
        ON DELETE RESTRICT,
    CONSTRAINT ck_spwout_alloc_type
        CHECK (object_type IN ('PALLET', 'DRAWING', 'MANUAL')),
    CONSTRAINT ck_spwout_alloc_ship
        CHECK (ship_no = btrim(ship_no) AND ship_no <> ''),
    CONSTRAINT ck_spwout_alloc_spec
        CHECK (
            material_spec IS NULL
            OR (
                material_spec = btrim(material_spec)
                AND material_spec <> ''
            )
        ),
    CONSTRAINT ck_spwout_alloc_quantity
        CHECK (
            quantity > 0
            AND quantity < 'Infinity'::numeric
            AND quantity <> 'NaN'::numeric
        ),
    -- The four object shapes mirror B163. DRAWING/MANUAL include their
    -- delivery note in the object identity; PALLET deliberately does not.
    CONSTRAINT ck_spwout_alloc_object_shape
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

-- Within one confirmation an object×spec bucket may be allocated only once.
-- The nullable delivery-note/spec columns are compared with the same
-- coalesced shape as the B163 receipt bucket index.
CREATE UNIQUE INDEX IF NOT EXISTS uq_spwout_alloc_confirmation_bucket
    ON shipyard_prewarehouse_outbound_allocations
        (
            record_id,
            object_type,
            ship_no,
            COALESCE(pallet_no, ''),
            COALESCE(drawing_no, ''),
            COALESCE(item_name, ''),
            COALESCE(delivery_note_no, ''),
            COALESCE(material_spec, '')
        );

CREATE INDEX IF NOT EXISTS ix_spwout_alloc_line
    ON shipyard_prewarehouse_outbound_allocations
        (line_id, allocation_id);

CREATE INDEX IF NOT EXISTS ix_spwout_alloc_warehouse_bucket
    ON shipyard_prewarehouse_outbound_allocations
        (
            warehouse_id,
            object_type,
            ship_no,
            COALESCE(pallet_no, ''),
            COALESCE(drawing_no, ''),
            COALESCE(item_name, ''),
            COALESCE(delivery_note_no, ''),
            COALESCE(material_spec, '')
        );

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_outbound_label_photos (
    photo_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    warehouse_id     INT NOT NULL,
    order_id         UUID NOT NULL,
    record_id        UUID,
    file_name        VARCHAR(255) NOT NULL,
    content_type     VARCHAR(32) NOT NULL,
    file_size        BIGINT NOT NULL,
    file_sha256      CHAR(64) NOT NULL,
    file_bytes       BYTEA NOT NULL,
    uploaded_by      VARCHAR(100) NOT NULL,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT fk_spwout_photo_order
        FOREIGN KEY (order_id, warehouse_id)
        REFERENCES shipyard_prewarehouse_outbound_orders (order_id, warehouse_id)
        ON DELETE RESTRICT,
    CONSTRAINT fk_spwout_photo_confirmation
        FOREIGN KEY (record_id, order_id, warehouse_id)
        REFERENCES shipyard_prewarehouse_outbound_confirmations
            (record_id, order_id, warehouse_id)
        ON DELETE RESTRICT,
    CONSTRAINT ck_spwout_photo_name
        CHECK (btrim(file_name) <> ''),
    CONSTRAINT ck_spwout_photo_content_type
        CHECK (content_type IN ('image/jpeg', 'image/png', 'image/webp')),
    CONSTRAINT ck_spwout_photo_size
        CHECK (file_size > 0 AND file_size <= 10485760),
    CONSTRAINT ck_spwout_photo_bytes
        CHECK (octet_length(file_bytes) = file_size),
    CONSTRAINT ck_spwout_photo_sha256
        CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT ck_spwout_photo_uploader
        CHECK (btrim(uploaded_by) <> '')
);

CREATE INDEX IF NOT EXISTS ix_spwout_photo_order
    ON shipyard_prewarehouse_outbound_label_photos
        (order_id, created_at, photo_id);

CREATE INDEX IF NOT EXISTS ix_spwout_photo_confirmation
    ON shipyard_prewarehouse_outbound_label_photos
        (record_id, created_at, photo_id)
    WHERE record_id IS NOT NULL;

COMMENT ON TABLE shipyard_prewarehouse_outbound_orders
    IS 'B169 新出库手工单；状态由关联确认/分配派生并持久化供筛选';
COMMENT ON TABLE shipyard_prewarehouse_outbound_order_lines
    IS 'B169 出库需求行；保留原船号/托盘号/物资规格，规格为 trim 后精确值';
COMMENT ON TABLE shipyard_prewarehouse_outbound_confirmations
    IS 'B169 每次确认一条不可变记录；同仓 client_request_id 全局幂等';
COMMENT ON TABLE shipyard_prewarehouse_outbound_allocations
    IS 'B169 逐实收对象×规格出库数量；对象键形态与 B163 receipts 一致';
COMMENT ON TABLE shipyard_prewarehouse_outbound_label_photos
    IS 'B169 出库原图；上传时仅归属出库单，确认成功时一次性绑定';

COMMIT;

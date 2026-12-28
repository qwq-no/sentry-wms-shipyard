-- 129: prewarehouse inbound quantity exception snapshots and resolutions (B186).
--
-- CLOSED sessions are immutable history. A new exception ledger records only
-- differences against the B163 object x material-spec receipts; later imports
-- or resolutions never rewrite the frozen exception quantities.
--
-- Re-running is safe: all objects use IF NOT EXISTS.

SET lock_timeout = '5s';
SET statement_timeout = '120s';

BEGIN;

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_inbound_exception_cases (
    case_id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    warehouse_id             INT NOT NULL REFERENCES warehouses(warehouse_id)
                                 ON DELETE RESTRICT,
    session_id               UUID NOT NULL
                                 REFERENCES shipyard_prewarehouse_drawing_count_sessions(session_id)
                                 ON DELETE RESTRICT,
    delivery_note_no         VARCHAR(128) NOT NULL,
    generated_by             VARCHAR(100) NOT NULL,
    generated_at             TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    generated_audit_log_id   BIGINT,
    CONSTRAINT uq_spwbie_case_session UNIQUE (session_id),
    CONSTRAINT uq_spwbie_case_wh UNIQUE (case_id, warehouse_id),
    CONSTRAINT ck_spwbie_case_note
        CHECK (delivery_note_no = btrim(delivery_note_no)
               AND delivery_note_no <> ''),
    CONSTRAINT ck_spwbie_case_actor
        CHECK (generated_by = btrim(generated_by) AND generated_by <> '')
);

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_inbound_exceptions (
    exception_id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    case_id                  UUID NOT NULL,
    warehouse_id             INT NOT NULL REFERENCES warehouses(warehouse_id)
                                 ON DELETE RESTRICT,
    delivery_note_no         VARCHAR(128) NOT NULL,
    type                     VARCHAR(20) NOT NULL,
    status                   VARCHAR(16) NOT NULL DEFAULT 'OPEN',
    target_kind              VARCHAR(16) NOT NULL,
    ship_no                  VARCHAR(255) NOT NULL,
    pallet_no                VARCHAR(128),
    drawing_no               VARCHAR(255),
    item_name                VARCHAR(500),
    material_spec            VARCHAR(500),
    expected_quantity        NUMERIC(18,4) NOT NULL,
    actual_quantity          NUMERIC(18,4) NOT NULL,
    difference_quantity      NUMERIC(18,4) NOT NULL,
    source_refs              JSONB NOT NULL DEFAULT '[]'::jsonb,
    receipt_refs             JSONB NOT NULL DEFAULT '[]'::jsonb,
    generated_at             TIMESTAMPTZ NOT NULL,
    generated_audit_log_id   BIGINT,
    resolution_action        VARCHAR(24),
    source_delivery_note_no  VARCHAR(128),
    target_delivery_note_no  VARCHAR(128),
    note                     VARCHAR(500),
    resolved_by              VARCHAR(100),
    resolved_at              TIMESTAMPTZ,
    client_request_id        VARCHAR(255),
    request_fingerprint      CHAR(64),
    resolution_audit_log_id  BIGINT,
    CONSTRAINT uq_spwbie_exception_wh UNIQUE (exception_id, warehouse_id),
    CONSTRAINT fk_spwbie_exception_case_wh
        FOREIGN KEY (case_id, warehouse_id)
        REFERENCES shipyard_prewarehouse_inbound_exception_cases (case_id, warehouse_id)
        ON DELETE RESTRICT,
    CONSTRAINT ck_spwbie_exception_type
        CHECK (type IN ('NOT_ARRIVED', 'SHORT', 'OVER', 'UNEXPECTED')),
    CONSTRAINT ck_spwbie_exception_status
        CHECK (status IN ('OPEN', 'PROCESSED')),
    CONSTRAINT ck_spwbie_exception_ship
        CHECK (ship_no = btrim(ship_no) AND ship_no <> ''),
    CONSTRAINT ck_spwbie_exception_spec
        CHECK (material_spec IS NULL
               OR (material_spec = btrim(material_spec) AND material_spec <> '')),
    CONSTRAINT ck_spwbie_exception_bucket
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
    CONSTRAINT ck_spwbie_exception_quantity
        CHECK (
            expected_quantity >= 0
            AND actual_quantity >= 0
            AND expected_quantity <= 99999999999999.9999
            AND actual_quantity <= 99999999999999.9999
            AND expected_quantity <> 'NaN'::numeric
            AND actual_quantity <> 'NaN'::numeric
            AND difference_quantity = actual_quantity - expected_quantity
            AND difference_quantity <> 0
        ),
    CONSTRAINT ck_spwbie_exception_formula
        CHECK (
            (type = 'NOT_ARRIVED' AND expected_quantity > 0 AND actual_quantity = 0)
            OR (
                type = 'SHORT'
                AND expected_quantity > 0
                AND actual_quantity > 0
                AND actual_quantity < expected_quantity
            )
            OR (
                type = 'OVER'
                AND expected_quantity > 0
                AND actual_quantity > expected_quantity
            )
            OR (
                type = 'UNEXPECTED'
                AND expected_quantity = 0
                AND actual_quantity > 0
            )
        ),
    CONSTRAINT ck_spwbie_exception_refs
        CHECK (jsonb_typeof(source_refs) = 'array'
               AND jsonb_typeof(receipt_refs) = 'array'),
    CONSTRAINT ck_spwbie_exception_note
        CHECK (note IS NULL OR (note = btrim(note) AND note <> '' AND char_length(note) <= 500)),
    CONSTRAINT ck_spwbie_exception_references
        CHECK (
            (source_delivery_note_no IS NULL
             OR (source_delivery_note_no = btrim(source_delivery_note_no)
                 AND source_delivery_note_no <> ''
                 AND char_length(source_delivery_note_no) <= 128))
            AND (target_delivery_note_no IS NULL
                 OR (target_delivery_note_no = btrim(target_delivery_note_no)
                     AND target_delivery_note_no <> ''
                     AND char_length(target_delivery_note_no) <= 128))
        ),
    CONSTRAINT ck_spwbie_exception_processing
        CHECK (
            (
                status = 'OPEN'
                AND resolution_action IS NULL
                AND resolved_by IS NULL
                AND resolved_at IS NULL
                AND client_request_id IS NULL
                AND request_fingerprint IS NULL
                AND resolution_audit_log_id IS NULL
            )
            OR (
                status = 'PROCESSED'
                AND resolution_action IS NOT NULL
                AND resolved_by IS NOT NULL
                AND resolved_by = btrim(resolved_by)
                AND resolved_by <> ''
                AND resolved_at IS NOT NULL
                AND client_request_id IS NOT NULL
                AND client_request_id = btrim(client_request_id)
                AND client_request_id <> ''
                AND char_length(client_request_id) <= 255
                AND request_fingerprint IS NOT NULL
                AND request_fingerprint ~ '^[0-9a-f]{64}$'
                AND resolution_audit_log_id IS NOT NULL
            )
        ),
    CONSTRAINT ck_spwbie_exception_action_type
        CHECK (
            status = 'OPEN'
            OR (type = 'NOT_ARRIVED' AND resolution_action IN ('RESHIP', 'CANCEL'))
            OR (type = 'SHORT' AND resolution_action IN ('RESHIP', 'ACCEPT_SHORT'))
            OR (type = 'OVER' AND resolution_action IN ('RETURN', 'ACCEPT_STOCK'))
            OR (
                type = 'UNEXPECTED'
                AND resolution_action IN ('REASSIGN', 'ADD_EXPECTED', 'RETURN')
            )
        )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_spwbie_exception_bucket
    ON shipyard_prewarehouse_inbound_exceptions
        (
            case_id,
            type,
            target_kind,
            ship_no,
            COALESCE(pallet_no, ''),
            COALESCE(drawing_no, ''),
            COALESCE(item_name, ''),
            COALESCE(material_spec, '')
        );

CREATE UNIQUE INDEX IF NOT EXISTS uq_spwbie_exception_idempotency
    ON shipyard_prewarehouse_inbound_exceptions
        (warehouse_id, client_request_id)
    WHERE client_request_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS ix_spwbie_exception_generated
    ON shipyard_prewarehouse_inbound_exceptions
        (warehouse_id, generated_at DESC, exception_id DESC);

CREATE INDEX IF NOT EXISTS ix_spwbie_exception_note
    ON shipyard_prewarehouse_inbound_exceptions
        (warehouse_id, delivery_note_no, generated_at, exception_id);

CREATE INDEX IF NOT EXISTS ix_spwbie_exception_status
    ON shipyard_prewarehouse_inbound_exceptions
        (warehouse_id, status, type, generated_at DESC, exception_id DESC);

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_inbound_expected_transfers (
    transfer_id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    warehouse_id             INT NOT NULL REFERENCES warehouses(warehouse_id)
                                 ON DELETE RESTRICT,
    kind                     VARCHAR(16) NOT NULL,
    source_exception_id      UUID NOT NULL,
    from_delivery_note_no    VARCHAR(128) NOT NULL,
    to_delivery_note_no      VARCHAR(128) NOT NULL,
    target_kind              VARCHAR(16) NOT NULL,
    ship_no                  VARCHAR(255) NOT NULL,
    pallet_no                VARCHAR(128),
    drawing_no               VARCHAR(255),
    item_name                VARCHAR(500),
    material_spec            VARCHAR(500),
    quantity                 NUMERIC(18,4) NOT NULL,
    created_by               VARCHAR(100) NOT NULL,
    created_at               TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT uq_spwbie_transfer_exception UNIQUE (source_exception_id),
    CONSTRAINT fk_spwbie_transfer_exception
        FOREIGN KEY (source_exception_id, warehouse_id)
        REFERENCES shipyard_prewarehouse_inbound_exceptions (exception_id, warehouse_id)
        ON DELETE RESTRICT,
    CONSTRAINT ck_spwbie_transfer_kind
        CHECK (kind IN ('RESHIP', 'REASSIGN')),
    CONSTRAINT ck_spwbie_transfer_notes
        CHECK (
            from_delivery_note_no = btrim(from_delivery_note_no)
            AND from_delivery_note_no <> ''
            AND char_length(from_delivery_note_no) <= 128
            AND to_delivery_note_no = btrim(to_delivery_note_no)
            AND to_delivery_note_no <> ''
            AND char_length(to_delivery_note_no) <= 128
            AND from_delivery_note_no <> to_delivery_note_no
        ),
    CONSTRAINT ck_spwbie_transfer_ship
        CHECK (ship_no = btrim(ship_no) AND ship_no <> ''),
    CONSTRAINT ck_spwbie_transfer_spec
        CHECK (material_spec IS NULL
               OR (material_spec = btrim(material_spec) AND material_spec <> '')),
    CONSTRAINT ck_spwbie_transfer_bucket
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
    CONSTRAINT ck_spwbie_transfer_quantity
        CHECK (quantity > 0 AND quantity <= 99999999999999.9999
               AND quantity <> 'NaN'::numeric),
    CONSTRAINT ck_spwbie_transfer_actor
        CHECK (created_by = btrim(created_by) AND created_by <> '')
);

CREATE INDEX IF NOT EXISTS ix_spwbie_transfer_to_note
    ON shipyard_prewarehouse_inbound_expected_transfers
        (warehouse_id, to_delivery_note_no, created_at, transfer_id);

CREATE INDEX IF NOT EXISTS ix_spwbie_transfer_from_note
    ON shipyard_prewarehouse_inbound_expected_transfers
        (warehouse_id, from_delivery_note_no, created_at, transfer_id);

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_inbound_manual_expectations (
    manual_expectation_id    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    warehouse_id             INT NOT NULL REFERENCES warehouses(warehouse_id)
                                 ON DELETE RESTRICT,
    source_exception_id      UUID NOT NULL,
    delivery_note_no         VARCHAR(128) NOT NULL,
    target_kind              VARCHAR(16) NOT NULL,
    ship_no                  VARCHAR(255) NOT NULL,
    pallet_no                VARCHAR(128),
    drawing_no               VARCHAR(255),
    item_name                VARCHAR(500),
    material_spec            VARCHAR(500),
    quantity                 NUMERIC(18,4) NOT NULL,
    created_by               VARCHAR(100) NOT NULL,
    created_at               TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    note                     VARCHAR(500),
    CONSTRAINT uq_spwbie_manual_exception UNIQUE (source_exception_id),
    CONSTRAINT fk_spwbie_manual_exception
        FOREIGN KEY (source_exception_id, warehouse_id)
        REFERENCES shipyard_prewarehouse_inbound_exceptions (exception_id, warehouse_id)
        ON DELETE RESTRICT,
    CONSTRAINT ck_spwbie_manual_note
        CHECK (delivery_note_no = btrim(delivery_note_no)
               AND delivery_note_no <> ''
               AND char_length(delivery_note_no) <= 128),
    CONSTRAINT ck_spwbie_manual_ship
        CHECK (ship_no = btrim(ship_no) AND ship_no <> ''),
    CONSTRAINT ck_spwbie_manual_spec
        CHECK (material_spec IS NULL
               OR (material_spec = btrim(material_spec) AND material_spec <> '')),
    CONSTRAINT ck_spwbie_manual_bucket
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
    CONSTRAINT ck_spwbie_manual_quantity
        CHECK (quantity > 0 AND quantity <= 99999999999999.9999
               AND quantity <> 'NaN'::numeric),
    CONSTRAINT ck_spwbie_manual_actor
        CHECK (created_by = btrim(created_by) AND created_by <> ''),
    CONSTRAINT ck_spwbie_manual_note_text
        CHECK (note IS NULL OR (note = btrim(note) AND note <> '' AND char_length(note) <= 500))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_spwbie_manual_bucket
    ON shipyard_prewarehouse_inbound_manual_expectations
        (
            warehouse_id,
            delivery_note_no,
            target_kind,
            ship_no,
            COALESCE(pallet_no, ''),
            COALESCE(drawing_no, ''),
            COALESCE(item_name, ''),
            COALESCE(material_spec, '')
        );

CREATE INDEX IF NOT EXISTS ix_spwbie_manual_note
    ON shipyard_prewarehouse_inbound_manual_expectations
        (warehouse_id, delivery_note_no, created_at, manual_expectation_id);

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_inbound_returns (
    return_id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    warehouse_id             INT NOT NULL REFERENCES warehouses(warehouse_id)
                                 ON DELETE RESTRICT,
    source_exception_id      UUID NOT NULL,
    delivery_note_no         VARCHAR(128) NOT NULL,
    target_kind              VARCHAR(16) NOT NULL,
    ship_no                  VARCHAR(255) NOT NULL,
    pallet_no                VARCHAR(128),
    drawing_no               VARCHAR(255),
    item_name                VARCHAR(500),
    material_spec            VARCHAR(500),
    quantity                 NUMERIC(18,4) NOT NULL,
    returned_by              VARCHAR(100) NOT NULL,
    returned_at              TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    note                     VARCHAR(500),
    CONSTRAINT uq_spwbie_return_exception UNIQUE (source_exception_id),
    CONSTRAINT fk_spwbie_return_exception
        FOREIGN KEY (source_exception_id, warehouse_id)
        REFERENCES shipyard_prewarehouse_inbound_exceptions (exception_id, warehouse_id)
        ON DELETE RESTRICT,
    CONSTRAINT ck_spwbie_return_note
        CHECK (delivery_note_no = btrim(delivery_note_no)
               AND delivery_note_no <> ''
               AND char_length(delivery_note_no) <= 128),
    CONSTRAINT ck_spwbie_return_ship
        CHECK (ship_no = btrim(ship_no) AND ship_no <> ''),
    CONSTRAINT ck_spwbie_return_spec
        CHECK (material_spec IS NULL
               OR (material_spec = btrim(material_spec) AND material_spec <> '')),
    CONSTRAINT ck_spwbie_return_bucket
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
    CONSTRAINT ck_spwbie_return_quantity
        CHECK (quantity > 0 AND quantity <= 99999999999999.9999
               AND quantity <> 'NaN'::numeric),
    CONSTRAINT ck_spwbie_return_actor
        CHECK (returned_by = btrim(returned_by) AND returned_by <> ''),
    CONSTRAINT ck_spwbie_return_note_text
        CHECK (note IS NULL OR (note = btrim(note) AND note <> '' AND char_length(note) <= 500))
);

CREATE INDEX IF NOT EXISTS ix_spwbie_return_stock_bucket
    ON shipyard_prewarehouse_inbound_returns
        (
            warehouse_id,
            target_kind,
            ship_no,
            COALESCE(pallet_no, ''),
            COALESCE(drawing_no, ''),
            COALESCE(item_name, ''),
            COALESCE(material_spec, '')
        );

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_unexpected_receipts (
    receipt_id               UUID PRIMARY KEY,
    event_id                 UUID NOT NULL,
    session_id               UUID NOT NULL,
    warehouse_id             INT NOT NULL REFERENCES warehouses(warehouse_id)
                                 ON DELETE RESTRICT,
    registered_by            VARCHAR(100) NOT NULL,
    registered_at            TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT uq_spwbie_unexpected_event UNIQUE (event_id),
    CONSTRAINT fk_spwbie_unexpected_receipt
        FOREIGN KEY (receipt_id, session_id)
        REFERENCES shipyard_prewarehouse_drawing_count_receipts (receipt_id, session_id)
        ON DELETE RESTRICT,
    CONSTRAINT fk_spwbie_unexpected_event
        FOREIGN KEY (event_id, session_id)
        REFERENCES shipyard_prewarehouse_drawing_count_events (event_id, session_id)
        ON DELETE RESTRICT,
    CONSTRAINT ck_spwbie_unexpected_actor
        CHECK (registered_by = btrim(registered_by) AND registered_by <> '')
);

CREATE INDEX IF NOT EXISTS ix_spwbie_unexpected_session
    ON shipyard_prewarehouse_unexpected_receipts
        (session_id, registered_at, receipt_id);

COMMENT ON TABLE shipyard_prewarehouse_inbound_exception_cases
    IS 'B186 清点关闭时生成的异常批次头；同一会话至多一批，无差异不建';
COMMENT ON TABLE shipyard_prewarehouse_inbound_exceptions
    IS 'B186 四类入库数量异常快照；expected/actual/difference 及来源引用冻结，OPEN/PROCESSED 不重开';
COMMENT ON TABLE shipyard_prewarehouse_inbound_expected_transfers
    IS 'B186 改送货单号预期转移：RESHIP 本次→目标，REASSIGN 其他未关闭单→本次；来源异常唯一';
COMMENT ON TABLE shipyard_prewarehouse_inbound_manual_expectations
    IS 'B186 ADD_EXPECTED 在当前送货单补录的手工预期；数量等于实际、来源异常唯一';
COMMENT ON TABLE shipyard_prewarehouse_inbound_returns
    IS 'B186 RETURN 确认退回冲减；原对象×规格数量、来源异常唯一，不改 receipt/旧出库';
COMMENT ON TABLE shipyard_prewarehouse_unexpected_receipts
    IS 'B186 计划外到货实收登记映射；receipt 无来源快照，只在会话 detail 的独立区展示';
COMMENT ON COLUMN shipyard_prewarehouse_inbound_exceptions.source_refs
    IS 'B186 冻结的预期来源引用（导入行/转移/手工补录），不复制或改写原始导入';
COMMENT ON COLUMN shipyard_prewarehouse_inbound_exceptions.receipt_refs
    IS 'B186 冻结的实际 receipt 引用';

COMMIT;

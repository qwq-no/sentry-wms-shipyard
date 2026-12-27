-- 126: reviewable OCR drafts for paper prewarehouse outbound dispatch sheets (B177).
--
-- An original photo and a separately uploaded, manually masked OCR copy are
-- persisted independently. Recognition only ever reads the OCR copy, records
-- every attempt/raw result, and never creates an order. Only an explicit
-- confirmation after human saving binds draft rows to a B169 PENDING order.
-- Re-running is safe: tables, indexes and constraints are idempotent.

SET lock_timeout = '5s';
SET statement_timeout = '120s';

BEGIN;

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_outbound_ocr_drafts (
    draft_id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    warehouse_id              INT NOT NULL REFERENCES warehouses(warehouse_id)
                                   ON DELETE RESTRICT,
    status                    VARCHAR(16) NOT NULL DEFAULT 'DRAFT',
    ocr_status                VARCHAR(16) NOT NULL DEFAULT 'NOT_RUN',
    source_document_no        VARCHAR(255),
    source_date_raw           VARCHAR(255),

    original_file_name        VARCHAR(255) NOT NULL,
    original_content_type     VARCHAR(32) NOT NULL,
    original_file_size        INTEGER NOT NULL,
    original_file_sha256      CHAR(64) NOT NULL,
    original_file_bytes       BYTEA NOT NULL,
    original_uploaded_by      VARCHAR(100) NOT NULL,
    original_uploaded_at      TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),

    ocr_file_name             VARCHAR(255),
    ocr_content_type          VARCHAR(32),
    ocr_file_size             INTEGER,
    ocr_file_sha256           CHAR(64),
    ocr_file_bytes            BYTEA,
    ocr_uploaded_by           VARCHAR(100),
    ocr_uploaded_at           TIMESTAMPTZ,

    updated_by                VARCHAR(100) NOT NULL,
    updated_at                TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    reviewed_by               VARCHAR(100),
    reviewed_at               TIMESTAMPTZ,
    row_count                 INTEGER NOT NULL DEFAULT 0,
    error_count               INTEGER NOT NULL DEFAULT 0,
    draft_errors_json         TEXT NOT NULL DEFAULT '[]',
    created_order_id          UUID,
    confirmed_by              VARCHAR(100),
    confirmed_at              TIMESTAMPTZ,

    CONSTRAINT uq_spwoutocr_created_order UNIQUE (created_order_id),
    CONSTRAINT fk_spwoutocr_order
        FOREIGN KEY (created_order_id)
        REFERENCES shipyard_prewarehouse_outbound_orders(order_id)
        ON DELETE RESTRICT,
    CONSTRAINT ck_spwoutocr_status
        CHECK (status IN ('DRAFT', 'CONFIRMED')),
    CONSTRAINT ck_spwoutocr_ocr_status
        CHECK (ocr_status IN ('NOT_RUN', 'UNAVAILABLE', 'FAILED', 'OCR_DONE')),
    CONSTRAINT ck_spwoutocr_source_document_no
        CHECK (
            source_document_no IS NULL
            OR (
                source_document_no = btrim(source_document_no)
                AND source_document_no <> ''
            )
        ),
    CONSTRAINT ck_spwoutocr_source_date_raw
        CHECK (
            source_date_raw IS NULL
            OR (
                source_date_raw = btrim(source_date_raw)
                AND source_date_raw <> ''
            )
        ),
    CONSTRAINT ck_spwoutocr_original_name
        CHECK (
            btrim(original_file_name) <> ''
            AND original_file_name = btrim(original_file_name)
        ),
    CONSTRAINT ck_spwoutocr_original_type
        CHECK (original_content_type IN ('image/jpeg', 'image/png', 'image/webp')),
    CONSTRAINT ck_spwoutocr_original_size
        CHECK (original_file_size > 0 AND original_file_size <= 10485760),
    CONSTRAINT ck_spwoutocr_original_sha256
        CHECK (original_file_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT ck_spwoutocr_original_bytes
        CHECK (octet_length(original_file_bytes) = original_file_size),
    CONSTRAINT ck_spwoutocr_original_uploaded_by
        CHECK (
            btrim(original_uploaded_by) <> ''
            AND original_uploaded_by = btrim(original_uploaded_by)
        ),
    CONSTRAINT ck_spwoutocr_ocr_file_pair
        CHECK (
            (
                ocr_file_name IS NULL
                AND ocr_content_type IS NULL
                AND ocr_file_size IS NULL
                AND ocr_file_sha256 IS NULL
                AND ocr_file_bytes IS NULL
                AND ocr_uploaded_by IS NULL
                AND ocr_uploaded_at IS NULL
            )
            OR (
                ocr_file_name IS NOT NULL
                AND ocr_content_type IS NOT NULL
                AND ocr_file_size IS NOT NULL
                AND ocr_file_sha256 IS NOT NULL
                AND ocr_file_bytes IS NOT NULL
                AND ocr_uploaded_by IS NOT NULL
                AND ocr_uploaded_at IS NOT NULL
            )
        ),
    CONSTRAINT ck_spwoutocr_ocr_file_name
        CHECK (
            ocr_file_name IS NULL
            OR (
                btrim(ocr_file_name) <> ''
                AND ocr_file_name = btrim(ocr_file_name)
            )
        ),
    CONSTRAINT ck_spwoutocr_ocr_content_type
        CHECK (
            ocr_content_type IS NULL
            OR ocr_content_type IN ('image/jpeg', 'image/png', 'image/webp')
        ),
    CONSTRAINT ck_spwoutocr_ocr_file_size
        CHECK (
            ocr_file_size IS NULL
            OR (ocr_file_size > 0 AND ocr_file_size <= 10485760)
        ),
    CONSTRAINT ck_spwoutocr_ocr_file_sha256
        CHECK (
            ocr_file_sha256 IS NULL
            OR ocr_file_sha256 ~ '^[0-9a-f]{64}$'
        ),
    CONSTRAINT ck_spwoutocr_ocr_file_bytes
        CHECK (
            ocr_file_bytes IS NULL
            OR octet_length(ocr_file_bytes) = ocr_file_size
        ),
    CONSTRAINT ck_spwoutocr_ocr_uploaded_by
        CHECK (
            ocr_uploaded_by IS NULL
            OR (
                btrim(ocr_uploaded_by) <> ''
                AND ocr_uploaded_by = btrim(ocr_uploaded_by)
            )
        ),
    CONSTRAINT ck_spwoutocr_updated_by
        CHECK (btrim(updated_by) <> '' AND updated_by = btrim(updated_by)),
    CONSTRAINT ck_spwoutocr_counts
        CHECK (row_count >= 0 AND error_count >= 0),
    CONSTRAINT ck_spwoutocr_draft_errors_json
        CHECK (draft_errors_json <> ''),
    CONSTRAINT ck_spwoutocr_reviewed_binding
        CHECK (
            (reviewed_by IS NULL AND reviewed_at IS NULL)
            OR (
                reviewed_by IS NOT NULL
                AND btrim(reviewed_by) <> ''
                AND reviewed_at IS NOT NULL
            )
        ),
    CONSTRAINT ck_spwoutocr_status_binding
        CHECK (
            (
                status = 'DRAFT'
                AND created_order_id IS NULL
                AND confirmed_by IS NULL
                AND confirmed_at IS NULL
            )
            OR (
                status = 'CONFIRMED'
                AND created_order_id IS NOT NULL
                AND confirmed_by IS NOT NULL
                AND btrim(confirmed_by) <> ''
                AND confirmed_at IS NOT NULL
                AND reviewed_by IS NOT NULL
                AND reviewed_at IS NOT NULL
                AND error_count = 0
                AND row_count >= 1
            )
        )
);

CREATE INDEX IF NOT EXISTS ix_spwoutocr_draft_warehouse_page
    ON shipyard_prewarehouse_outbound_ocr_drafts
        (warehouse_id, original_uploaded_at DESC, draft_id DESC);

CREATE INDEX IF NOT EXISTS ix_spwoutocr_draft_warehouse_status_page
    ON shipyard_prewarehouse_outbound_ocr_drafts
        (warehouse_id, status, original_uploaded_at DESC, draft_id DESC);

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_outbound_ocr_draft_rows (
    row_id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    draft_id                  UUID NOT NULL
                                  REFERENCES shipyard_prewarehouse_outbound_ocr_drafts(draft_id)
                                  ON DELETE CASCADE,
    row_no                    INTEGER NOT NULL,
    ocr_suggestion_json       TEXT,
    ship_no                   TEXT,
    pallet_no                 TEXT,
    material_spec             TEXT,
    requested_quantity        TEXT,
    unit                      TEXT,
    remark                    TEXT,
    error_json                TEXT NOT NULL DEFAULT '[]',
    created_order_line_id     UUID,

    CONSTRAINT uq_spwoutocr_row_draft_no UNIQUE (draft_id, row_no),
    CONSTRAINT uq_spwoutocr_row_order_line UNIQUE (created_order_line_id),
    CONSTRAINT fk_spwoutocr_row_order_line
        FOREIGN KEY (created_order_line_id)
        REFERENCES shipyard_prewarehouse_outbound_order_lines(line_id)
        ON DELETE RESTRICT,
    CONSTRAINT ck_spwoutocr_row_no CHECK (row_no > 0),
    CONSTRAINT ck_spwoutocr_row_suggestion_json
        CHECK (ocr_suggestion_json IS NULL OR ocr_suggestion_json <> ''),
    CONSTRAINT ck_spwoutocr_row_error_json CHECK (error_json <> '')
);

CREATE INDEX IF NOT EXISTS ix_spwoutocr_row_draft_order
    ON shipyard_prewarehouse_outbound_ocr_draft_rows
        (draft_id, row_no ASC, row_id ASC);

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_outbound_ocr_attempts (
    attempt_id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    draft_id                  UUID NOT NULL
                                  REFERENCES shipyard_prewarehouse_outbound_ocr_drafts(draft_id)
                                  ON DELETE CASCADE,
    attempt_no                INTEGER NOT NULL,
    status                    VARCHAR(16) NOT NULL,
    provider                  VARCHAR(64) NOT NULL,
    ocr_file_sha256           CHAR(64) NOT NULL,
    requested_by              VARCHAR(100) NOT NULL,
    requested_at              TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    completed_at              TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    raw_result_json           TEXT,
    tables_json               TEXT,
    cells_json                TEXT,
    error_code                VARCHAR(100),
    error_message             TEXT,

    CONSTRAINT uq_spwoutocr_attempt_draft_no UNIQUE (draft_id, attempt_no),
    CONSTRAINT ck_spwoutocr_attempt_no CHECK (attempt_no > 0),
    CONSTRAINT ck_spwoutocr_attempt_status
        CHECK (status IN ('OCR_DONE', 'FAILED', 'UNAVAILABLE')),
    CONSTRAINT ck_spwoutocr_attempt_provider CHECK (btrim(provider) <> ''),
    CONSTRAINT ck_spwoutocr_attempt_sha256
        CHECK (ocr_file_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT ck_spwoutocr_attempt_requested_by
        CHECK (btrim(requested_by) <> ''),
    CONSTRAINT ck_spwoutocr_attempt_outcome
        CHECK (
            (
                status = 'OCR_DONE'
                AND raw_result_json IS NOT NULL
                AND raw_result_json <> ''
                AND tables_json IS NOT NULL
                AND tables_json <> ''
                AND cells_json IS NOT NULL
                AND cells_json <> ''
                AND error_code IS NULL
                AND error_message IS NULL
            )
            OR (
                status IN ('FAILED', 'UNAVAILABLE')
                AND raw_result_json IS NULL
                AND tables_json IS NULL
                AND cells_json IS NULL
                AND error_code IS NOT NULL
                AND btrim(error_code) <> ''
                AND error_message IS NOT NULL
                AND btrim(error_message) <> ''
            )
        )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_spwoutocr_attempt_one_success
    ON shipyard_prewarehouse_outbound_ocr_attempts (draft_id)
    WHERE status = 'OCR_DONE';

CREATE INDEX IF NOT EXISTS ix_spwoutocr_attempt_draft_order
    ON shipyard_prewarehouse_outbound_ocr_attempts
        (draft_id, attempt_no ASC, attempt_id ASC);

COMMENT ON TABLE shipyard_prewarehouse_outbound_ocr_drafts
    IS 'B177 纸质派工单 OCR 可校对草稿：原图/脱敏副本分开存，确认后才生成 PENDING 出库单';
COMMENT ON COLUMN shipyard_prewarehouse_outbound_ocr_drafts.original_file_bytes
    IS '完整原图字节；只作留证和鉴权读取，绝不发送给表格识别器';
COMMENT ON COLUMN shipyard_prewarehouse_outbound_ocr_drafts.ocr_file_bytes
    IS '人工脱敏后的 OCR 副本字节；表格识别器唯一入参';
COMMENT ON TABLE shipyard_prewarehouse_outbound_ocr_draft_rows
    IS 'B177 OCR 当前可编辑草稿行：OCR 原值快照、人工值、行错误分开保存';
COMMENT ON COLUMN shipyard_prewarehouse_outbound_ocr_draft_rows.ocr_suggestion_json
    IS '首次被 OCR 带出的原值 JSON 快照；人工保存不覆盖';
COMMENT ON TABLE shipyard_prewarehouse_outbound_ocr_attempts
    IS 'B177 每次显式表格识别尝试：保留原始 JSON、规范化表格/单元格与失败历史';

COMMIT;

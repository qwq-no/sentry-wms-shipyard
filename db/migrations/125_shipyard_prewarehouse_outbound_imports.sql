-- 125: structured outbound-demand XLSX imports (B173).
--
-- Uploading stores the original workbook bytes and an inspectable parse result.
-- It never creates an outbound order, confirms stock or changes receipts. An
-- explicit confirmation atomically creates the B169 PENDING order/line shape
-- and binds each imported row to the line it created.
--
-- Re-running is safe: tables, indexes, constraints and comments are idempotent.

SET lock_timeout = '5s';
SET statement_timeout = '120s';

BEGIN;

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_outbound_imports (
    import_id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    warehouse_id          INT NOT NULL REFERENCES warehouses(warehouse_id)
                               ON DELETE RESTRICT,
    file_name             VARCHAR(255) NOT NULL,
    file_size             INTEGER NOT NULL,
    file_sha256           CHAR(64) NOT NULL,
    file_bytes            BYTEA NOT NULL,
    uploaded_by           VARCHAR(100) NOT NULL,
    uploaded_at           TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    status                VARCHAR(16) NOT NULL DEFAULT 'PARSED',
    sheet_name            VARCHAR(255) NOT NULL,
    source_document_no    VARCHAR(255),
    source_date_raw       VARCHAR(255),
    row_count             INTEGER NOT NULL DEFAULT 0,
    error_count           INTEGER NOT NULL DEFAULT 0,
    created_order_id      UUID,
    confirmed_by          VARCHAR(100),
    confirmed_at          TIMESTAMPTZ,
    CONSTRAINT uq_spwoutimp_warehouse_sha UNIQUE (warehouse_id, file_sha256),
    CONSTRAINT uq_spwoutimp_created_order UNIQUE (created_order_id),
    CONSTRAINT fk_spwoutimp_order
        FOREIGN KEY (created_order_id)
        REFERENCES shipyard_prewarehouse_outbound_orders(order_id)
        ON DELETE RESTRICT,
    CONSTRAINT ck_spwoutimp_file_name
        CHECK (btrim(file_name) <> '' AND file_name = btrim(file_name)),
    CONSTRAINT ck_spwoutimp_file_size
        CHECK (file_size > 0 AND file_size <= 10485760),
    CONSTRAINT ck_spwoutimp_file_sha256
        CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT ck_spwoutimp_file_bytes
        CHECK (octet_length(file_bytes) = file_size),
    CONSTRAINT ck_spwoutimp_uploaded_by
        CHECK (btrim(uploaded_by) <> ''),
    CONSTRAINT ck_spwoutimp_status
        CHECK (status IN ('PARSED', 'CONFIRMED')),
    CONSTRAINT ck_spwoutimp_sheet_name
        CHECK (btrim(sheet_name) <> ''),
    CONSTRAINT ck_spwoutimp_source_document_no
        CHECK (
            source_document_no IS NULL
            OR (
                source_document_no = btrim(source_document_no)
                AND source_document_no <> ''
            )
        ),
    CONSTRAINT ck_spwoutimp_source_date_raw
        CHECK (
            source_date_raw IS NULL
            OR (
                source_date_raw = btrim(source_date_raw)
                AND source_date_raw <> ''
            )
        ),
    CONSTRAINT ck_spwoutimp_counts
        CHECK (row_count >= 0 AND error_count >= 0),
    CONSTRAINT ck_spwoutimp_confirmed_by
        CHECK (
            confirmed_by IS NULL
            OR (confirmed_by = btrim(confirmed_by) AND confirmed_by <> '')
        ),
    CONSTRAINT ck_spwoutimp_status_binding
        CHECK (
            (
                status = 'PARSED'
                AND created_order_id IS NULL
                AND confirmed_by IS NULL
                AND confirmed_at IS NULL
            )
            OR (
                status = 'CONFIRMED'
                AND created_order_id IS NOT NULL
                AND confirmed_by IS NOT NULL
                AND confirmed_at IS NOT NULL
                AND error_count = 0
                AND row_count >= 1
            )
        )
);

CREATE INDEX IF NOT EXISTS ix_spwoutimp_warehouse_page
    ON shipyard_prewarehouse_outbound_imports
        (warehouse_id, uploaded_at DESC, import_id DESC);

CREATE INDEX IF NOT EXISTS ix_spwoutimp_warehouse_status_page
    ON shipyard_prewarehouse_outbound_imports
        (warehouse_id, status, uploaded_at DESC, import_id DESC);

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_outbound_import_rows (
    row_id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    import_id                 UUID NOT NULL
                                  REFERENCES shipyard_prewarehouse_outbound_imports(import_id)
                                  ON DELETE CASCADE,
    source_row_no             INTEGER NOT NULL,
    sequence_no               TEXT,
    ship_no                   TEXT,
    pallet_no                 TEXT,
    material_spec             TEXT,
    requested_quantity        TEXT,
    unit                      TEXT,
    keeper                    TEXT,
    remark                    TEXT,
    raw_row_json              TEXT NOT NULL,
    error_json                TEXT NOT NULL DEFAULT '[]',
    created_order_line_id     UUID,
    CONSTRAINT uq_spwoutimp_row_source UNIQUE (import_id, source_row_no),
    CONSTRAINT uq_spwoutimp_row_order_line UNIQUE (created_order_line_id),
    CONSTRAINT fk_spwoutimp_row_order_line
        FOREIGN KEY (created_order_line_id)
        REFERENCES shipyard_prewarehouse_outbound_order_lines(line_id)
        ON DELETE RESTRICT,
    CONSTRAINT ck_spwoutimp_row_source
        CHECK (source_row_no > 0),
    CONSTRAINT ck_spwoutimp_row_raw_json
        CHECK (raw_row_json <> ''),
    CONSTRAINT ck_spwoutimp_row_error_json
        CHECK (error_json <> '')
);

CREATE INDEX IF NOT EXISTS ix_spwoutimp_row_import_source
    ON shipyard_prewarehouse_outbound_import_rows
        (import_id, source_row_no ASC, row_id ASC);

COMMENT ON TABLE shipyard_prewarehouse_outbound_imports
    IS 'B173 新出库 Excel 导入批：原文件字节、解析摘要与一次确认绑定';
COMMENT ON COLUMN shipyard_prewarehouse_outbound_imports.file_bytes
    IS '上传的原始 xlsx 字节，不重写工作簿、不入证据';
COMMENT ON COLUMN shipyard_prewarehouse_outbound_imports.file_sha256
    IS '原始上传字节 SHA-256；同仓唯一，已确认文件不得再次上传';
COMMENT ON COLUMN shipyard_prewarehouse_outbound_imports.row_count
    IS '有关键字段的数据行总数，包含有错误的行；不含空白/签名页脚';
COMMENT ON COLUMN shipyard_prewarehouse_outbound_imports.error_count
    IS '所有数据行错误条目总数；0 且有有效行才可确认';
COMMENT ON COLUMN shipyard_prewarehouse_outbound_imports.created_order_id
    IS '确认后生成的 B169 PENDING 出库单；未确认时为空';

COMMENT ON TABLE shipyard_prewarehouse_outbound_import_rows
    IS 'B173 导入行：保留 Excel 原行号、规范化字段、原始 JSON 与校验错误';
COMMENT ON COLUMN shipyard_prewarehouse_outbound_import_rows.raw_row_json
    IS '原始单元格值的 JSON 文本（保留原值，不做截断）';
COMMENT ON COLUMN shipyard_prewarehouse_outbound_import_rows.error_json
    IS '本行全部校验错误的 JSON 数组；空数组表示有效行';
COMMENT ON COLUMN shipyard_prewarehouse_outbound_import_rows.created_order_line_id
    IS '确认后绑定到本行生成的 B169 出库行；仅 CONFIRMED 批可非空';

COMMIT;

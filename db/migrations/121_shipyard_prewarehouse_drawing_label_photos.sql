-- 121: original drawing-group label photos (B154).
--
-- A photo belongs to one drawing-count session. It may be uploaded before a
-- registration (record_id IS NULL) and is bound to at most one whole-group
-- record in the same session/warehouse. The original bytes are stored as-is:
-- OCR and the UI read this row; neither QR decoding nor image rewriting is
-- part of this domain.
--
-- Re-running is safe: tables, indexes and comments are idempotent.

SET lock_timeout = '5s';
SET statement_timeout = '120s';

BEGIN;

-- Composite identities let the new table enforce both "record belongs to the
-- same session" and "session belongs to the same warehouse" in the database.
CREATE UNIQUE INDEX IF NOT EXISTS
    uq_shipyard_prewarehouse_drawing_count_record_session_identity
    ON shipyard_prewarehouse_drawing_count_records (record_id, session_id);

CREATE UNIQUE INDEX IF NOT EXISTS
    uq_shipyard_prewarehouse_drawing_count_session_wh_identity
    ON shipyard_prewarehouse_drawing_count_sessions (session_id, warehouse_id);

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_drawing_label_photos (
    photo_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    warehouse_id     INT NOT NULL REFERENCES warehouses(warehouse_id)
                         ON DELETE RESTRICT,
    session_id       UUID NOT NULL
                         REFERENCES shipyard_prewarehouse_drawing_count_sessions(session_id)
                         ON DELETE RESTRICT,
    record_id        UUID
                         REFERENCES shipyard_prewarehouse_drawing_count_records(record_id)
                         ON DELETE RESTRICT,
    file_name        VARCHAR(255) NOT NULL,
    content_type     VARCHAR(32) NOT NULL,
    file_size        BIGINT NOT NULL,
    file_sha256      CHAR(64) NOT NULL,
    file_bytes       BYTEA NOT NULL,
    uploaded_by      VARCHAR(100) NOT NULL,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT ck_shipyard_prewarehouse_drawing_label_photo_file_name
        CHECK (btrim(file_name) <> ''),
    CONSTRAINT ck_shipyard_prewarehouse_drawing_label_photo_content_type
        CHECK (content_type IN ('image/jpeg', 'image/png', 'image/webp')),
    CONSTRAINT ck_shipyard_prewarehouse_drawing_label_photo_file_size
        CHECK (file_size > 0 AND file_size <= 10485760),
    CONSTRAINT ck_shipyard_prewarehouse_drawing_label_photo_file_sha256
        CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT ck_shipyard_prewarehouse_drawing_label_photo_uploaded_by
        CHECK (btrim(uploaded_by) <> ''),
    CONSTRAINT fk_shipyard_prewarehouse_drawing_label_photo_session_wh
        FOREIGN KEY (session_id, warehouse_id)
        REFERENCES shipyard_prewarehouse_drawing_count_sessions
            (session_id, warehouse_id)
        ON DELETE RESTRICT,
    CONSTRAINT fk_shipyard_prewarehouse_drawing_label_photo_record_session
        FOREIGN KEY (record_id, session_id)
        REFERENCES shipyard_prewarehouse_drawing_count_records
            (record_id, session_id)
        ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS ix_shipyard_prewarehouse_drawing_label_photo_session
    ON shipyard_prewarehouse_drawing_label_photos
        (session_id, created_at, photo_id);

CREATE INDEX IF NOT EXISTS ix_shipyard_prewarehouse_drawing_label_photo_record
    ON shipyard_prewarehouse_drawing_label_photos
        (record_id, created_at, photo_id)
    WHERE record_id IS NOT NULL;

COMMENT ON TABLE shipyard_prewarehouse_drawing_label_photos
    IS '前置仓图号组清点吊牌整张原图；未登记时 record_id 为空，登记时只绑定一次';
COMMENT ON COLUMN shipyard_prewarehouse_drawing_label_photos.record_id
    IS '清点登记组 record_id；NULL 表示本会话内尚未绑定登记的草稿照片';
COMMENT ON COLUMN shipyard_prewarehouse_drawing_label_photos.file_sha256
    IS '原始上传字节的 SHA-256；不是 OCR 或重编码后图片的摘要';
COMMENT ON COLUMN shipyard_prewarehouse_drawing_label_photos.file_bytes
    IS '原样保存的整张照片字节，不裁剪、不重编码、不加水印';

COMMIT;

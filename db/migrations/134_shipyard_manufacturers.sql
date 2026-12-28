-- 134: prewarehouse manufacturer master data (B221).
--
-- A company-wide manufacturer directory (not warehouse scoped, no foreign
-- keys). This migration does not touch legacy vendors, import supplier text,
-- project bindings, OCR or any inventory/outbound table.
--
-- Re-running is safe: every new object has a unique name and is created only
-- when absent.

SET lock_timeout = '5s';
SET statement_timeout = '120s';

BEGIN;

CREATE TABLE IF NOT EXISTS shipyard_manufacturers (
    manufacturer_id  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name             VARCHAR(255) NOT NULL,
    contact_name     VARCHAR(100),
    phone            VARCHAR(50),
    address          VARCHAR(500),
    is_active        BOOLEAN NOT NULL DEFAULT TRUE,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT ck_shipyard_manufacturers_name
        CHECK (
            name = btrim(name)
            AND name !~ '^[[:space:]]'
            AND name !~ '[[:space:]]$'
            AND char_length(name) BETWEEN 1 AND 255
        ),
    CONSTRAINT ck_shipyard_manufacturers_contact_name
        CHECK (
            contact_name IS NULL
            OR (
                contact_name = btrim(contact_name)
                AND contact_name !~ '^[[:space:]]'
                AND contact_name !~ '[[:space:]]$'
                AND char_length(contact_name) BETWEEN 1 AND 100
            )
        ),
    CONSTRAINT ck_shipyard_manufacturers_phone
        CHECK (
            phone IS NULL
            OR (
                phone = btrim(phone)
                AND phone !~ '^[[:space:]]'
                AND phone !~ '[[:space:]]$'
                AND char_length(phone) BETWEEN 1 AND 50
            )
        ),
    CONSTRAINT ck_shipyard_manufacturers_address
        CHECK (
            address IS NULL
            OR (
                address = btrim(address)
                AND address !~ '^[[:space:]]'
                AND address !~ '[[:space:]]$'
                AND char_length(address) BETWEEN 1 AND 500
            )
        )
);

-- Names are unique case-insensitively (and the stored value is already
-- trimmed, so this is the trimmed comparison).
CREATE UNIQUE INDEX IF NOT EXISTS uq_shipyard_manufacturers_name_lower
    ON shipyard_manufacturers (lower(name));

-- Fixed list order: active first, then case-insensitive name, then id.
CREATE INDEX IF NOT EXISTS ix_shipyard_manufacturers_active_name
    ON shipyard_manufacturers (is_active DESC, lower(name), manufacturer_id);

COMMENT ON TABLE shipyard_manufacturers IS
    'B221 公司级厂家档案主数据，不分仓、无外键；停用仅置 is_active=false';
COMMENT ON COLUMN shipyard_manufacturers.manufacturer_id IS '厂家档案主键';
COMMENT ON COLUMN shipyard_manufacturers.name IS '厂家名称，trim 后非空，大小写不敏感全局唯一';
COMMENT ON COLUMN shipyard_manufacturers.contact_name IS '联系人，可空';
COMMENT ON COLUMN shipyard_manufacturers.phone IS '联系电话，可空';
COMMENT ON COLUMN shipyard_manufacturers.address IS '地址，可空';
COMMENT ON COLUMN shipyard_manufacturers.is_active IS '是否启用；停用不删除记录';
COMMENT ON COLUMN shipyard_manufacturers.created_at IS '创建时间，仅服务端当前时间';
COMMENT ON COLUMN shipyard_manufacturers.updated_at IS '最后更新时间，更新时刷新为 clock_timestamp()';

COMMIT;

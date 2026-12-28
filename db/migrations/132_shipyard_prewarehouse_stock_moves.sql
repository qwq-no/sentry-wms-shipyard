-- 132: append-only prewarehouse stock-object location moves (B207).
--
-- A move records that one complete in-stock object (pallet, drawing object or
-- manual object) is now at another current location. It does not alter
-- receipts, quantities, specifications, allocations or stock status. Re-running
-- is safe: the table, constraints, indexes, function and trigger are created
-- only once and every new object name is unique.

SET lock_timeout = '5s';
SET statement_timeout = '120s';

BEGIN;

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_stock_moves (
    move_id        UUID NOT NULL DEFAULT gen_random_uuid(),
    warehouse_id   INT NOT NULL,
    object_id      VARCHAR(128) NOT NULL,
    from_locations JSONB NOT NULL,
    to_location    VARCHAR(255) NOT NULL,
    note           VARCHAR(500) NOT NULL DEFAULT '',
    moved_by       VARCHAR(100) NOT NULL,
    moved_at       TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT pk_spw_stock_move PRIMARY KEY (move_id),
    CONSTRAINT fk_spw_stock_move_warehouse
        FOREIGN KEY (warehouse_id)
        REFERENCES warehouses(warehouse_id)
        ON DELETE RESTRICT,
    CONSTRAINT ck_spw_stock_move_object_id
        CHECK (object_id ~ '^(pallet|drawing|manual):[1-9][0-9]*:[0-9a-f]{32}$'),
    CONSTRAINT ck_spw_stock_move_warehouse_object
        CHECK (split_part(object_id, ':', 2) = warehouse_id::text),
    CONSTRAINT ck_spw_stock_move_from_locations
        CHECK (jsonb_typeof(from_locations) = 'array'),
    CONSTRAINT ck_spw_stock_move_to_location
        CHECK (
            to_location = btrim(to_location)
            AND char_length(to_location) BETWEEN 1 AND 255
        ),
    CONSTRAINT ck_spw_stock_move_note
        CHECK (
            note = btrim(note)
            AND char_length(note) <= 500
        ),
    CONSTRAINT ck_spw_stock_move_moved_by
        CHECK (
            moved_by = btrim(moved_by)
            AND char_length(moved_by) BETWEEN 1 AND 100
        )
);

CREATE INDEX IF NOT EXISTS ix_spw_stock_move_object_time
    ON shipyard_prewarehouse_stock_moves
        (warehouse_id, object_id, moved_at ASC, move_id ASC);

CREATE INDEX IF NOT EXISTS ix_spw_stock_move_warehouse_time
    ON shipyard_prewarehouse_stock_moves
        (warehouse_id, moved_at DESC, move_id DESC);

CREATE OR REPLACE FUNCTION shipyard_prewarehouse_stock_moves_append_only()
RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION
        'shipyard_prewarehouse_stock_moves is append-only: % is not allowed',
        TG_OP
        USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_shipyard_prewarehouse_stock_moves_append_only
    ON shipyard_prewarehouse_stock_moves;
CREATE TRIGGER trg_shipyard_prewarehouse_stock_moves_append_only
    BEFORE UPDATE OR DELETE ON shipyard_prewarehouse_stock_moves
    FOR EACH ROW
    EXECUTE FUNCTION shipyard_prewarehouse_stock_moves_append_only();

COMMENT ON TABLE shipyard_prewarehouse_stock_moves
    IS 'B207 前置仓库存对象整托/货池移库流水，只追加；最新一条决定当前有效库位';
COMMENT ON COLUMN shipyard_prewarehouse_stock_moves.object_id
    IS '规范 object_id：pallet|drawing|manual:<warehouse_id>:<32位hash>';
COMMENT ON COLUMN shipyard_prewarehouse_stock_moves.from_locations
    IS '移库前当前有效库位 JSON 数组（按字典序去重）；无库位时为 []';
COMMENT ON COLUMN shipyard_prewarehouse_stock_moves.to_location
    IS '移库后该对象唯一当前有效库位文本';
COMMENT ON COLUMN shipyard_prewarehouse_stock_moves.moved_at
    IS '数据库时钟记录的移库时间';

COMMIT;

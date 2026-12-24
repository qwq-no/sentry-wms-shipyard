-- 115: whole-group actual receipt for prewarehouse pallet groups (B133).
--
-- One pallet group can be receipted once. The receipt header is separate from
-- the legacy shipyard_* tables; actual quantities remain on the existing
-- prewarehouse item rows and inventory continues to be computed by the 114
-- generated column. Re-running this migration is safe.

SET lock_timeout = '5s';
SET statement_timeout = '120s';

BEGIN;

-- The composite foreign key below makes a receipt's warehouse match the
-- pallet group's warehouse at the database boundary, not only in the service.
CREATE UNIQUE INDEX IF NOT EXISTS uq_shipyard_prewarehouse_group_warehouse_identity
    ON shipyard_prewarehouse_pallet_groups (group_id, warehouse_id);

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_receipts (
    receipt_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    group_id       UUID NOT NULL,
    warehouse_id   INT NOT NULL REFERENCES warehouses(warehouse_id)
                       ON DELETE RESTRICT,
    received_by    VARCHAR(100) NOT NULL,
    received_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    note           TEXT,
    CONSTRAINT uq_shipyard_prewarehouse_receipt_group
        UNIQUE (group_id),
    CONSTRAINT fk_shipyard_prewarehouse_receipt_group_warehouse
        FOREIGN KEY (group_id, warehouse_id)
        REFERENCES shipyard_prewarehouse_pallet_groups (group_id, warehouse_id)
        ON DELETE RESTRICT,
    CONSTRAINT ck_shipyard_prewarehouse_receipt_received_by
        CHECK (btrim(received_by) <> '')
);

CREATE INDEX IF NOT EXISTS ix_shipyard_prewarehouse_receipt_warehouse
    ON shipyard_prewarehouse_receipts (warehouse_id, received_at DESC);

COMMENT ON TABLE shipyard_prewarehouse_receipts
    IS '有托盘前置仓整组实收头；同组只允许登记一次';
COMMENT ON COLUMN shipyard_prewarehouse_receipts.received_at
    IS '服务端写入实收的时间；不采用客户端提交值';
COMMENT ON COLUMN shipyard_prewarehouse_receipts.note
    IS '可选实收备注；不包含清单或凭证原始内容';

COMMIT;

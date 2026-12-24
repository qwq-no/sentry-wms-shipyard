-- 117: quantity-difference exceptions for prewarehouse actual receipts (B140).
--
-- One receipt can create at most one immutable OPEN exception per material
-- line. Quantities are snapshotted from the receipt comparison; nothing here
-- changes the item's actual/inventory/difference columns or the legacy
-- shipyard_* exception tables. Re-running this migration is safe.

SET lock_timeout = '5s';
SET statement_timeout = '120s';

BEGIN;

-- Composite foreign keys below make the exception's warehouse, group, item
-- and receipt agree at the database boundary. The primary keys already make
-- these indexes logically redundant, but PostgreSQL requires the referenced
-- column lists to have a unique index.
CREATE UNIQUE INDEX IF NOT EXISTS uq_shipyard_prewarehouse_item_group_identity
    ON shipyard_prewarehouse_items (item_id, group_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_shipyard_prewarehouse_receipt_identity
    ON shipyard_prewarehouse_receipts (receipt_id, group_id, warehouse_id);

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_exceptions (
    exception_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    warehouse_id          INT NOT NULL REFERENCES warehouses(warehouse_id)
                              ON DELETE RESTRICT,
    group_id              UUID NOT NULL,
    item_id               UUID NOT NULL,
    receipt_id            UUID NOT NULL,
    exception_type        VARCHAR(16) NOT NULL,
    listed_quantity       NUMERIC(18, 4) NOT NULL,
    actual_quantity       NUMERIC(18, 4) NOT NULL,
    difference_quantity   NUMERIC(18, 4) NOT NULL,
    status                VARCHAR(16) NOT NULL DEFAULT 'OPEN',
    created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_by            VARCHAR(100) NOT NULL,
    CONSTRAINT uq_shipyard_prewarehouse_exception_item
        UNIQUE (item_id),
    CONSTRAINT fk_shipyard_prewarehouse_exception_group_warehouse
        FOREIGN KEY (group_id, warehouse_id)
        REFERENCES shipyard_prewarehouse_pallet_groups (group_id, warehouse_id)
        ON DELETE RESTRICT,
    CONSTRAINT fk_shipyard_prewarehouse_exception_item_group
        FOREIGN KEY (item_id, group_id)
        REFERENCES shipyard_prewarehouse_items (item_id, group_id)
        ON DELETE RESTRICT,
    CONSTRAINT fk_shipyard_prewarehouse_exception_receipt
        FOREIGN KEY (receipt_id, group_id, warehouse_id)
        REFERENCES shipyard_prewarehouse_receipts
            (receipt_id, group_id, warehouse_id)
        ON DELETE RESTRICT,
    CONSTRAINT ck_shipyard_prewarehouse_exception_type
        CHECK (exception_type IN ('SHORTAGE', 'OVER')),
    CONSTRAINT ck_shipyard_prewarehouse_exception_status
        CHECK (status = 'OPEN'),
    CONSTRAINT ck_shipyard_prewarehouse_exception_quantities
        CHECK (listed_quantity > 0 AND actual_quantity >= 0),
    CONSTRAINT ck_shipyard_prewarehouse_exception_difference
        CHECK (difference_quantity = listed_quantity - actual_quantity),
    CONSTRAINT ck_shipyard_prewarehouse_exception_sign
        CHECK (
            (
                exception_type = 'SHORTAGE'
                AND listed_quantity > actual_quantity
                AND difference_quantity > 0
            )
            OR (
                exception_type = 'OVER'
                AND listed_quantity < actual_quantity
                AND difference_quantity < 0
            )
        ),
    CONSTRAINT ck_shipyard_prewarehouse_exception_created_by
        CHECK (btrim(created_by) <> '')
);

CREATE INDEX IF NOT EXISTS ix_shipyard_prewarehouse_exception_warehouse_created
    ON shipyard_prewarehouse_exceptions
        (warehouse_id, created_at DESC, exception_id);

CREATE INDEX IF NOT EXISTS ix_shipyard_prewarehouse_exception_type_created
    ON shipyard_prewarehouse_exceptions
        (warehouse_id, exception_type, created_at DESC, exception_id);

CREATE INDEX IF NOT EXISTS ix_shipyard_prewarehouse_exception_group_created
    ON shipyard_prewarehouse_exceptions
        (warehouse_id, group_id, created_at DESC, exception_id);

COMMENT ON TABLE shipyard_prewarehouse_exceptions
    IS '前置仓整组实收自动生成的逐条数量差异异常；B140 只读，不提供处置';
COMMENT ON COLUMN shipyard_prewarehouse_exceptions.difference_quantity
    IS '清单数量 - 实收数量（带符号；SHORTAGE 为正，OVER 为负）';
COMMENT ON COLUMN shipyard_prewarehouse_exceptions.status
    IS 'B140 只生成 OPEN；处置状态另批设计';
COMMENT ON COLUMN shipyard_prewarehouse_exceptions.created_by
    IS '生成异常的实收登录用户名';
COMMENT ON COLUMN shipyard_prewarehouse_exceptions.created_at
    IS '与对应实收同一事务时间';

COMMIT;

-- 110: inbound stage 2 assignment and batch finalization (B103).
--
-- Stage 1 scan pallets now receive a supervisor allocation/classification.
-- Batch finalization turns qualified pallets into formal pallets, receipts,
-- stock ledger rows and updates ticket quantities; every other outcome is
-- recorded in the new stage 2 exception table. Old receipt exceptions and old
-- pallet semantics stay untouched. Re-running is safe.

SET lock_timeout = '5s';
SET statement_timeout = '120s';

BEGIN;

ALTER TABLE shipyard_receipt_batches
    ADD COLUMN IF NOT EXISTS finalized_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS finalized_by VARCHAR(100),
    ADD COLUMN IF NOT EXISTS finalization_result JSONB;

DO $$
BEGIN
    ALTER TABLE shipyard_receipt_batches
        DROP CONSTRAINT IF EXISTS shipyard_receipt_batch_status;
    ALTER TABLE shipyard_receipt_batches
        ADD CONSTRAINT shipyard_receipt_batch_status
        CHECK (status IN ('OPEN', 'VOID', 'FINALIZED'));
END $$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conname = 'shipyard_receipt_batch_finalized'
    ) THEN
        ALTER TABLE shipyard_receipt_batches
            ADD CONSTRAINT shipyard_receipt_batch_finalized
            CHECK (
                (
                    status = 'FINALIZED'
                    AND finalized_at IS NOT NULL
                    AND finalized_by IS NOT NULL
                )
                OR (
                    status <> 'FINALIZED'
                    AND finalized_at IS NULL
                    AND finalized_by IS NULL
                )
            );
    END IF;
END $$;

ALTER TABLE shipyard_pallet_units
    ADD COLUMN IF NOT EXISTS actual_quantity INTEGER,
    ADD COLUMN IF NOT EXISTS scan_pallet_id UUID
        REFERENCES shipyard_inbound_scan_pallets(scan_id)
        ON DELETE SET NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conname = 'shipyard_pallet_actual_quantity'
    ) THEN
        ALTER TABLE shipyard_pallet_units
            ADD CONSTRAINT shipyard_pallet_actual_quantity
            CHECK (actual_quantity IS NULL OR actual_quantity > 0);
    END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_shipyard_pallet_scan_pallet
    ON shipyard_pallet_units (scan_pallet_id)
    WHERE scan_pallet_id IS NOT NULL;

ALTER TABLE shipyard_inbound_scan_pallets
    ADD COLUMN IF NOT EXISTS allocation_type VARCHAR(16);

DO $$
BEGIN
    ALTER TABLE shipyard_inbound_scan_pallets
        DROP CONSTRAINT IF EXISTS shipyard_inbound_scan_allocation_type;
    ALTER TABLE shipyard_inbound_scan_pallets
        ADD CONSTRAINT shipyard_inbound_scan_allocation_type
        CHECK (
            allocation_type IS NULL
            OR (
                allocation_type IN ('NORMAL', 'OVER')
                AND ticket_id IS NOT NULL
            )
            OR (
                allocation_type = 'NO_TICKET'
                AND ticket_id IS NULL
            )
        );
END $$;

CREATE TABLE IF NOT EXISTS shipyard_inbound_exceptions (
    exception_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    batch_id             UUID NOT NULL
                             REFERENCES shipyard_receipt_batches(batch_id)
                             ON DELETE RESTRICT,
    warehouse_id         INT NOT NULL
                             REFERENCES warehouses(warehouse_id)
                             ON DELETE RESTRICT,
    exception_type       VARCHAR(16) NOT NULL,
    ticket_id            UUID
                             REFERENCES shipyard_cargo_tickets(ticket_id)
                             ON DELETE RESTRICT,
    scan_pallet_id       UUID
                             REFERENCES shipyard_inbound_scan_pallets(scan_id)
                             ON DELETE SET NULL,
    no_ticket_group_id   UUID,
    tag_suffix           VARCHAR(32),
    actual_quantity      INTEGER,
    quantity             NUMERIC(18,3) NOT NULL,
    quality_status       VARCHAR(16),
    location_bin_id      INT REFERENCES bins(bin_id) ON DELETE RESTRICT,
    location_path_snapshot VARCHAR(255),
    status               VARCHAR(16) NOT NULL DEFAULT 'OPEN',
    handling_method      VARCHAR(32),
    note                 VARCHAR(500),
    created_by           VARCHAR(100) NOT NULL,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    processed_by         VARCHAR(100),
    processed_at         TIMESTAMPTZ,
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    audit_log_id         BIGINT,
    CONSTRAINT shipyard_inbound_exception_type
        CHECK (exception_type IN (
            'SHORTAGE', 'OVER', 'UNQUALIFIED', 'NO_TICKET'
        )),
    CONSTRAINT shipyard_inbound_exception_status
        CHECK (status IN ('OPEN', 'PROCESSED')),
    CONSTRAINT shipyard_inbound_exception_quantity
        CHECK (quantity > 0),
    CONSTRAINT shipyard_inbound_exception_actual_quantity
        CHECK (actual_quantity IS NULL OR actual_quantity > 0),
    CONSTRAINT shipyard_inbound_exception_quality
        CHECK (
            quality_status IS NULL
            OR quality_status IN ('QUALIFIED', 'UNQUALIFIED')
        ),
    CONSTRAINT shipyard_inbound_exception_no_ticket_group
        CHECK (
            exception_type <> 'NO_TICKET'
            OR no_ticket_group_id IS NOT NULL
        ),
    CONSTRAINT shipyard_inbound_exception_created_by
        CHECK (btrim(created_by) <> ''),
    CONSTRAINT shipyard_inbound_exception_processed
        CHECK (
            (
                status = 'PROCESSED'
                AND processed_at IS NOT NULL
                AND processed_by IS NOT NULL
            )
            OR (
                status = 'OPEN'
                AND processed_at IS NULL
                AND processed_by IS NULL
            )
        )
);

-- audit_log is append-only and the test harness TRUNCATEs it between runs;
-- keep the audit id as a plain reference without a blocking foreign key.
ALTER TABLE shipyard_inbound_exceptions
    DROP CONSTRAINT IF EXISTS shipyard_inbound_exceptions_audit_log_id_fkey;

CREATE INDEX IF NOT EXISTS ix_shipyard_inbound_exception_batch
    ON shipyard_inbound_exceptions (batch_id, created_at);

CREATE INDEX IF NOT EXISTS ix_shipyard_inbound_exception_ticket
    ON shipyard_inbound_exceptions (ticket_id, status, created_at)
    WHERE ticket_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS ix_shipyard_inbound_exception_warehouse
    ON shipyard_inbound_exceptions (warehouse_id, status, exception_type);

CREATE UNIQUE INDEX IF NOT EXISTS uq_shipyard_inbound_exception_scan
    ON shipyard_inbound_exceptions (scan_pallet_id)
    WHERE scan_pallet_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_shipyard_inbound_exception_open_shortage
    ON shipyard_inbound_exceptions (ticket_id)
    WHERE exception_type = 'SHORTAGE'
      AND status = 'OPEN'
      AND ticket_id IS NOT NULL;

COMMENT ON TABLE shipyard_receipt_batches IS
    'B101/B103：入库阶段 1 收货批次；FINALIZED 表示阶段 2 已最终入账';
COMMENT ON COLUMN shipyard_receipt_batches.finalization_result IS
    'B103：最终入账返回快照，用于重复提交幂等返回';
COMMENT ON TABLE shipyard_inbound_scan_pallets IS
    'B101/B103：入库阶段 1 扫描托盘登记；allocation_type 为阶段 2 分类';
COMMENT ON COLUMN shipyard_inbound_scan_pallets.allocation_type IS
    'B103：NORMAL/OVER/NO_TICKET；NULL 表示尚未分类';
COMMENT ON TABLE shipyard_pallet_units IS
    '正式托盘；B103 增加 actual_quantity 与阶段 1 扫描记录关联';
COMMENT ON COLUMN shipyard_pallet_units.actual_quantity IS
    'B103：阶段 2 生成正式托盘时的整托实际件数；旧数据为空';
COMMENT ON COLUMN shipyard_pallet_units.scan_pallet_id IS
    'B103：生成该正式托盘的阶段 1 扫描记录';
COMMENT ON TABLE shipyard_inbound_exceptions IS
    'B103：入库阶段 2 异常/无票组根记录（SHORTAGE/OVER/UNQUALIFIED/NO_TICKET）';
COMMENT ON COLUMN shipyard_inbound_exceptions.no_ticket_group_id IS
    'B103：无票组标识；同批次无票托盘共用批次 ID，后续可认领';

COMMIT;

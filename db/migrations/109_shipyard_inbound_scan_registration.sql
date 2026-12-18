-- 109: inbound stage 1 scan batches and unassigned pallet registration (B101).
--
-- Stage 1 records what was physically scanned before any ticket/pallet/inventory
-- allocation happens. A receipt batch belongs to one warehouse and either points
-- at an inbound manifest or is a no-ticket batch. Scan pallets hold the actual
-- quantity, quality, suffix and optional physical bin; they are not formal
-- pallets and never touch inventory.
--
-- Photos/OCR evidence must survive without a ticket. `shipyard_photos.ticket_id`
-- is already nullable (mig 105); this migration anchors scan photos to the
-- receipt batch through `receipt_batch_id`, so the existing "one anchor" photo
-- invariant stays intact instead of allowing orphan photos.
--
-- Historical rows are untouched. Re-running is safe (IF NOT EXISTS / OR REPLACE).

SET lock_timeout = '5s';
SET statement_timeout = '120s';

BEGIN;

CREATE TABLE IF NOT EXISTS shipyard_receipt_batches (
    batch_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    warehouse_id      INT NOT NULL REFERENCES warehouses(warehouse_id)
                          ON DELETE RESTRICT,
    manifest_id       UUID REFERENCES shipyard_inbound_manifests(manifest_id)
                          ON DELETE RESTRICT,
    source            VARCHAR(16) NOT NULL,
    status            VARCHAR(16) NOT NULL DEFAULT 'OPEN',
    delivery_note_no  VARCHAR(128),
    arrival_date      DATE,
    created_by        VARCHAR(100) NOT NULL,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT shipyard_receipt_batch_source
        CHECK (source IN ('MANIFEST', 'NO_TICKET')),
    CONSTRAINT shipyard_receipt_batch_status
        CHECK (status IN ('OPEN', 'VOID')),
    CONSTRAINT shipyard_receipt_batch_manifest_source
        CHECK (
            (source = 'MANIFEST' AND manifest_id IS NOT NULL)
            OR (source = 'NO_TICKET' AND manifest_id IS NULL)
        ),
    CONSTRAINT shipyard_receipt_batch_created_by
        CHECK (btrim(created_by) <> ''),
    CONSTRAINT shipyard_receipt_batch_delivery_note
        CHECK (delivery_note_no IS NULL OR btrim(delivery_note_no) <> '')
);

CREATE INDEX IF NOT EXISTS ix_shipyard_receipt_batch_warehouse
    ON shipyard_receipt_batches (warehouse_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS ix_shipyard_receipt_batch_manifest
    ON shipyard_receipt_batches (manifest_id, created_at DESC)
    WHERE manifest_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS shipyard_inbound_scan_pallets (
    scan_id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    batch_id          UUID NOT NULL
                          REFERENCES shipyard_receipt_batches(batch_id)
                          ON DELETE RESTRICT,
    warehouse_id      INT NOT NULL REFERENCES warehouses(warehouse_id)
                          ON DELETE RESTRICT,
    ticket_id         UUID REFERENCES shipyard_cargo_tickets(ticket_id)
                          ON DELETE SET NULL,
    tag_suffix        VARCHAR(32),
    actual_quantity   INTEGER NOT NULL,
    quality_status    VARCHAR(16) NOT NULL,
    quality_reason    VARCHAR(500),
    quality_source    VARCHAR(32) NOT NULL DEFAULT 'MANUAL',
    photo_id          UUID NOT NULL REFERENCES shipyard_photos(photo_id)
                          ON DELETE RESTRICT,
    recognition_id    UUID NOT NULL
                          REFERENCES shipyard_label_recognitions(recognition_id)
                          ON DELETE RESTRICT,
    scanned_by        VARCHAR(100) NOT NULL,
    scanned_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    physical_bin_id   INT REFERENCES bins(bin_id) ON DELETE RESTRICT,
    status            VARCHAR(16) NOT NULL DEFAULT 'SCANNED',
    note              VARCHAR(500),
    CONSTRAINT shipyard_inbound_scan_actual_quantity
        CHECK (actual_quantity > 0),
    CONSTRAINT shipyard_inbound_scan_quality_status
        CHECK (quality_status IN ('QUALIFIED', 'UNQUALIFIED')),
    CONSTRAINT shipyard_inbound_scan_quality_source
        CHECK (btrim(quality_source) <> ''),
    CONSTRAINT shipyard_inbound_scan_quality_reason
        CHECK (quality_reason IS NULL OR btrim(quality_reason) <> ''),
    CONSTRAINT shipyard_inbound_scan_tag_suffix
        CHECK (
            tag_suffix IS NULL
            OR tag_suffix ~ '^[0-9]*[1-9][0-9]*-[0-9]*[1-9][0-9]*$'
        ),
    CONSTRAINT shipyard_inbound_scan_status
        CHECK (status IN ('SCANNED', 'VOID')),
    CONSTRAINT shipyard_inbound_scan_scanned_by
        CHECK (btrim(scanned_by) <> ''),
    CONSTRAINT shipyard_inbound_scan_note
        CHECK (note IS NULL OR btrim(note) <> '')
);

CREATE INDEX IF NOT EXISTS ix_shipyard_inbound_scan_pallet_batch
    ON shipyard_inbound_scan_pallets (batch_id, scanned_at, scan_id);

CREATE INDEX IF NOT EXISTS ix_shipyard_inbound_scan_pallet_warehouse
    ON shipyard_inbound_scan_pallets (warehouse_id, status, scanned_at DESC);

CREATE INDEX IF NOT EXISTS ix_shipyard_inbound_scan_pallet_suffix
    ON shipyard_inbound_scan_pallets (warehouse_id, tag_suffix)
    WHERE tag_suffix IS NOT NULL;

-- Keep an already-created table in sync with the shared tag-suffix
-- normalizer, which keeps leading zeros but requires both parts to be > 0.
DO $$
BEGIN
    ALTER TABLE shipyard_inbound_scan_pallets
        DROP CONSTRAINT IF EXISTS shipyard_inbound_scan_tag_suffix;
    ALTER TABLE shipyard_inbound_scan_pallets
        ADD CONSTRAINT shipyard_inbound_scan_tag_suffix
        CHECK (
            tag_suffix IS NULL
            OR tag_suffix ~ '^[0-9]*[1-9][0-9]*-[0-9]*[1-9][0-9]*$'
        );
END $$;

-- B101: no-ticket OCR evidence. The recognition no longer requires a cargo
-- ticket; scan pallets carry the explicit link through recognition_id.
ALTER TABLE shipyard_label_recognitions
    ALTER COLUMN ticket_id DROP NOT NULL;

-- B101: scan photo anchor. A photo still needs exactly one anchor: cargo
-- ticket, outbound order (mig 105) or receipt batch.
ALTER TABLE shipyard_photos
    ADD COLUMN IF NOT EXISTS receipt_batch_id UUID
        REFERENCES shipyard_receipt_batches(batch_id)
        ON DELETE RESTRICT;

DO $$
BEGIN
    ALTER TABLE shipyard_photos
        DROP CONSTRAINT IF EXISTS shipyard_photo_anchor;
    ALTER TABLE shipyard_photos
        ADD CONSTRAINT shipyard_photo_anchor
        CHECK (
            ticket_id IS NOT NULL
            OR outbound_order_id IS NOT NULL
            OR receipt_batch_id IS NOT NULL
        );
END $$;

CREATE INDEX IF NOT EXISTS ix_shipyard_photo_receipt_batch
    ON shipyard_photos (receipt_batch_id, created_at)
    WHERE receipt_batch_id IS NOT NULL;

CREATE OR REPLACE FUNCTION shipyard_photos_receipt_batch_immutable()
RETURNS trigger AS $$
BEGIN
    IF NEW.receipt_batch_id IS DISTINCT FROM OLD.receipt_batch_id THEN
        RAISE EXCEPTION
            'shipyard_photos.receipt_batch_id is immutable (B101)'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS shipyard_photos_receipt_batch ON shipyard_photos;
CREATE TRIGGER shipyard_photos_receipt_batch
    BEFORE UPDATE ON shipyard_photos
    FOR EACH ROW EXECUTE FUNCTION shipyard_photos_receipt_batch_immutable();

COMMENT ON TABLE shipyard_receipt_batches IS
    'B101：入库阶段 1 收货批次；关联清单或无票，不写库存';
COMMENT ON TABLE shipyard_inbound_scan_pallets IS
    'B101：入库阶段 1 扫描托盘登记；正式票货/托盘/库存在阶段 2 才创建';
COMMENT ON COLUMN shipyard_photos.receipt_batch_id IS
    'B101：阶段 1 扫描照片所属收货批次；无票货照片的锚点';
COMMENT ON COLUMN shipyard_label_recognitions.ticket_id IS
    'B101：票货识别必填；阶段 1 无票扫描识别可为 NULL';

COMMIT;

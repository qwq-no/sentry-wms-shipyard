-- 130: prewarehouse daily needs, delivery master data, applications and history (B194).
--
-- The daily need is a separate aggregate. This migration does not alter any
-- outbound order, legacy ticket, inventory or stock-ledger table.
--
-- Re-running is safe: every object uses IF NOT EXISTS and no existing object
-- is replaced or dropped.

SET lock_timeout = '5s';
SET statement_timeout = '120s';

BEGIN;

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_delivery_resources (
    resource_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    warehouse_id  INT NOT NULL REFERENCES warehouses(warehouse_id)
                       ON DELETE RESTRICT,
    name          VARCHAR(100) NOT NULL,
    remark        VARCHAR(500),
    is_active     BOOLEAN NOT NULL DEFAULT TRUE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT ck_spwdr_name
        CHECK (name = btrim(name) AND name <> '')
);

CREATE INDEX IF NOT EXISTS ix_spwdr_wh_active
    ON shipyard_prewarehouse_delivery_resources (warehouse_id, is_active);

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_delivery_workers (
    worker_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    warehouse_id  INT NOT NULL REFERENCES warehouses(warehouse_id)
                       ON DELETE RESTRICT,
    name          VARCHAR(100) NOT NULL,
    remark        VARCHAR(500),
    is_active     BOOLEAN NOT NULL DEFAULT TRUE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT ck_spwdw_name
        CHECK (name = btrim(name) AND name <> '')
);

CREATE INDEX IF NOT EXISTS ix_spwdw_wh_active
    ON shipyard_prewarehouse_delivery_workers (warehouse_id, is_active);

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_daily_needs (
    need_id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    warehouse_id         INT NOT NULL REFERENCES warehouses(warehouse_id)
                             ON DELETE RESTRICT,
    version              INT NOT NULL DEFAULT 1,
    ship_no              VARCHAR(255) NOT NULL,
    section_no           VARCHAR(255),
    pallet_no            VARCHAR(255) NOT NULL,
    pallet_name          VARCHAR(255),
    work_order_status    VARCHAR(100),
    applicant_name       VARCHAR(100),
    department           VARCHAR(255),
    delivery_address     VARCHAR(500),
    contact_name         VARCHAR(100),
    contact_phone        VARCHAR(100),
    demand_window_text   VARCHAR(255),
    arrival_status       VARCHAR(100),
    confirmation_status  VARCHAR(100),
    confirmed_by         VARCHAR(100),
    completed_at         TIMESTAMPTZ,
    application_status   VARCHAR(20) NOT NULL DEFAULT 'DRAFT',
    attempt_no           INT NOT NULL DEFAULT 0,
    submitted_by         VARCHAR(100),
    submitted_at         TIMESTAMPTZ,
    decided_by           VARCHAR(100),
    decided_at           TIMESTAMPTZ,
    decision_note        VARCHAR(500),
    rejection_reason     VARCHAR(500),
    created_by           VARCHAR(100) NOT NULL,
    updated_by           VARCHAR(100) NOT NULL,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT ck_spwdn_version CHECK (version > 0),
    CONSTRAINT ck_spwdn_attempt_no CHECK (attempt_no >= 0),
    CONSTRAINT ck_spwdn_ship_no
        CHECK (ship_no = btrim(ship_no) AND ship_no <> ''),
    CONSTRAINT ck_spwdn_pallet_no
        CHECK (pallet_no = btrim(pallet_no) AND pallet_no <> ''),
    CONSTRAINT ck_spwdn_application_status
        CHECK (application_status IN ('DRAFT', 'PENDING', 'APPROVED', 'REJECTED'))
);

CREATE INDEX IF NOT EXISTS ix_spwdn_wh_created
    ON shipyard_prewarehouse_daily_needs (warehouse_id, created_at DESC, need_id DESC);

CREATE INDEX IF NOT EXISTS ix_spwdn_wh_application_status
    ON shipyard_prewarehouse_daily_needs (warehouse_id, application_status);

-- Current (draft/rejected) pair selection. Names are read live from the two
-- master tables while the selection is editable.
CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_daily_need_assignments (
    need_id      UUID NOT NULL REFERENCES shipyard_prewarehouse_daily_needs(need_id)
                         ON DELETE RESTRICT,
    line_no      INT NOT NULL,
    resource_id  UUID NOT NULL REFERENCES shipyard_prewarehouse_delivery_resources(resource_id)
                         ON DELETE RESTRICT,
    worker_id    UUID NOT NULL REFERENCES shipyard_prewarehouse_delivery_workers(worker_id)
                         ON DELETE RESTRICT,
    PRIMARY KEY (need_id, line_no),
    CONSTRAINT uq_spwdna_need_pair UNIQUE (need_id, resource_id, worker_id),
    CONSTRAINT ck_spwdna_line_no CHECK (line_no > 0)
);

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_daily_need_applications (
    application_id    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    need_id           UUID NOT NULL REFERENCES shipyard_prewarehouse_daily_needs(need_id)
                           ON DELETE RESTRICT,
    attempt_no        INT NOT NULL,
    status            VARCHAR(20) NOT NULL,
    submitted_by      VARCHAR(100) NOT NULL,
    submitted_at      TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    decided_by        VARCHAR(100),
    decided_at        TIMESTAMPTZ,
    decision_note     VARCHAR(500),
    rejection_reason  VARCHAR(500),
    created_at        TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT uq_spwdn_application_attempt UNIQUE (need_id, attempt_no),
    CONSTRAINT ck_spwdn_application_attempt_no CHECK (attempt_no > 0),
    CONSTRAINT ck_spwdn_application_status
        CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED'))
);

CREATE INDEX IF NOT EXISTS ix_spwdn_application_need
    ON shipyard_prewarehouse_daily_need_applications (need_id, attempt_no);

-- Immutable selection snapshot for each submission attempt. Names are copied
-- at submit time and are never joined back to the mutable master rows.
CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_daily_need_application_assignments (
    application_id  UUID NOT NULL REFERENCES shipyard_prewarehouse_daily_need_applications(application_id)
                         ON DELETE RESTRICT,
    line_no         INT NOT NULL,
    resource_id     UUID NOT NULL REFERENCES shipyard_prewarehouse_delivery_resources(resource_id)
                         ON DELETE RESTRICT,
    worker_id       UUID NOT NULL REFERENCES shipyard_prewarehouse_delivery_workers(worker_id)
                         ON DELETE RESTRICT,
    resource_name   VARCHAR(100) NOT NULL,
    worker_name     VARCHAR(100) NOT NULL,
    PRIMARY KEY (application_id, line_no),
    CONSTRAINT uq_spwdnaa_application_pair UNIQUE (application_id, resource_id, worker_id),
    CONSTRAINT ck_spwdnaa_line_no CHECK (line_no > 0)
);

CREATE TABLE IF NOT EXISTS shipyard_prewarehouse_daily_need_history (
    history_id    BIGSERIAL PRIMARY KEY,
    need_id       UUID NOT NULL REFERENCES shipyard_prewarehouse_daily_needs(need_id)
                       ON DELETE RESTRICT,
    type          VARCHAR(40) NOT NULL,
    actor_id      INT NOT NULL,
    actor_name    VARCHAR(100) NOT NULL,
    at            TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    from_status   VARCHAR(20),
    to_status     VARCHAR(20),
    changes       JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS ix_spwdn_history_need_at
    ON shipyard_prewarehouse_daily_need_history (need_id, at, history_id);

COMMIT;

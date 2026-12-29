import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import DataTable from '../components/DataTable.jsx';
import Modal from '../components/Modal.jsx';
import MultiSelectFilter from '../components/MultiSelectFilter.jsx';
import PageHeader from '../components/PageHeader.jsx';
import { useAuth } from '../auth.jsx';
import { api } from '../api.js';
import { formatDateTime } from '../utils/shipyardDisplay.js';
import {
  MANUFACTURER_FIELDS,
  MANUFACTURER_LIMITS,
  PREWAREHOUSE_MANUFACTURERS_PATH,
  buildManufacturerValues,
  canReadManufacturers,
  canWriteManufacturers,
  loadManufacturers,
  readManufacturerErrorDetails,
  validateManufacturerValues,
} from '../utils/prewarehouseManufacturers.js';

const SETTABLE_FIELDS = [...MANUFACTURER_FIELDS, 'is_active'];

function displayValue(t, value) {
  if (value === null || value === undefined || value === '') {
    return t('shipyardPrewarehouse.manufacturers.noValue');
  }
  return String(value);
}

function fieldErrorText(t, code, field) {
  const label = t(`shipyardPrewarehouse.manufacturers.fields.${field}`);
  if (code === 'required') return t('shipyardPrewarehouse.manufacturers.form.nameRequired');
  if (code === 'tooLong') {
    return t('shipyardPrewarehouse.manufacturers.form.tooLong', {
      field: label,
      max: MANUFACTURER_LIMITS[field],
    });
  }
  if (code === 'nul') return t('shipyardPrewarehouse.manufacturers.form.nul', { field: label });
  if (code === 'nameExists') return t('shipyardPrewarehouse.manufacturers.form.nameExists');
  if (code === 'fieldInvalid') {
    return t('shipyardPrewarehouse.manufacturers.form.fieldInvalid', { field: label });
  }
  return '';
}

function formErrorText(t, code) {
  if (code === 'authError') return t('shipyardPrewarehouse.manufacturers.form.authError');
  if (code === 'forbidden') return t('shipyardPrewarehouse.manufacturers.form.forbidden');
  return t('shipyardPrewarehouse.manufacturers.form.saveError');
}

function ManufacturerFormModal({ mode, item, onClose, onSaved, onNotFound }) {
  const { t } = useTranslation();
  const isEdit = mode === 'edit';
  const [values, setValues] = useState(() => buildManufacturerValues(
    isEdit ? item : { is_active: true },
  ));
  const [errors, setErrors] = useState({});
  const [formError, setFormError] = useState(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const mountedRef = useRef(true);
  const nameRef = useRef(null);
  const contactRef = useRef(null);
  const phoneRef = useRef(null);
  const addressRef = useRef(null);
  const activeRef = useRef(null);

  useEffect(() => () => {
    mountedRef.current = false;
  }, []);

  function focusField(field) {
    const refs = {
      name: nameRef,
      contact_name: contactRef,
      phone: phoneRef,
      address: addressRef,
      is_active: activeRef,
    };
    refs[field]?.current?.focus();
  }

  function setField(field, value) {
    setValues((previous) => ({ ...previous, [field]: value }));
    setErrors((previous) => {
      if (!previous[field]) return previous;
      const next = { ...previous };
      delete next[field];
      return next;
    });
    setFormError(null);
  }

  async function submit() {
    if (savingRef.current) return;
    const validation = validateManufacturerValues(values, { mode, original: item });
    if (!validation.ok) {
      setErrors(validation.errors);
      setFormError(null);
      focusField(MANUFACTURER_FIELDS.find((field) => validation.errors[field]));
      return;
    }
    if (isEdit && !validation.changed) {
      onClose();
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setErrors({});
    setFormError(null);
    try {
      const response = isEdit
        ? await api.patch(
          `${PREWAREHOUSE_MANUFACTURERS_PATH}/${encodeURIComponent(item.manufacturer_id)}`,
          validation.payload,
        )
        : await api.post(PREWAREHOUSE_MANUFACTURERS_PATH, validation.payload);
      if (!response?.ok) {
        const status = response?.status ?? 0;
        if (status === 409) {
          const details = await readManufacturerErrorDetails(response);
          if (details.reason === 'NAME_EXISTS' || details.reason === null) {
            if (mountedRef.current) {
              setErrors({ name: 'nameExists' });
              focusField('name');
            }
          } else if (mountedRef.current) {
            setFormError('saveError');
          }
        } else if (status === 422) {
          const details = await readManufacturerErrorDetails(response);
          if (details.field && SETTABLE_FIELDS.includes(details.field)) {
            if (mountedRef.current) {
              setErrors({ [details.field]: 'fieldInvalid' });
              focusField(details.field);
            }
          } else if (mountedRef.current) {
            setFormError('saveError');
          }
        } else if (status === 404) {
          onNotFound();
        } else if (status === 401) {
          if (mountedRef.current) setFormError('authError');
        } else if (status === 403) {
          if (mountedRef.current) setFormError('forbidden');
        } else if (mountedRef.current) {
          setFormError('saveError');
        }
        return;
      }
      onSaved();
    } catch {
      if (mountedRef.current) setFormError('saveError');
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  }

  return (
    <Modal
      title={isEdit
        ? t('shipyardPrewarehouse.manufacturers.form.editTitle')
        : t('shipyardPrewarehouse.manufacturers.form.createTitle')}
      onClose={saving ? undefined : onClose}
      disableClose={saving}
      footer={(
        <>
          <button
            type="button"
            className="btn"
            onClick={onClose}
            disabled={saving}
            data-testid="manufacturers-cancel"
          >
            {t('shipyardPrewarehouse.manufacturers.form.cancel')}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={submit}
            disabled={saving}
            data-testid="manufacturers-save"
          >
            {saving
              ? t('shipyardPrewarehouse.manufacturers.form.saving')
              : t('shipyardPrewarehouse.manufacturers.form.save')}
          </button>
        </>
      )}
    >
      <div className="shipyard-manufacturers-form" data-testid="manufacturers-form">
        {formError && (
          <div
            className="shipyard-notice shipyard-notice-error"
            role="alert"
            data-testid="manufacturers-form-error"
          >
            {formErrorText(t, formError)}
          </div>
        )}
        <div className="form-group">
          <label htmlFor="manufacturer-name">
            {t('shipyardPrewarehouse.manufacturers.fields.name')}
            <span className="shipyard-manufacturers-required" aria-hidden="true"> *</span>
          </label>
          <input
            id="manufacturer-name"
            ref={nameRef}
            className="form-input"
            type="text"
            autoComplete="off"
            value={values.name}
            onChange={(event) => setField('name', event.target.value)}
            aria-invalid={errors.name ? 'true' : undefined}
            aria-describedby={errors.name ? 'manufacturer-error-name' : undefined}
            data-testid="manufacturers-field-name"
          />
          {errors.name && (
            <p
              id="manufacturer-error-name"
              className="shipyard-manufacturers-field-error"
              role="alert"
              data-testid="manufacturers-error-name"
            >
              {fieldErrorText(t, errors.name, 'name')}
            </p>
          )}
        </div>
        <div className="form-group">
          <label htmlFor="manufacturer-contact">
            {t('shipyardPrewarehouse.manufacturers.fields.contact_name')}
          </label>
          <input
            id="manufacturer-contact"
            ref={contactRef}
            className="form-input"
            type="text"
            autoComplete="off"
            value={values.contact_name}
            onChange={(event) => setField('contact_name', event.target.value)}
            aria-invalid={errors.contact_name ? 'true' : undefined}
            aria-describedby={errors.contact_name ? 'manufacturer-error-contact_name' : undefined}
            data-testid="manufacturers-field-contact_name"
          />
          {errors.contact_name && (
            <p
              id="manufacturer-error-contact_name"
              className="shipyard-manufacturers-field-error"
              role="alert"
              data-testid="manufacturers-error-contact_name"
            >
              {fieldErrorText(t, errors.contact_name, 'contact_name')}
            </p>
          )}
        </div>
        <div className="form-group">
          <label htmlFor="manufacturer-phone">
            {t('shipyardPrewarehouse.manufacturers.fields.phone')}
          </label>
          <input
            id="manufacturer-phone"
            ref={phoneRef}
            className="form-input"
            type="text"
            autoComplete="off"
            value={values.phone}
            onChange={(event) => setField('phone', event.target.value)}
            aria-invalid={errors.phone ? 'true' : undefined}
            aria-describedby={errors.phone ? 'manufacturer-error-phone' : undefined}
            data-testid="manufacturers-field-phone"
          />
          {errors.phone && (
            <p
              id="manufacturer-error-phone"
              className="shipyard-manufacturers-field-error"
              role="alert"
              data-testid="manufacturers-error-phone"
            >
              {fieldErrorText(t, errors.phone, 'phone')}
            </p>
          )}
        </div>
        <div className="form-group">
          <label htmlFor="manufacturer-address">
            {t('shipyardPrewarehouse.manufacturers.fields.address')}
          </label>
          <textarea
            id="manufacturer-address"
            ref={addressRef}
            className="form-input shipyard-manufacturers-textarea"
            rows={3}
            value={values.address}
            onChange={(event) => setField('address', event.target.value)}
            aria-invalid={errors.address ? 'true' : undefined}
            aria-describedby={errors.address ? 'manufacturer-error-address' : undefined}
            data-testid="manufacturers-field-address"
          />
          {errors.address && (
            <p
              id="manufacturer-error-address"
              className="shipyard-manufacturers-field-error"
              role="alert"
              data-testid="manufacturers-error-address"
            >
              {fieldErrorText(t, errors.address, 'address')}
            </p>
          )}
        </div>
        <div className="form-group">
          <label className="shipyard-manufacturers-check" htmlFor="manufacturer-active">
            <input
              id="manufacturer-active"
              ref={activeRef}
              type="checkbox"
              checked={values.is_active}
              onChange={(event) => setField('is_active', event.target.checked)}
              data-testid="manufacturers-field-is_active"
            />
            <span>{t('shipyardPrewarehouse.manufacturers.fields.is_active')}</span>
          </label>
          <p className="shipyard-manufacturers-hint">
            {t('shipyardPrewarehouse.manufacturers.form.activeHint')}
          </p>
          {errors.is_active && (
            <p
              className="shipyard-manufacturers-field-error"
              role="alert"
              data-testid="manufacturers-error-is_active"
            >
              {fieldErrorText(t, errors.is_active, 'is_active')}
            </p>
          )}
        </div>
      </div>
    </Modal>
  );
}

export default function ShipyardManufacturers() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const canRead = canReadManufacturers(user);
  const canWrite = canWriteManufacturers(user);
  const [draftQuery, setDraftQuery] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  const [includeInactive, setIncludeInactive] = useState(false);
  const [statusFilter, setStatusFilter] = useState([]);
  const [refreshTick, setRefreshTick] = useState(0);
  const [listState, setListState] = useState({
    status: 'loading',
    items: [],
    total: 0,
    errorStatus: null,
  });
  const [notice, setNotice] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [modal, setModal] = useState(null);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    if (!canRead) return undefined;
    const controller = new AbortController();
    let active = true;
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    Promise.resolve().then(async () => {
      if (!active || controller.signal.aborted || seq !== requestSeqRef.current) return;
      setListState({ status: 'loading', items: [], total: 0, errorStatus: null });
      try {
        const data = await loadManufacturers({
          includeInactive,
          q: appliedQuery,
          signal: controller.signal,
        });
        if (!active || controller.signal.aborted || seq !== requestSeqRef.current) return;
        setListState({
          status: 'success',
          items: data.items,
          total: data.total,
          errorStatus: null,
        });
      } catch (caught) {
        if (!active || controller.signal.aborted || seq !== requestSeqRef.current) return;
        if (caught?.name === 'AbortError') return;
        const status = typeof caught?.status === 'number' ? caught.status : null;
        setListState({ status: 'error', items: [], total: 0, errorStatus: status });
      }
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [canRead, appliedQuery, includeInactive, refreshTick]);

  function beginReload() {
    setListState({ status: 'loading', items: [], total: 0, errorStatus: null });
    setRefreshTick((value) => value + 1);
  }

  function refreshList() {
    setNotice(null);
    setActionError(null);
    beginReload();
  }

  function applySearch() {
    const next = draftQuery.trim();
    if (next === appliedQuery) return;
    setNotice(null);
    setActionError(null);
    beginReload();
    setAppliedQuery(next);
  }

  function clearSearch() {
    if (draftQuery === '' && appliedQuery === '') return;
    setDraftQuery('');
    if (appliedQuery !== '') {
      setNotice(null);
      setActionError(null);
      beginReload();
      setAppliedQuery('');
    }
  }

  function toggleIncludeInactive(next) {
    setNotice(null);
    setActionError(null);
    beginReload();
    setIncludeInactive(next);
  }

  function openCreate() {
    setNotice(null);
    setActionError(null);
    setModal({ mode: 'create', item: null });
  }

  function openEdit(item) {
    setNotice(null);
    setActionError(null);
    setModal({ mode: 'edit', item });
  }

  function handleSaved(kind) {
    setModal(null);
    setActionError(null);
    setNotice(kind);
    beginReload();
  }

  function handleNotFound() {
    setModal(null);
    setNotice(null);
    setActionError('notFound');
    beginReload();
  }

  const visibleItems = listState.items.filter((item) => (
    statusFilter.length === 0
    || statusFilter.includes(item.is_active ? 'active' : 'inactive')
  ));

  const columns = [
    {
      key: 'name',
      label: t('shipyardPrewarehouse.manufacturers.columns.name'),
      render: (row) => (
        <span className="prewarehouse-inbound-list-cell">
          <strong data-testid={`manufacturer-name-${row.manufacturer_id}`}>{row.name}</strong>
          <span
            className="prewarehouse-muted prewarehouse-cell-ellipsis"
            title={row.address || ''}
            data-testid={`manufacturer-address-${row.manufacturer_id}`}
          >
            {displayValue(t, row.address)}
          </span>
        </span>
      ),
    },
    {
      key: 'contact_name',
      label: t('shipyardPrewarehouse.manufacturers.columns.contact'),
      render: (row) => displayValue(t, row.contact_name),
    },
    {
      key: 'phone',
      label: t('shipyardPrewarehouse.manufacturers.columns.phone'),
      render: (row) => displayValue(t, row.phone),
    },
    {
      key: 'status',
      label: t('shipyardPrewarehouse.manufacturers.columns.status'),
      render: (row) => (
        <span
          className={`shipyard-manufacturers-status ${row.is_active ? 'is-active' : 'is-inactive'}`}
          data-testid={`manufacturer-status-${row.manufacturer_id}`}
        >
          {row.is_active
            ? t('shipyardPrewarehouse.manufacturers.status.active')
            : t('shipyardPrewarehouse.manufacturers.status.inactive')}
        </span>
      ),
    },
    {
      key: 'updated_at',
      label: t('shipyardPrewarehouse.manufacturers.columns.updatedAt'),
      render: (row) => (
        <span data-testid={`manufacturer-updated-${row.manufacturer_id}`}>
          {formatDateTime(row.updated_at)}
        </span>
      ),
    },
  ];
  if (canWrite) {
    columns.push({
      key: 'actions',
      label: t('shipyardPrewarehouse.manufacturers.columns.actions'),
      render: (row) => (
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => openEdit(row)}
          data-testid={`manufacturer-edit-${row.manufacturer_id}`}
        >
          {t('shipyardPrewarehouse.manufacturers.edit')}
        </button>
      ),
    });
  }

  let listErrorText = t('shipyardPrewarehouse.manufacturers.loadError');
  if (listState.status === 'error') {
    if (listState.errorStatus === 401) {
      listErrorText = t('shipyardPrewarehouse.manufacturers.authError');
    } else if (listState.errorStatus === 403) {
      listErrorText = t('shipyardPrewarehouse.manufacturers.permissionError');
    }
  }

  return (
    <div className="shipyard-page shipyard-manufacturers-page" data-testid="manufacturers-page">
      <PageHeader title={t('shipyardPrewarehouse.manufacturers.title')} />

      {!canRead && (
        <div
          className="shipyard-notice shipyard-notice-warning"
          role="status"
          data-testid="manufacturers-no-access"
        >
          {t('shipyardPrewarehouse.manufacturers.noAccess')}
        </div>
      )}

      {canRead && (
        <>
          <p className="shipyard-manufacturers-description" data-testid="manufacturers-description">
            {t('shipyardPrewarehouse.manufacturers.description')}
          </p>

          <div className="shipyard-manufacturers-toolbar">
            <div className="shipyard-manufacturers-search">
              <input
                className="form-input"
                type="text"
                autoComplete="off"
                aria-label={t('shipyardPrewarehouse.manufacturers.searchLabel')}
                placeholder={t('shipyardPrewarehouse.manufacturers.searchPlaceholder')}
                value={draftQuery}
                onChange={(event) => setDraftQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    applySearch();
                  }
                }}
                data-testid="manufacturers-search-input"
              />
              <button
                type="button"
                className="btn"
                onClick={applySearch}
                data-testid="manufacturers-search-submit"
              >
                {t('shipyardPrewarehouse.manufacturers.search')}
              </button>
              <button
                type="button"
                className="btn"
                onClick={clearSearch}
                disabled={draftQuery === '' && appliedQuery === ''}
                data-testid="manufacturers-search-clear"
              >
                {t('shipyardPrewarehouse.manufacturers.clear')}
              </button>
            </div>
            <label className="shipyard-manufacturers-check" htmlFor="manufacturers-include-inactive">
              <input
                id="manufacturers-include-inactive"
                type="checkbox"
                checked={includeInactive}
                onChange={(event) => toggleIncludeInactive(event.target.checked)}
                data-testid="manufacturers-include-inactive"
              />
              <span>{t('shipyardPrewarehouse.manufacturers.includeInactive')}</span>
            </label>
            <MultiSelectFilter
              id="manufacturers-filter-status"
              label={t('shipyardPrewarehouse.manufacturers.columns.status')}
              options={['active', 'inactive']}
              selected={statusFilter}
              onChange={setStatusFilter}
              testId="manufacturers-filter-status"
              emptyText={t('shipyardPrewarehouse.manufacturers.empty')}
              clearText={t('shipyardPrewarehouse.manufacturers.clear')}
              formatOption={(value) => (
                value === 'active'
                  ? t('shipyardPrewarehouse.manufacturers.status.active')
                  : t('shipyardPrewarehouse.manufacturers.status.inactive')
              )}
            />
            <div className="shipyard-manufacturers-toolbar-actions">
              <button
                type="button"
                className="btn"
                onClick={refreshList}
                disabled={listState.status === 'loading'}
                data-testid="manufacturers-refresh"
              >
                {t('shipyardPrewarehouse.manufacturers.refresh')}
              </button>
              {canWrite && (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={openCreate}
                  data-testid="manufacturers-create"
                >
                  {t('shipyardPrewarehouse.manufacturers.create')}
                </button>
              )}
            </div>
          </div>

          {notice && (
            <div
              className="shipyard-notice shipyard-notice-success"
              role="status"
              data-testid="manufacturers-notice"
            >
              {t(`shipyardPrewarehouse.manufacturers.notices.${notice}`)}
            </div>
          )}
          {actionError && (
            <div
              className="shipyard-notice shipyard-notice-warning"
              role="alert"
              data-testid="manufacturers-action-error"
            >
              {t('shipyardPrewarehouse.manufacturers.notFound')}
            </div>
          )}

          {listState.status === 'loading' && (
            <p
              className="shipyard-manufacturers-loading"
              role="status"
              data-testid="manufacturers-loading"
            >
              {t('shipyardPrewarehouse.manufacturers.loading')}
            </p>
          )}

          {listState.status === 'error' && (
            <div
              className="shipyard-notice shipyard-notice-error"
              role="alert"
              data-testid="manufacturers-load-error"
            >
              <span>{listErrorText}</span>
              <button
                type="button"
                className="btn btn-sm"
                onClick={refreshList}
                data-testid="manufacturers-retry"
              >
                {t('shipyardPrewarehouse.manufacturers.retry')}
              </button>
            </div>
          )}

          {listState.status === 'success' && listState.items.length === 0 && (
            <p
              className="shipyard-notice shipyard-manufacturers-empty"
              data-testid="manufacturers-empty"
            >
              {appliedQuery
                ? t('shipyardPrewarehouse.manufacturers.emptySearch')
                : t('shipyardPrewarehouse.manufacturers.empty')}
            </p>
          )}

          {listState.status === 'success' && listState.items.length > 0 && (
            <>
              <p className="shipyard-manufacturers-total" data-testid="manufacturers-total">
                {t('shipyardPrewarehouse.manufacturers.total', { total: listState.total })}
              </p>
              <div data-testid="manufacturers-table">
                <DataTable
                  columns={columns}
                  data={visibleItems}
                  rowKey="manufacturer_id"
                  emptyMessage={statusFilter.length > 0
                    ? t('shipyardPrewarehouse.manufacturers.emptySearch')
                    : t('shipyardPrewarehouse.manufacturers.empty')}
                  exportable={false}
                />
              </div>
            </>
          )}

          {modal && (
            <ManufacturerFormModal
              mode={modal.mode}
              item={modal.item}
              onClose={() => setModal(null)}
              onSaved={() => handleSaved(modal.mode === 'edit' ? 'updated' : 'created')}
              onNotFound={handleNotFound}
            />
          )}
        </>
      )}
    </div>
  );
}

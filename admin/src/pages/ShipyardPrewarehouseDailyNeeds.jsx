import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import Modal from '../components/Modal.jsx';
import PageHeader from '../components/PageHeader.jsx';
import {
  PrewarehouseCsvExportButton,
  PrewarehouseCsvExportFeedback,
} from '../components/PrewarehouseCsvExportControls.jsx';
import ShipyardDailyNeedDetail, {
  DailyNeedContentModal,
} from '../components/ShipyardDailyNeedDetail.jsx';
import { formatDateTime } from '../utils/shipyardDisplay.js';
import {
  runPagedCsvExport,
  usePagedCsvExport,
} from '../utils/prewarehouseCsvExport.js';
import {
  DAILY_NEED_PAGE_SIZE,
  DAILY_NEED_STATUSES,
  MASTER_NAME_MAX,
  MASTER_REMARK_MAX,
  canUseDailyNeeds,
  canWriteDailyNeeds,
  errorCodeFromException,
  errorCodeFromStatus,
  errorText,
  fieldLabel,
  statusLabel,
} from '../utils/shipyardDailyNeeds.js';
import { useWarehouse } from '../warehouse.jsx';

const PREWAREHOUSE_API = '/shipyard/prewarehouse';
const DAILY_NEEDS_PATH = `${PREWAREHOUSE_API}/daily-needs`;
const DAILY_NEEDS_FILTER_FIELDS = ['application_status', 'ship_no', 'pallet_no', 'q'];
const EMPTY_FILTERS = Object.freeze({
  application_status: '',
  ship_no: '',
  pallet_no: '',
  q: '',
});
const TABS = ['needs', 'resources', 'workers'];
const MASTER_CONFIG = {
  resources: 'delivery-resources',
  workers: 'delivery-workers',
};

function emptyValue(t) {
  return t('shipyardPrewarehouse.dailyNeeds.emptyValue');
}

function displayText(t, value) {
  if (value === null || value === undefined || String(value).trim() === '') return emptyValue(t);
  return String(value);
}

function dailyOutboundLogisticsStatusText(t, value) {
  if (!value) return emptyValue(t);
  return t(`shipyardPrewarehouse.outbound.logisticsStatuses.${value}`, {
    defaultValue: String(value),
  });
}

function dailyOutboundListLinkText(t, item) {
  if (!item?.outbound_order_id) return '';
  const parts = [t('shipyardPrewarehouse.dailyNeeds.outbound.listLinked')];
  if (item.outbound_signed_at) {
    parts.push(t('shipyardPrewarehouse.dailyNeeds.outbound.listSigned'));
  } else if (item.outbound_logistics_status) {
    parts.push(dailyOutboundLogisticsStatusText(t, item.outbound_logistics_status));
  }
  return parts.join(' · ');
}

function csvText(value) {
  return value === null || value === undefined ? '' : String(value);
}

function dailyNeedsFilterQuery(warehouseId, filters, paging = {}) {
  const query = new URLSearchParams({ warehouse_id: String(warehouseId) });
  if (paging.limit !== undefined) query.set('limit', String(paging.limit));
  if (paging.offset !== undefined) query.set('offset', String(paging.offset));
  for (const field of DAILY_NEEDS_FILTER_FIELDS) {
    if (filters[field]) query.set(field, filters[field]);
  }
  return query;
}

function dailyNeedAssignmentNames(t, row, nameKey, idKey) {
  if (!Array.isArray(row?.assignments)) return '';
  const separator = t('shipyardPrewarehouse.dailyNeeds.listSeparator');
  const seen = new Set();
  const names = [];
  for (const item of row.assignments) {
    const raw = item?.[nameKey] || item?.[idKey];
    const text = raw === null || raw === undefined ? '' : String(raw).trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    names.push(text);
  }
  return names.join(separator);
}

function buildDailyNeedsCsvColumns(t) {
  return [
    {
      label: t('shipyardPrewarehouse.dailyNeeds.list.columns.status'),
      value: (row) => (row?.application_status ? statusLabel(t, row.application_status) : ''),
    },
    {
      label: t('shipyardPrewarehouse.dailyNeeds.outbound.sectionTitle'),
      value: (row) => dailyOutboundListLinkText(t, row),
    },
    {
      label: t('shipyardPrewarehouse.dailyNeeds.outbound.orderId'),
      value: (row) => csvText(row?.outbound_order_id),
    },
    {
      label: fieldLabel(t, 'ship_no'),
      value: (row) => csvText(row?.ship_no),
    },
    {
      label: fieldLabel(t, 'pallet_no'),
      value: (row) => csvText(row?.pallet_no),
    },
    {
      label: t('shipyardPrewarehouse.dailyNeeds.list.columns.applicant'),
      value: (row) => csvText(row?.applicant_name),
    },
    {
      label: fieldLabel(t, 'demand_window_text'),
      value: (row) => csvText(row?.demand_window_text),
    },
    {
      label: fieldLabel(t, 'work_order_status'),
      value: (row) => csvText(row?.work_order_status),
    },
    {
      label: fieldLabel(t, 'arrival_status'),
      value: (row) => csvText(row?.arrival_status),
    },
    {
      label: fieldLabel(t, 'confirmation_status'),
      value: (row) => csvText(row?.confirmation_status),
    },
    {
      label: t('shipyardPrewarehouse.dailyNeeds.assignments.resourceLabel'),
      value: (row) => dailyNeedAssignmentNames(t, row, 'resource_name', 'resource_id'),
    },
    {
      label: t('shipyardPrewarehouse.dailyNeeds.assignments.workerLabel'),
      value: (row) => dailyNeedAssignmentNames(t, row, 'worker_name', 'worker_id'),
    },
    {
      label: t('shipyardPrewarehouse.dailyNeeds.list.columns.updatedAt'),
      value: (row) => csvText(row?.updated_at),
    },
    {
      label: t('shipyardPrewarehouse.dailyNeeds.list.columns.rejectionReason'),
      value: (row) => csvText(row?.rejection_reason),
    },
  ];
}

function masterRecordLabel(t, masterKind) {
  return t(`shipyardPrewarehouse.dailyNeeds.masters.kinds.${masterKind}`);
}

function masterValidationText(t, validation) {
  return t(`shipyardPrewarehouse.dailyNeeds.validation.${validation.code}`, {
    field: fieldLabel(t, validation.field),
    max: validation.max,
  });
}

function responseErrorCode(response) {
  return errorCodeFromStatus(response?.status);
}

function isolatedWarehouseAvailable(warehouses, warehouseId) {
  if (warehouseId == null) return false;
  if (!Array.isArray(warehouses)) return true;
  return warehouses.some((item) => (item?.warehouse_id ?? item?.id) === warehouseId);
}

function MasterFormModal({
  masterKind,
  mode,
  item,
  warehouseId,
  onClose,
  onSaved,
}) {
  const { t } = useTranslation();
  const isEdit = mode === 'edit';
  const [values, setValues] = useState({
    name: item?.name || '',
    remark: item?.remark || '',
  });
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const kindLabel = masterRecordLabel(t, masterKind);

  function setField(field, value) {
    setValues((previous) => ({ ...previous, [field]: value }));
    if (error) setError(null);
  }

  async function save() {
    if (savingRef.current) return;
    const name = values.name.trim();
    const remark = values.remark.trim();
    if (!name) {
      setError({ type: 'validation', value: { field: 'name', code: 'required', max: MASTER_NAME_MAX } });
      return;
    }
    if (name.length > MASTER_NAME_MAX) {
      setError({ type: 'validation', value: { field: 'name', code: 'tooLong', max: MASTER_NAME_MAX } });
      return;
    }
    if (remark.length > MASTER_REMARK_MAX) {
      setError({ type: 'validation', value: { field: 'remark', code: 'tooLong', max: MASTER_REMARK_MAX } });
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const endpoint = `${PREWAREHOUSE_API}/${MASTER_CONFIG[masterKind]}`;
      const body = isEdit
        ? { name, remark: remark || null }
        : { warehouse_id: warehouseId, name, remark: remark || null };
      const response = isEdit
        ? await api.patch(`${endpoint}/${encodeURIComponent(item.id)}`, body)
        : await api.post(endpoint, body);
      if (!response?.ok) {
        setError({ type: 'request', code: responseErrorCode(response) });
        return;
      }
      onSaved();
    } catch (caught) {
      const code = errorCodeFromException(caught);
      if (code !== 'aborted') setError({ type: 'request', code });
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  return (
    <Modal
      title={isEdit
        ? t('shipyardPrewarehouse.dailyNeeds.masters.editTitle', { kind: kindLabel })
        : t('shipyardPrewarehouse.dailyNeeds.masters.createTitle', { kind: kindLabel })}
      onClose={saving ? undefined : onClose}
      disableClose={saving}
      footer={(
        <>
          <button type="button" className="btn" onClick={onClose} disabled={saving}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={save}
            disabled={saving}
            data-testid="master-save"
          >
            {saving
              ? t('shipyardPrewarehouse.dailyNeeds.saving')
              : t('common.save')}
          </button>
        </>
      )}
    >
      <div className="daily-need-master-form" data-testid="master-form">
        {error && (
          <div className="shipyard-notice shipyard-notice-error" role="alert" data-testid="master-form-error">
            {error.type === 'validation'
              ? masterValidationText(t, error.value)
              : errorText(t, error.code)}
          </div>
        )}
        <div className="form-group">
          <label htmlFor="daily-need-master-name">
            {t('shipyardPrewarehouse.dailyNeeds.fields.name')}
            <span className="daily-need-required" aria-hidden="true"> *</span>
          </label>
          <input
            id="daily-need-master-name"
            className="form-input"
            type="text"
            value={values.name}
            maxLength={MASTER_NAME_MAX}
            onChange={(event) => setField('name', event.target.value)}
          />
        </div>
        <div className="form-group">
          <label htmlFor="daily-need-master-remark">
            {t('shipyardPrewarehouse.dailyNeeds.fields.remark')}
          </label>
          <textarea
            id="daily-need-master-remark"
            className="form-input daily-need-textarea"
            rows={3}
            maxLength={MASTER_REMARK_MAX}
            value={values.remark}
            onChange={(event) => setField('remark', event.target.value)}
          />
        </div>
      </div>
    </Modal>
  );
}

function MastersPanel({ masterKind, warehouseId, canWrite }) {
  const { t } = useTranslation();
  const [includeInactive, setIncludeInactive] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [listState, setListState] = useState({ status: 'loading', items: [], total: 0, error: null });
  const [formState, setFormState] = useState(null);
  const [notice, setNotice] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [togglingId, setTogglingId] = useState(null);
  const mutationRef = useRef(null);
  const kindLabel = masterRecordLabel(t, masterKind);
  const endpoint = `${PREWAREHOUSE_API}/${MASTER_CONFIG[masterKind]}`;

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    Promise.resolve().then(async () => {
      if (!active || controller.signal.aborted) return;
      setListState({ status: 'loading', items: [], total: 0, error: null });
      try {
        const query = new URLSearchParams({ warehouse_id: String(warehouseId) });
        if (includeInactive) query.set('include_inactive', '1');
        const response = await api.get(`${endpoint}?${query.toString()}`, {
          signal: controller.signal,
        });
        if (!active || controller.signal.aborted) return;
        if (!response?.ok) {
          setListState({
            status: 'error',
            items: [],
            total: 0,
            error: responseErrorCode(response),
          });
          return;
        }
        let data = null;
        try {
          data = await response.json();
        } catch {
          data = null;
        }
        if (!active || controller.signal.aborted) return;
        const items = Array.isArray(data?.items) ? data.items : [];
        const numericTotal = Number(data?.total);
        setListState({
          status: 'success',
          items,
          total: Number.isFinite(numericTotal) && numericTotal >= 0 ? numericTotal : items.length,
          error: null,
        });
      } catch (caught) {
        if (!active || controller.signal.aborted) return;
        const code = errorCodeFromException(caught);
        if (code !== 'aborted') {
          setListState({ status: 'error', items: [], total: 0, error: code });
        }
      }
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [endpoint, includeInactive, refreshTick, warehouseId]);

  function reloadList() {
    setListState({ status: 'loading', items: [], total: 0, error: null });
    setRefreshTick((value) => value + 1);
  }

  function changeIncludeInactive(next) {
    setIncludeInactive(next);
    setNotice(null);
    setActionError(null);
    setListState({ status: 'loading', items: [], total: 0, error: null });
  }

  function handleSaved() {
    setFormState(null);
    setActionError(null);
    setNotice('saved');
    reloadList();
  }

  async function toggleActive(item) {
    if (mutationRef.current) return;
    mutationRef.current = `toggle:${item.id}`;
    setTogglingId(item.id);
    setActionError(null);
    setNotice(null);
    try {
      const response = await api.patch(`${endpoint}/${encodeURIComponent(item.id)}`, {
        is_active: !item.is_active,
      });
      if (!response?.ok) {
        setActionError({ code: responseErrorCode(response) });
        return;
      }
      setNotice('statusSaved');
      reloadList();
    } catch (caught) {
      const code = errorCodeFromException(caught);
      if (code !== 'aborted') setActionError({ code });
    } finally {
      mutationRef.current = null;
      setTogglingId(null);
    }
  }

  return (
    <section className="daily-needs-panel" aria-labelledby="daily-needs-masters-title">
      <div className="daily-need-panel-toolbar">
        <div>
          <h2 id="daily-needs-masters-title">
            {t(`shipyardPrewarehouse.dailyNeeds.tabs.${masterKind}`)}
          </h2>
          <p className="daily-need-panel-subtitle">
            {t('shipyardPrewarehouse.dailyNeeds.masters.subtitle')}
          </p>
        </div>
        <div className="daily-need-toolbar-actions">
          <button
            type="button"
            className="btn"
            onClick={reloadList}
            disabled={listState.status === 'loading'}
            data-testid="masters-refresh"
          >
            {t('shipyardPrewarehouse.dailyNeeds.refresh')}
          </button>
          {canWrite && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setFormState({ mode: 'create', item: null })}
              data-testid="masters-new"
            >
              {t('shipyardPrewarehouse.dailyNeeds.masters.new')}
            </button>
          )}
        </div>
      </div>

      <div className="daily-need-masters-controls">
        <label className="daily-need-check">
          <input
            type="checkbox"
            checked={includeInactive}
            onChange={(event) => changeIncludeInactive(event.target.checked)}
            data-testid="masters-include-inactive"
          />
          <span>{t('shipyardPrewarehouse.dailyNeeds.masters.includeInactive')}</span>
        </label>
        {listState.status === 'success' && (
          <span className="daily-need-count">
            {t('shipyardPrewarehouse.dailyNeeds.masters.total', { total: listState.total })}
          </span>
        )}
      </div>

      {notice && (
        <div className="shipyard-notice shipyard-notice-success" role="status" data-testid="masters-success">
          {t(`shipyardPrewarehouse.dailyNeeds.masters.notices.${notice}`)}
        </div>
      )}
      {actionError && (
        <div className="shipyard-notice shipyard-notice-error" role="alert" data-testid="masters-action-error">
          {errorText(t, actionError.code)}
        </div>
      )}

      {listState.status === 'loading' && (
        <p className="daily-need-loading" role="status">
          {t('shipyardPrewarehouse.dailyNeeds.masters.loading', { kind: kindLabel })}
        </p>
      )}
      {listState.status === 'error' && (
        <div className="shipyard-notice shipyard-notice-error" role="alert" data-testid="masters-error">
          <span>{errorText(t, listState.error)}</span>
          <button type="button" className="btn btn-sm" onClick={reloadList}>
            {t('shipyardPrewarehouse.dailyNeeds.retry')}
          </button>
        </div>
      )}
      {listState.status === 'success' && listState.items.length === 0 && (
        <p className="shipyard-notice daily-need-empty" data-testid="masters-empty">
          {includeInactive
            ? t('shipyardPrewarehouse.dailyNeeds.masters.emptyAll', { kind: kindLabel })
            : t('shipyardPrewarehouse.dailyNeeds.masters.emptyActive', { kind: kindLabel })}
        </p>
      )}
      {listState.status === 'success' && listState.items.length > 0 && (
        <div className="shipyard-table-wrap">
          <table className="daily-needs-masters-table" data-testid="masters-list">
            <thead>
              <tr>
                <th>{t('shipyardPrewarehouse.dailyNeeds.fields.name')}</th>
                <th>{t('shipyardPrewarehouse.dailyNeeds.fields.remark')}</th>
                <th>{t('shipyardPrewarehouse.dailyNeeds.masters.statusColumn')}</th>
                <th>{t('shipyardPrewarehouse.dailyNeeds.masters.updatedAt')}</th>
                {canWrite && <th>{t('shipyardPrewarehouse.dailyNeeds.actions')}</th>}
              </tr>
            </thead>
            <tbody>
              {listState.items.map((item) => (
                <tr key={item.id} data-testid={`master-row-${item.id}`}>
                  <td><strong>{item.name}</strong></td>
                  <td>{displayText(t, item.remark)}</td>
                  <td>
                    <span className={`daily-need-active-tag ${item.is_active ? 'is-active' : 'is-inactive'}`}>
                      {item.is_active
                        ? t('shipyardPrewarehouse.dailyNeeds.masters.active')
                        : t('shipyardPrewarehouse.dailyNeeds.masters.inactive')}
                    </span>
                  </td>
                  <td>{formatDateTime(item.updated_at)}</td>
                  {canWrite && (
                    <td>
                      <div className="daily-need-row-actions">
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => setFormState({ mode: 'edit', item })}
                          disabled={togglingId === item.id}
                          data-testid={`master-edit-${item.id}`}
                        >
                          {t('common.edit')}
                        </button>
                        <button
                          type="button"
                          className={`btn btn-sm ${item.is_active ? 'btn-danger' : ''}`}
                          onClick={() => toggleActive(item)}
                          disabled={togglingId === item.id}
                          data-testid={`master-toggle-${item.id}`}
                        >
                          {togglingId === item.id
                            ? t('shipyardPrewarehouse.dailyNeeds.saving')
                            : item.is_active
                              ? t('shipyardPrewarehouse.dailyNeeds.masters.deactivate')
                              : t('shipyardPrewarehouse.dailyNeeds.masters.activate')}
                        </button>
                      </div>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {formState && (
        <MasterFormModal
          masterKind={masterKind}
          mode={formState.mode}
          item={formState.item}
          warehouseId={warehouseId}
          onClose={() => setFormState(null)}
          onSaved={handleSaved}
        />
      )}
    </section>
  );
}

function DailyNeedsPanel({
  warehouseId,
  user,
  onOpenDetail,
  reloadSignal,
}) {
  const { t } = useTranslation();
  const canWrite = canWriteDailyNeeds(user);
  const [draftFilters, setDraftFilters] = useState({ ...EMPTY_FILTERS });
  const [appliedFilters, setAppliedFilters] = useState({ ...EMPTY_FILTERS });
  const [offset, setOffset] = useState(0);
  const [refreshTick, setRefreshTick] = useState(0);
  const [listState, setListState] = useState({ status: 'loading', items: [], total: 0, error: null });
  const [createOpen, setCreateOpen] = useState(false);
  const [notice, setNotice] = useState(null);
  const { exportState, exporting, runExport } = usePagedCsvExport(t);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    Promise.resolve().then(async () => {
      if (!active || controller.signal.aborted) return;
      setListState({ status: 'loading', items: [], total: 0, error: null });
      try {
        const query = dailyNeedsFilterQuery(warehouseId, appliedFilters, {
          limit: DAILY_NEED_PAGE_SIZE,
          offset,
        });
        const response = await api.get(`${DAILY_NEEDS_PATH}?${query.toString()}`, {
          signal: controller.signal,
        });
        if (!active || controller.signal.aborted) return;
        if (!response?.ok) {
          setListState({
            status: 'error',
            items: [],
            total: 0,
            error: responseErrorCode(response),
          });
          return;
        }
        let data = null;
        try {
          data = await response.json();
        } catch {
          data = null;
        }
        if (!active || controller.signal.aborted) return;
        if (!data || !Array.isArray(data.items)) {
          setListState({ status: 'error', items: [], total: 0, error: 'unknown' });
          return;
        }
        const numericTotal = Number(data.total);
        setListState({
          status: 'success',
          items: data.items,
          total: Number.isFinite(numericTotal) && numericTotal >= 0
            ? numericTotal
            : data.items.length,
          error: null,
        });
      } catch (caught) {
        if (!active || controller.signal.aborted) return;
        const code = errorCodeFromException(caught);
        if (code !== 'aborted') {
          setListState({ status: 'error', items: [], total: 0, error: code });
        }
      }
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [appliedFilters, offset, refreshTick, reloadSignal, warehouseId]);

  function setFilter(field, value) {
    setDraftFilters((previous) => ({ ...previous, [field]: value }));
  }

  function applyFilters(event) {
    event.preventDefault();
    setNotice(null);
    setOffset(0);
    setListState({ status: 'loading', items: [], total: 0, error: null });
    setAppliedFilters({
      application_status: draftFilters.application_status,
      ship_no: draftFilters.ship_no.trim(),
      pallet_no: draftFilters.pallet_no.trim(),
      q: draftFilters.q.trim(),
    });
  }

  function clearFilters() {
    setDraftFilters({ ...EMPTY_FILTERS });
    setAppliedFilters({ ...EMPTY_FILTERS });
    setOffset(0);
    setNotice(null);
    setListState({ status: 'loading', items: [], total: 0, error: null });
  }

  function refreshList() {
    setListState({ status: 'loading', items: [], total: 0, error: null });
    setRefreshTick((value) => value + 1);
  }

  function goToOffset(nextOffset) {
    setOffset(nextOffset);
    setListState({ status: 'loading', items: [], total: listState.total, error: null });
  }

  function handleCreated(data) {
    setCreateOpen(false);
    setNotice(data?.id ? null : 'createdRefresh');
    refreshList();
    if (data?.id) onOpenDetail(data.id);
  }

  function exportDailyNeeds() {
    const snapshot = { ...appliedFilters };
    const columns = buildDailyNeedsCsvColumns(t);
    runExport((signal) => runPagedCsvExport({
      api,
      path: DAILY_NEEDS_PATH,
      params: dailyNeedsFilterQuery(warehouseId, snapshot),
      itemsKey: 'items',
      columns,
      filenamePrefix: 'prewarehouse-daily-needs',
      signal,
    }));
  }

  const total = listState.total || 0;
  const totalPages = Math.max(1, Math.ceil(total / DAILY_NEED_PAGE_SIZE));
  const page = Math.floor(offset / DAILY_NEED_PAGE_SIZE) + 1;

  return (
    <section className="daily-needs-panel" aria-labelledby="daily-needs-list-title">
      <div className="daily-need-panel-toolbar">
        <div>
          <h2 id="daily-needs-list-title">{t('shipyardPrewarehouse.dailyNeeds.list.title')}</h2>
          <p className="daily-need-panel-subtitle">
            {t('shipyardPrewarehouse.dailyNeeds.list.subtitle')}
          </p>
        </div>
        <div className="daily-need-toolbar-actions">
          <PrewarehouseCsvExportButton
            exporting={exporting}
            onClick={exportDailyNeeds}
            testId="daily-needs-export"
          />
          <button
            type="button"
            className="btn"
            onClick={refreshList}
            disabled={listState.status === 'loading'}
            data-testid="daily-needs-refresh"
          >
            {t('shipyardPrewarehouse.dailyNeeds.refresh')}
          </button>
          {canWrite && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setCreateOpen(true)}
              data-testid="daily-needs-new"
            >
              {t('shipyardPrewarehouse.dailyNeeds.list.new')}
            </button>
          )}
        </div>
      </div>

      <PrewarehouseCsvExportFeedback
        state={exportState}
        testId="daily-needs-export-feedback"
      />

      <form className="daily-needs-filters" onSubmit={applyFilters} data-testid="daily-needs-filters">
        <div className="form-group">
          <label htmlFor="daily-needs-filter-status">
            {t('shipyardPrewarehouse.dailyNeeds.filters.status')}
          </label>
          <select
            id="daily-needs-filter-status"
            className="form-select"
            value={draftFilters.application_status}
            onChange={(event) => setFilter('application_status', event.target.value)}
            data-testid="daily-needs-filter-status"
          >
            <option value="">{t('shipyardPrewarehouse.dailyNeeds.filters.allStatuses')}</option>
            {DAILY_NEED_STATUSES.map((status) => (
              <option key={status} value={status}>{statusLabel(t, status)}</option>
            ))}
          </select>
        </div>
        <div className="form-group">
          <label htmlFor="daily-needs-filter-ship-no">
            {fieldLabel(t, 'ship_no')}
          </label>
          <input
            id="daily-needs-filter-ship-no"
            className="form-input"
            type="text"
            value={draftFilters.ship_no}
            maxLength={255}
            onChange={(event) => setFilter('ship_no', event.target.value)}
            data-testid="daily-needs-filter-ship-no"
          />
        </div>
        <div className="form-group">
          <label htmlFor="daily-needs-filter-pallet-no">
            {fieldLabel(t, 'pallet_no')}
          </label>
          <input
            id="daily-needs-filter-pallet-no"
            className="form-input"
            type="text"
            value={draftFilters.pallet_no}
            maxLength={255}
            onChange={(event) => setFilter('pallet_no', event.target.value)}
            data-testid="daily-needs-filter-pallet-no"
          />
        </div>
        <div className="form-group daily-needs-filter-keyword">
          <label htmlFor="daily-needs-filter-q">
            {t('shipyardPrewarehouse.dailyNeeds.filters.keyword')}
          </label>
          <input
            id="daily-needs-filter-q"
            className="form-input"
            type="text"
            value={draftFilters.q}
            maxLength={200}
            onChange={(event) => setFilter('q', event.target.value)}
            data-testid="daily-needs-filter-q"
          />
        </div>
        <div className="daily-needs-filter-actions">
          <button type="submit" className="btn btn-primary" data-testid="daily-needs-filter-submit">
            {t('shipyardPrewarehouse.dailyNeeds.filters.apply')}
          </button>
          <button type="button" className="btn" onClick={clearFilters}>
            {t('shipyardPrewarehouse.dailyNeeds.filters.clear')}
          </button>
        </div>
      </form>

      {notice && (
        <div className="shipyard-notice shipyard-notice-success" role="status" data-testid="daily-needs-success">
          {t(`shipyardPrewarehouse.dailyNeeds.notices.${notice}`)}
        </div>
      )}
      {listState.status === 'loading' && (
        <p className="daily-need-loading" role="status">
          {t('shipyardPrewarehouse.dailyNeeds.list.loading')}
        </p>
      )}
      {listState.status === 'error' && (
        <div className="shipyard-notice shipyard-notice-error" role="alert" data-testid="daily-needs-error">
          <span>{errorText(t, listState.error)}</span>
          <button type="button" className="btn btn-sm" onClick={refreshList}>
            {t('shipyardPrewarehouse.dailyNeeds.retry')}
          </button>
        </div>
      )}
      {listState.status === 'success' && listState.items.length === 0 && (
        <p className="shipyard-notice daily-need-empty" data-testid="daily-needs-empty">
          {t('shipyardPrewarehouse.dailyNeeds.list.empty')}
        </p>
      )}
      {listState.status === 'success' && listState.items.length > 0 && (
        <div className="shipyard-table-wrap">
          <table className="daily-needs-table" data-testid="daily-needs-table">
            <thead>
              <tr>
                <th>{t('shipyardPrewarehouse.dailyNeeds.list.columns.status')}</th>
                <th>{t('shipyardPrewarehouse.dailyNeeds.list.columns.shipAndPallet')}</th>
                <th>{t('shipyardPrewarehouse.dailyNeeds.list.columns.applicant')}</th>
                <th>{t('shipyardPrewarehouse.dailyNeeds.list.columns.demandAndSite')}</th>
                <th>{t('shipyardPrewarehouse.dailyNeeds.list.columns.updatedAt')}</th>
                <th>{t('shipyardPrewarehouse.dailyNeeds.list.columns.rejectionReason')}</th>
                <th>{t('shipyardPrewarehouse.dailyNeeds.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {listState.items.map((item) => (
                <tr key={item.id} data-testid={`daily-need-row-${item.id}`}>
                  <td>
                    <div className="daily-need-cell-stack">
                      <span className={`daily-need-status daily-need-status-${String(item.application_status).toLowerCase()}`}>
                        {statusLabel(t, item.application_status)}
                      </span>
                      {dailyOutboundListLinkText(t, item) && (
                        <span
                          className="daily-need-cell-note"
                          data-testid={`daily-need-outbound-link-${item.id}`}
                        >
                          {dailyOutboundListLinkText(t, item)}
                        </span>
                      )}
                    </div>
                  </td>
                  <td>
                    <div className="daily-need-cell-stack">
                      <span className="mono">{displayText(t, item.ship_no)}</span>
                      <span className="mono daily-need-cell-note">{displayText(t, item.pallet_no)}</span>
                    </div>
                  </td>
                  <td>{displayText(t, item.applicant_name)}</td>
                  <td>
                    <div className="daily-need-cell-stack">
                      <span>{displayText(t, item.demand_window_text)}</span>
                      <span className="daily-need-cell-note">
                        {fieldLabel(t, 'work_order_status')}：{displayText(t, item.work_order_status)}
                        {' · '}
                        {fieldLabel(t, 'arrival_status')}：{displayText(t, item.arrival_status)}
                        {' · '}
                        {fieldLabel(t, 'confirmation_status')}：{displayText(t, item.confirmation_status)}
                      </span>
                    </div>
                  </td>
                  <td>{formatDateTime(item.updated_at)}</td>
                  <td className={item.rejection_reason ? 'daily-need-rejection-cell' : undefined}>
                    {displayText(t, item.rejection_reason)}
                  </td>
                  <td>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => onOpenDetail(item.id)}
                      data-testid={`daily-need-view-${item.id}`}
                    >
                      {t('shipyardPrewarehouse.dailyNeeds.list.view')}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {listState.status === 'success' && total > 0 && (
        <div className="daily-needs-pagination" data-testid="daily-needs-pagination">
          <span>
            {t('shipyardPrewarehouse.dailyNeeds.pagination.summary', {
              page,
              pages: totalPages,
              total,
            })}
          </span>
          <div className="daily-need-row-actions">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => goToOffset(Math.max(0, offset - DAILY_NEED_PAGE_SIZE))}
              disabled={offset === 0}
              data-testid="daily-needs-prev"
            >
              {t('shipyardPrewarehouse.dailyNeeds.pagination.prev')}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => goToOffset(offset + DAILY_NEED_PAGE_SIZE)}
              disabled={offset + DAILY_NEED_PAGE_SIZE >= total}
              data-testid="daily-needs-next"
            >
              {t('shipyardPrewarehouse.dailyNeeds.pagination.next')}
            </button>
          </div>
        </div>
      )}

      {createOpen && (
        <DailyNeedContentModal
          mode="create"
          detail={null}
          warehouseId={warehouseId}
          onClose={() => setCreateOpen(false)}
          onSaved={handleCreated}
        />
      )}
    </section>
  );
}

export default function ShipyardPrewarehouseDailyNeeds() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const { warehouses, warehouseId, warehouse } = useWarehouse();
  const [tab, setTab] = useState('needs');
  const [detailTarget, setDetailTarget] = useState(null);
  const [listReloadSignal, setListReloadSignal] = useState(0);
  const canUse = canUseDailyNeeds(user);
  const canWrite = canWriteDailyNeeds(user);
  const hasWarehouse = isolatedWarehouseAvailable(warehouses, warehouseId);
  const enabled = canUse && hasWarehouse;
  const currentWarehouse = warehouse
    || (Array.isArray(warehouses)
      ? warehouses.find((item) => (item?.warehouse_id ?? item?.id) === warehouseId)
      : null);
  const warehouseName = currentWarehouse?.warehouse_name
    || currentWarehouse?.name
    || currentWarehouse?.warehouse_code
    || currentWarehouse?.code
    || '—';

  return (
    <div className="shipyard-page daily-needs-page" data-testid="daily-needs-page">
      <PageHeader title={t('shipyardPrewarehouse.dailyNeeds.title')} />

      {!canUse && (
        <div className="shipyard-notice shipyard-notice-warning daily-needs-empty-state" role="status" data-testid="daily-needs-no-access">
          {t('shipyardPrewarehouse.dailyNeeds.noAccess')}
        </div>
      )}
      {canUse && !hasWarehouse && (
        <div className="shipyard-notice shipyard-notice-warning daily-needs-empty-state" role="status" data-testid="daily-needs-no-warehouse">
          {t('shipyardPrewarehouse.dailyNeeds.noWarehouse')}
        </div>
      )}

      {enabled && (
        <>
          <div className="daily-needs-tabbar">
            <div className="daily-needs-tabs" role="tablist" aria-label={t('shipyardPrewarehouse.dailyNeeds.tabsLabel')}>
              {TABS.map((item) => (
                <button
                  key={item}
                  type="button"
                  role="tab"
                  aria-selected={tab === item}
                  className={tab === item ? 'daily-needs-tab is-active' : 'daily-needs-tab'}
                  onClick={() => setTab(item)}
                  data-testid={`daily-needs-tab-${item}`}
                >
                  {t(`shipyardPrewarehouse.dailyNeeds.tabs.${item}`)}
                </button>
              ))}
            </div>
            <span className="daily-needs-warehouse">
              {t('shipyardPrewarehouse.dailyNeeds.currentWarehouse', { name: warehouseName })}
            </span>
          </div>

          {tab === 'needs' && (
            <DailyNeedsPanel
              key={`needs-${warehouseId}`}
              warehouseId={warehouseId}
              user={user}
              onOpenDetail={(id) => setDetailTarget({ id, warehouseId })}
              reloadSignal={listReloadSignal}
            />
          )}
          {tab === 'resources' && (
            <MastersPanel
              key={`resources-${warehouseId}`}
              masterKind="resources"
              warehouseId={warehouseId}
              canWrite={canWrite}
            />
          )}
          {tab === 'workers' && (
            <MastersPanel
              key={`workers-${warehouseId}`}
              masterKind="workers"
              warehouseId={warehouseId}
              canWrite={canWrite}
            />
          )}

          {detailTarget && detailTarget.warehouseId === warehouseId && (
            <ShipyardDailyNeedDetail
              key={`${warehouseId}-${detailTarget.id}`}
              needId={detailTarget.id}
              warehouseId={warehouseId}
              user={user}
              onClose={() => setDetailTarget(null)}
              onListChanged={() => setListReloadSignal((value) => value + 1)}
            />
          )}
        </>
      )}
    </div>
  );
}

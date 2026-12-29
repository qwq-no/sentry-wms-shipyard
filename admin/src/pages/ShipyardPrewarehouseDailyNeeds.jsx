import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import Modal from '../components/Modal.jsx';
import PageHeader from '../components/PageHeader.jsx';
import ShipyardDailyNeedDetail from '../components/ShipyardDailyNeedDetail.jsx';
import DailyNeedsPanel from '../components/ShipyardDailyNeedsPanel.jsx';
import { formatDateTime } from '../utils/shipyardDisplay.js';
import {
  MASTER_NAME_MAX,
  MASTER_REMARK_MAX,
  canUseDailyNeeds,
  canWriteDailyNeeds,
  errorCodeFromException,
  errorCodeFromStatus,
  errorText,
  fieldLabel,
} from '../utils/shipyardDailyNeeds.js';
import { useWarehouse } from '../warehouse.jsx';

const PREWAREHOUSE_API = '/shipyard/prewarehouse';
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
              onOpenDetail={(id, options) => setDetailTarget({
                id,
                warehouseId,
                edit: Boolean(options?.edit),
              })}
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
              initialEdit={Boolean(detailTarget.edit)}
              onClose={() => setDetailTarget(null)}
              onListChanged={() => setListReloadSignal((value) => value + 1)}
            />
          )}
        </>
      )}
    </div>
  );
}

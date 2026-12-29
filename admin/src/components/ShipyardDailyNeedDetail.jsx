import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.js';
import Modal from './Modal.jsx';
import { formatDateTime } from '../utils/shipyardDisplay.js';
import {
  APPROVAL_NOTE_MAX,
  DAILY_CONTENT_FIELDS,
  DAILY_CONTENT_FIELD_MAX,
  DAILY_SITE_FIELDS,
  REJECTION_REASON_MAX,
  buildContentPayload,
  buildSiteStatusPayload,
  canWriteDailyNeeds,
  errorCodeFromException,
  errorCodeFromStatus,
  errorText,
  fieldLabel,
  isDailyNeedPayload,
  statusLabel,
  textValue,
} from '../utils/shipyardDailyNeeds.js';

const PREWAREHOUSE_API = '/shipyard/prewarehouse';
const EDITABLE_STATUSES = ['DRAFT', 'REJECTED'];

function validationText(t, validation) {
  return t(`shipyardPrewarehouse.dailyNeeds.validation.${validation.code}`, {
    field: fieldLabel(t, validation.field),
    max: validation.max ?? DAILY_CONTENT_FIELD_MAX[validation.field],
  });
}

function emptyValue(t) {
  return t('shipyardPrewarehouse.dailyNeeds.emptyValue');
}

function displayText(t, value) {
  if (value === null || value === undefined || String(value).trim() === '') return emptyValue(t);
  return String(value);
}

function outboundOrderStatusText(t, value) {
  if (!value) return emptyValue(t);
  return t(`shipyardPrewarehouse.outbound.statuses.${value}`, {
    defaultValue: String(value),
  });
}

function outboundLogisticsStatusText(t, value) {
  if (!value) return emptyValue(t);
  return t(`shipyardPrewarehouse.outbound.logisticsStatuses.${value}`, {
    defaultValue: String(value),
  });
}

function serverAssignments(detail) {
  if (!Array.isArray(detail?.assignments)) return [];
  return detail.assignments.map((item) => ({
    resource_id: textValue(item?.resource_id),
    worker_id: textValue(item?.worker_id),
    resource_name: item?.resource_name,
    worker_name: item?.worker_name,
  }));
}

function assignmentSignature(assignments) {
  return JSON.stringify(assignments.map((item) => [item.resource_id, item.worker_id]));
}

function pairNames(t, item) {
  const resource = item?.resource_name || item?.resource_id || emptyValue(t);
  const worker = item?.worker_name || item?.worker_id || emptyValue(t);
  return `${resource} × ${worker}`;
}

function scalarHistoryValue(t, key, value) {
  if (value === null || value === undefined || value === '') return emptyValue(t);
  if (key === 'application_status' || key === 'from_status' || key === 'to_status') {
    return statusLabel(t, value);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return t('shipyardPrewarehouse.dailyNeeds.history.emptyList');
    return value.map((item) => pairNames(t, item)).join(t('shipyardPrewarehouse.dailyNeeds.listSeparator'));
  }
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function historyKeyLabel(t, key) {
  return t(`shipyardPrewarehouse.dailyNeeds.history.keys.${key}`, {
    defaultValue: key,
  });
}

function historySummary(t, rawChanges) {
  let changes = rawChanges;
  if (typeof changes === 'string') {
    try {
      changes = JSON.parse(changes);
    } catch {
      return String(rawChanges);
    }
  }
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) {
    return t('shipyardPrewarehouse.dailyNeeds.history.noChanges');
  }
  const entries = Object.entries(changes);
  if (entries.length === 0) return t('shipyardPrewarehouse.dailyNeeds.history.noChanges');
  if (Array.isArray(changes.from) && Array.isArray(changes.to)) {
    return t('shipyardPrewarehouse.dailyNeeds.history.assignmentsChanged', {
      from: scalarHistoryValue(t, 'assignments', changes.from),
      to: scalarHistoryValue(t, 'assignments', changes.to),
    });
  }
  const fieldChanges = entries.every(
    ([, value]) => value && typeof value === 'object' && !Array.isArray(value)
      && Object.prototype.hasOwnProperty.call(value, 'from')
      && Object.prototype.hasOwnProperty.call(value, 'to'),
  );
  if (fieldChanges) {
    return entries.map(([key, value]) => t('shipyardPrewarehouse.dailyNeeds.history.fieldChanged', {
      field: historyKeyLabel(t, key),
      from: scalarHistoryValue(t, key, value.from),
      to: scalarHistoryValue(t, key, value.to),
    })).join(t('shipyardPrewarehouse.dailyNeeds.listSeparator'));
  }
  return entries.map(([key, value]) => t('shipyardPrewarehouse.dailyNeeds.history.fieldValue', {
    field: historyKeyLabel(t, key),
    value: scalarHistoryValue(t, key, value),
  })).join(t('shipyardPrewarehouse.dailyNeeds.listSeparator'));
}

function loadErrorForResponse(response) {
  return errorCodeFromStatus(response?.status);
}

function DetailSection({ title, actions, children }) {
  return (
    <section className="daily-need-detail-section">
      <div className="daily-need-section-heading">
        <h3>{title}</h3>
        {actions && <div className="daily-need-section-actions">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

export function DailyNeedContentModal({
  mode,
  detail,
  warehouseId,
  onClose,
  onSaved,
  onConflict,
}) {
  const { t } = useTranslation();
  const isEdit = mode === 'edit';
  const [values, setValues] = useState(() => {
    const initial = {};
    for (const field of DAILY_CONTENT_FIELDS) {
      initial[field] = textValue(detail?.[field]);
    }
    return initial;
  });
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const fieldIdPrefix = isEdit ? 'daily-need-content' : 'daily-need-create';

  function setField(field, value) {
    setValues((previous) => ({ ...previous, [field]: value }));
    if (error) setError(null);
  }

  async function save() {
    if (savingRef.current) return;
    const built = buildContentPayload(values);
    if (built.error) {
      setError({ type: 'validation', value: built.error });
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const path = isEdit
        ? `${PREWAREHOUSE_API}/daily-needs/${encodeURIComponent(detail.id)}`
        : `${PREWAREHOUSE_API}/daily-needs`;
      const body = isEdit
        ? built.payload
        : { warehouse_id: warehouseId, ...built.payload };
      const response = isEdit
        ? await api.patch(path, body)
        : await api.post(path, body);
      if (!response?.ok) {
        const code = loadErrorForResponse(response);
        if (response?.status === 409 && isEdit && onConflict) {
          onConflict();
          return;
        }
        setError({ type: 'request', code });
        return;
      }
      let data = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      }
      onSaved(data);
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
        ? t('shipyardPrewarehouse.dailyNeeds.content.editTitle')
        : t('shipyardPrewarehouse.dailyNeeds.content.createTitle')}
      onClose={saving ? undefined : onClose}
      disableClose={saving}
      size="wide"
      footer={(
        <>
          <button
            type="button"
            className="btn"
            onClick={onClose}
            disabled={saving}
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={save}
            disabled={saving}
            data-testid={isEdit ? 'content-save' : 'daily-need-create-save'}
          >
            {saving
              ? t('shipyardPrewarehouse.dailyNeeds.saving')
              : t('common.save')}
          </button>
        </>
      )}
    >
      <div
        className="daily-need-content-form"
        data-testid={isEdit ? 'content-form' : 'daily-need-create-form'}
      >
        {error && (
          <div
            className="shipyard-notice shipyard-notice-error"
            role="alert"
            data-testid={isEdit ? 'content-form-error' : 'daily-need-create-error'}
          >
            {error.type === 'validation'
              ? validationText(t, error.value)
              : errorText(t, error.code)}
          </div>
        )}
        {!isEdit && (
          <p className="daily-need-form-hint">
            {t('shipyardPrewarehouse.dailyNeeds.content.createHint')}
          </p>
        )}
        <div className="daily-need-form-grid">
          {DAILY_CONTENT_FIELDS.map((field) => {
            const required = field === 'ship_no' || field === 'pallet_no';
            const wide = ['delivery_address', 'demand_window_text'].includes(field);
            const isLong = ['delivery_address', 'demand_window_text'].includes(field);
            const inputId = `${fieldIdPrefix}-${field}`;
            return (
              <div
                className={wide ? 'form-group daily-need-field-wide' : 'form-group'}
                key={field}
              >
                <label htmlFor={inputId}>
                  {fieldLabel(t, field)}
                  {required && <span className="daily-need-required" aria-hidden="true"> *</span>}
                </label>
                {isLong ? (
                  <textarea
                    id={inputId}
                    className="form-input daily-need-textarea"
                    value={values[field]}
                    maxLength={DAILY_CONTENT_FIELD_MAX[field]}
                    rows={2}
                    required={required}
                    onChange={(event) => setField(field, event.target.value)}
                  />
                ) : (
                  <input
                    id={inputId}
                    className="form-input"
                    type="text"
                    value={values[field]}
                    maxLength={DAILY_CONTENT_FIELD_MAX[field]}
                    required={required}
                    placeholder={field === 'completed_at'
                      ? '2026-12-28T10:00:00+08:00'
                      : undefined}
                    onChange={(event) => setField(field, event.target.value)}
                  />
                )}
              </div>
            );
          })}
        </div>
      </div>
    </Modal>
  );
}

function RejectModal({
  reason,
  onReasonChange,
  error,
  busy,
  onCancel,
  onConfirm,
}) {
  const { t } = useTranslation();
  const errorMessage = error?.type === 'validation'
    ? validationText(t, error.value)
    : error?.code
      ? errorText(t, error.code)
      : null;
  return (
    <Modal
      title={t('shipyardPrewarehouse.dailyNeeds.reject.title')}
      onClose={busy ? undefined : onCancel}
      disableClose={busy}
      footer={(
        <>
          <button type="button" className="btn" onClick={onCancel} disabled={busy}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn btn-danger"
            onClick={onConfirm}
            disabled={busy}
            data-testid="confirm-reject"
          >
            {busy
              ? t('shipyardPrewarehouse.dailyNeeds.saving')
              : t('shipyardPrewarehouse.dailyNeeds.reject.confirm')}
          </button>
        </>
      )}
    >
      <div className="daily-need-reject-form">
        {errorMessage && (
          <div className="shipyard-notice shipyard-notice-error" role="alert" data-testid="reject-error">
            {errorMessage}
          </div>
        )}
        <label htmlFor="daily-need-reject-reason">
          {t('shipyardPrewarehouse.dailyNeeds.reject.reasonLabel')}
          <span className="daily-need-required" aria-hidden="true"> *</span>
        </label>
        <textarea
          id="daily-need-reject-reason"
          className="form-input daily-need-textarea"
          rows={4}
          maxLength={REJECTION_REASON_MAX}
          value={reason}
          onChange={(event) => onReasonChange(event.target.value)}
        />
        <span className="daily-need-char-count">
          {reason.length} / {REJECTION_REASON_MAX}
        </span>
      </div>
    </Modal>
  );
}

function AssignmentsEditor({
  detail,
  warehouseId,
  onSaved,
  onConflict,
  onDirtyChange,
}) {
  const { t } = useTranslation();
  const nextRowKey = useRef(1);
  const incomingSignature = assignmentSignature(serverAssignments(detail));
  const lastSignatureRef = useRef(incomingSignature);
  const [rows, setRows] = useState(() => serverAssignments(detail).map((item, index) => ({
    ...item,
    key: `saved-initial-${index}`,
  })));
  const [masters, setMasters] = useState({
    status: 'loading',
    resources: [],
    workers: [],
    error: null,
  });
  const [mastersTick, setMastersTick] = useState(0);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (incomingSignature === lastSignatureRef.current) return;
    lastSignatureRef.current = incomingSignature;
    setRows(serverAssignments(detail).map((item) => ({
      ...item,
      key: `saved-${nextRowKey.current++}`,
    })));
  }, [detail, incomingSignature]);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    Promise.resolve().then(async () => {
      if (!active || controller.signal.aborted) return;
      setMasters({ status: 'loading', resources: [], workers: [], error: null });
      try {
        const query = `warehouse_id=${encodeURIComponent(warehouseId)}&include_inactive=1`;
        const [resourceResponse, workerResponse] = await Promise.all([
          api.get(`${PREWAREHOUSE_API}/delivery-resources?${query}`, { signal: controller.signal }),
          api.get(`${PREWAREHOUSE_API}/delivery-workers?${query}`, { signal: controller.signal }),
        ]);
        if (!active || controller.signal.aborted) return;
        if (!resourceResponse?.ok || !workerResponse?.ok) {
          setMasters({
            status: 'error',
            resources: [],
            workers: [],
            error: loadErrorForResponse(resourceResponse?.ok ? workerResponse : resourceResponse),
          });
          return;
        }
        const [resourceData, workerData] = await Promise.all([
          resourceResponse.json(),
          workerResponse.json(),
        ]);
        if (!active || controller.signal.aborted) return;
        const resources = Array.isArray(resourceData?.items) ? resourceData.items : [];
        const workers = Array.isArray(workerData?.items) ? workerData.items : [];
        setMasters({
          status: 'success',
          resources: resources.filter((item) => item?.is_active === true),
          workers: workers.filter((item) => item?.is_active === true),
          error: null,
        });
      } catch (caught) {
        if (!active || controller.signal.aborted) return;
        const code = errorCodeFromException(caught);
        if (code === 'aborted') return;
        setMasters({ status: 'error', resources: [], workers: [], error: code });
      }
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [warehouseId, mastersTick]);

  function setRowField(key, field, value) {
    setRows((previous) => previous.map((row) => (
      row.key === key ? { ...row, [field]: value } : row
    )));
    setError(null);
  }

  function addRow() {
    setRows((previous) => [
      ...previous,
      { key: `new-${nextRowKey.current++}`, resource_id: '', worker_id: '', resource_name: '', worker_name: '' },
    ]);
    setError(null);
  }

  function removeRow(key) {
    setRows((previous) => previous.filter((row) => row.key !== key));
    setError(null);
  }

  const loaded = masters.status === 'success';
  const activeResourceIds = new Set(masters.resources.map((item) => item.id));
  const activeWorkerIds = new Set(masters.workers.map((item) => item.id));
  const pairCounts = new Map();
  for (const row of rows) {
    if (!row.resource_id || !row.worker_id) continue;
    const pair = `${row.resource_id}\u0000${row.worker_id}`;
    pairCounts.set(pair, (pairCounts.get(pair) || 0) + 1);
  }
  const hasDuplicate = [...pairCounts.values()].some((count) => count > 1);
  const hasIncomplete = rows.some((row) => !row.resource_id || !row.worker_id);
  const hasUnavailable = loaded && rows.some((row) => (
    (row.resource_id && !activeResourceIds.has(row.resource_id))
    || (row.worker_id && !activeWorkerIds.has(row.worker_id))
  ));
  const noActiveOptions = loaded
    && (masters.resources.length === 0 || masters.workers.length === 0);
  const localSignature = assignmentSignature(rows);
  const dirty = localSignature !== incomingSignature;

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => () => {
    onDirtyChange?.(false);
  }, [onDirtyChange]);

  async function save() {
    if (savingRef.current) return;
    if (!loaded) return;
    if (rows.length === 0) {
      setError({ type: 'local', code: 'atLeastOnePair' });
      return;
    }
    if (hasIncomplete) {
      setError({ type: 'local', code: 'incompletePair' });
      return;
    }
    if (hasUnavailable) {
      setError({ type: 'local', code: 'unavailablePair' });
      return;
    }
    if (hasDuplicate) {
      setError({ type: 'local', code: 'duplicatePair' });
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const payload = {
        assignments: rows.map((row) => ({
          resource_id: row.resource_id,
          worker_id: row.worker_id,
        })),
      };
      const response = await api.put(
        `${PREWAREHOUSE_API}/daily-needs/${encodeURIComponent(detail.id)}/assignments`,
        payload,
      );
      if (!response?.ok) {
        if (response?.status === 409) {
          onConflict();
          return;
        }
        setError({ type: 'request', code: loadErrorForResponse(response) });
        return;
      }
      let data = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      }
      onSaved(data);
    } catch (caught) {
      const code = errorCodeFromException(caught);
      if (code !== 'aborted') setError({ type: 'request', code });
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  function optionLabel(item) {
    return item?.name || item?.id || emptyValue(t);
  }

  return (
    <div className="daily-need-assignments-editor" data-testid="assignments-editor">
      {error && (
        <div className="shipyard-notice shipyard-notice-error" role="alert" data-testid="assignments-error">
          {error.type === 'local'
            ? t(`shipyardPrewarehouse.dailyNeeds.assignmentsErrors.${error.code}`)
            : errorText(t, error.code)}
        </div>
      )}
      {masters.status === 'error' && (
        <div className="shipyard-notice shipyard-notice-error" role="alert" data-testid="assignments-masters-error">
          <span>{errorText(t, masters.error)}</span>
          <button type="button" className="btn btn-sm" onClick={() => setMastersTick((value) => value + 1)}>
            {t('shipyardPrewarehouse.dailyNeeds.retry')}
          </button>
        </div>
      )}
      {masters.status === 'loading' && (
        <p className="daily-need-inline-hint" role="status">
          {t('shipyardPrewarehouse.dailyNeeds.assignments.loadingOptions')}
        </p>
      )}
      {noActiveOptions && (
        <p className="shipyard-notice shipyard-notice-warning" data-testid="assignments-no-options">
          {t('shipyardPrewarehouse.dailyNeeds.assignments.noActiveOptions')}
        </p>
      )}
      {hasDuplicate && (
        <p className="shipyard-notice shipyard-notice-warning" data-testid="assignments-duplicate-hint">
          {t('shipyardPrewarehouse.dailyNeeds.assignmentsErrors.duplicatePair')}
        </p>
      )}
      {hasUnavailable && (
        <p className="shipyard-notice shipyard-notice-warning" data-testid="assignments-unavailable-hint">
          {t('shipyardPrewarehouse.dailyNeeds.assignmentsErrors.unavailablePair')}
        </p>
      )}
      <div className="daily-need-assignment-rows" data-testid="assignment-rows">
        {rows.length === 0 && (
          <p className="daily-need-inline-hint" data-testid="assignments-empty">
            {t('shipyardPrewarehouse.dailyNeeds.assignments.none')}
          </p>
        )}
        {rows.map((row, index) => {
          const resourceKnown = masters.resources.some((item) => item.id === row.resource_id);
          const workerKnown = masters.workers.some((item) => item.id === row.worker_id);
          return (
            <div className="daily-need-assignment-row" key={row.key} data-testid={`assignment-row-${index}`}>
              <span className="daily-need-assignment-index">{index + 1}</span>
              <select
                className="form-select"
                aria-label={`${t('shipyardPrewarehouse.dailyNeeds.assignments.resourceLabel')} ${index + 1}`}
                value={row.resource_id}
                disabled={!loaded || saving || noActiveOptions}
                onChange={(event) => setRowField(row.key, 'resource_id', event.target.value)}
              >
                <option value="" disabled>{t('shipyardPrewarehouse.dailyNeeds.assignments.selectResource')}</option>
                {row.resource_id && (!loaded || !resourceKnown) && (
                  <option value={row.resource_id} disabled>
                    {row.resource_name || row.resource_id}
                    {loaded && !resourceKnown
                      ? ` （${t('shipyardPrewarehouse.dailyNeeds.assignments.unavailable')}）`
                      : ''}
                  </option>
                )}
                {masters.resources.map((item) => (
                  <option key={item.id} value={item.id}>{optionLabel(item)}</option>
                ))}
              </select>
              <span className="daily-need-assignment-times" aria-hidden="true">×</span>
              <select
                className="form-select"
                aria-label={`${t('shipyardPrewarehouse.dailyNeeds.assignments.workerLabel')} ${index + 1}`}
                value={row.worker_id}
                disabled={!loaded || saving || noActiveOptions}
                onChange={(event) => setRowField(row.key, 'worker_id', event.target.value)}
              >
                <option value="" disabled>{t('shipyardPrewarehouse.dailyNeeds.assignments.selectWorker')}</option>
                {row.worker_id && (!loaded || !workerKnown) && (
                  <option value={row.worker_id} disabled>
                    {row.worker_name || row.worker_id}
                    {loaded && !workerKnown
                      ? ` （${t('shipyardPrewarehouse.dailyNeeds.assignments.unavailable')}）`
                      : ''}
                  </option>
                )}
                {masters.workers.map((item) => (
                  <option key={item.id} value={item.id}>{optionLabel(item)}</option>
                ))}
              </select>
              <button
                type="button"
                className="btn btn-sm btn-danger"
                onClick={() => removeRow(row.key)}
                disabled={saving}
                aria-label={t('shipyardPrewarehouse.dailyNeeds.assignments.removeLabel', { index: index + 1 })}
              >
                {t('shipyardPrewarehouse.dailyNeeds.assignments.remove')}
              </button>
            </div>
          );
        })}
      </div>
      <div className="daily-need-assignment-actions">
        <button
          type="button"
          className="btn"
          onClick={addRow}
          disabled={!loaded || saving || noActiveOptions}
          data-testid="assignments-add"
        >
          {t('shipyardPrewarehouse.dailyNeeds.assignments.add')}
        </button>
        <button
          type="button"
          className="btn btn-primary"
          onClick={save}
          disabled={!loaded || saving}
          data-testid="assignments-save"
        >
          {saving
            ? t('shipyardPrewarehouse.dailyNeeds.saving')
            : t('shipyardPrewarehouse.dailyNeeds.assignments.save')}
        </button>
      </div>
    </div>
  );
}

function AssignmentsSummary({ assignments }) {
  const { t } = useTranslation();
  if (!Array.isArray(assignments) || assignments.length === 0) {
    return (
      <p className="daily-need-inline-hint" data-testid="assignments-summary-empty">
        {t('shipyardPrewarehouse.dailyNeeds.assignments.none')}
      </p>
    );
  }
  return (
    <ul className="daily-need-assignment-summary" data-testid="assignments-summary">
      {assignments.map((item, index) => (
        <li key={`${item.resource_id}-${item.worker_id}-${index}`}>{pairNames(t, item)}</li>
      ))}
    </ul>
  );
}

function SiteStatusForm({ detail, onSaved, onConflict }) {
  const { t } = useTranslation();
  const [values, setValues] = useState(() => Object.fromEntries(
    DAILY_SITE_FIELDS.map((field) => [field, textValue(detail?.[field])]),
  ));
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const serverSignature = JSON.stringify(DAILY_SITE_FIELDS.map((field) => textValue(detail?.[field])));
  const lastServerSignatureRef = useRef(serverSignature);

  useEffect(() => {
    if (serverSignature === lastServerSignatureRef.current) return;
    lastServerSignatureRef.current = serverSignature;
    setValues(Object.fromEntries(
      DAILY_SITE_FIELDS.map((field) => [field, textValue(detail?.[field])]),
    ));
  }, [detail, serverSignature]);

  function setField(field, value) {
    setValues((previous) => ({ ...previous, [field]: value }));
    if (error) setError(null);
  }

  async function save() {
    if (savingRef.current) return;
    const built = buildSiteStatusPayload(values);
    if (built.error) {
      setError({ type: 'validation', value: built.error });
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const response = await api.patch(
        `${PREWAREHOUSE_API}/daily-needs/${encodeURIComponent(detail.id)}/site-status`,
        built.payload,
      );
      if (!response?.ok) {
        if (response?.status === 409) {
          onConflict();
          return;
        }
        setError({ type: 'request', code: loadErrorForResponse(response) });
        return;
      }
      let data = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      }
      onSaved(data);
    } catch (caught) {
      const code = errorCodeFromException(caught);
      if (code !== 'aborted') setError({ type: 'request', code });
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  return (
    <form
      className="daily-need-site-form"
      data-testid="site-status-form"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      {error && (
        <div className="shipyard-notice shipyard-notice-error" role="alert" data-testid="site-status-error">
          {error.type === 'validation'
            ? validationText(t, error.value)
            : errorText(t, error.code)}
        </div>
      )}
      <div className="daily-need-form-grid">
        {DAILY_SITE_FIELDS.map((field) => (
          <div className="form-group" key={field}>
            <label htmlFor={`daily-need-site-${field}`}>{fieldLabel(t, field)}</label>
            <input
              id={`daily-need-site-${field}`}
              className="form-input"
              type="text"
              value={values[field]}
              maxLength={DAILY_CONTENT_FIELD_MAX[field]}
              disabled={saving}
              placeholder={field === 'completed_at'
                ? '2026-12-28T10:00:00+08:00'
                : undefined}
              onChange={(event) => setField(field, event.target.value)}
            />
          </div>
        ))}
      </div>
      <div className="daily-need-site-actions">
        <span className="daily-need-inline-hint">
          {t('shipyardPrewarehouse.dailyNeeds.site.hint')}
        </span>
        <button
          type="submit"
          className="btn btn-primary"
          disabled={saving}
          data-testid="site-status-save"
        >
          {saving
            ? t('shipyardPrewarehouse.dailyNeeds.saving')
            : t('shipyardPrewarehouse.dailyNeeds.site.save')}
        </button>
      </div>
    </form>
  );
}

export default function ShipyardDailyNeedDetail({
  needId,
  warehouseId,
  user,
  onClose,
  onListChanged,
  initialEdit = false,
}) {
  const { t } = useTranslation();
  const [detailState, setDetailState] = useState({ status: 'loading', data: null, error: null });
  const [detailTick, setDetailTick] = useState(0);
  const [historyState, setHistoryState] = useState({ status: 'loading', items: [], error: null });
  const [historyTick, setHistoryTick] = useState(0);
  const [contentEditor, setContentEditor] = useState(null);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [rejectError, setRejectError] = useState(null);
  const [approvalNote, setApprovalNote] = useState('');
  const [assignmentsDirty, setAssignmentsDirty] = useState(false);
  const [notice, setNotice] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [busy, setBusy] = useState(null);
  const busyRef = useRef(null);
  const initialEditOpenedRef = useRef(false);
  const canWrite = canWriteDailyNeeds(user);
  const isManager = user?.role === 'SHIPYARD_MANAGER';

  const detail = detailState.data;
  const applicationStatus = detail?.application_status || '';
  const editable = canWrite && EDITABLE_STATUSES.includes(applicationStatus);
  const canDecide = isManager && applicationStatus === 'PENDING';
  const hasSavedAssignments = Array.isArray(detail?.assignments) && detail.assignments.length > 0;

  useEffect(() => {
    if (!initialEdit || initialEditOpenedRef.current) return undefined;
    let active = true;
    Promise.resolve().then(() => {
      if (!active || initialEditOpenedRef.current) return;
      if (detail && canWrite && EDITABLE_STATUSES.includes(detail.application_status)) {
        initialEditOpenedRef.current = true;
        setContentEditor({ mode: 'edit' });
      }
    });
    return () => { active = false; };
  }, [initialEdit, detail, canWrite]);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    Promise.resolve().then(async () => {
      if (!active || controller.signal.aborted) return;
      setDetailState({ status: 'loading', data: null, error: null });
      try {
        const response = await api.get(
          `${PREWAREHOUSE_API}/daily-needs/${encodeURIComponent(needId)}?warehouse_id=${encodeURIComponent(warehouseId)}`,
          { signal: controller.signal },
        );
        if (!active || controller.signal.aborted) return;
        if (!response?.ok) {
          setDetailState({ status: 'error', data: null, error: loadErrorForResponse(response) });
          return;
        }
        let data = null;
        try {
          data = await response.json();
        } catch {
          data = null;
        }
        if (!active || controller.signal.aborted) return;
        if (!isDailyNeedPayload(data)) {
          setDetailState({ status: 'error', data: null, error: 'unknown' });
          return;
        }
        setDetailState({ status: 'success', data, error: null });
      } catch (caught) {
        if (!active || controller.signal.aborted) return;
        const code = errorCodeFromException(caught);
        if (code !== 'aborted') {
          setDetailState({ status: 'error', data: null, error: code });
        }
      }
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [needId, warehouseId, detailTick]);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    Promise.resolve().then(async () => {
      if (!active || controller.signal.aborted) return;
      setHistoryState({ status: 'loading', items: [], error: null });
      try {
        const response = await api.get(
          `${PREWAREHOUSE_API}/daily-needs/${encodeURIComponent(needId)}/history`,
          { signal: controller.signal },
        );
        if (!active || controller.signal.aborted) return;
        if (!response?.ok) {
          setHistoryState({
            status: 'error',
            items: [],
            error: loadErrorForResponse(response),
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
        setHistoryState({ status: 'success', items, error: null });
      } catch (caught) {
        if (!active || controller.signal.aborted) return;
        const code = errorCodeFromException(caught);
        if (code !== 'aborted') {
          setHistoryState({ status: 'error', items: [], error: code });
        }
      }
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [needId, historyTick]);

  function lockAction(name) {
    if (busyRef.current) return false;
    busyRef.current = name;
    setBusy(name);
    setActionError(null);
    setNotice(null);
    return true;
  }

  function unlockAction() {
    busyRef.current = null;
    setBusy(null);
  }

  function refetchEverything() {
    setDetailTick((value) => value + 1);
    setHistoryTick((value) => value + 1);
    onListChanged();
  }

  function applyServerDetail(data) {
    if (isDailyNeedPayload(data)) {
      setDetailState({ status: 'success', data, error: null });
    }
  }

  function handleConflict() {
    setNotice(null);
    setActionError({ code: 'conflict' });
    refetchEverything();
  }

  async function submitApplication() {
    if (!lockAction('submit')) return;
    try {
      const response = await api.post(
        `${PREWAREHOUSE_API}/daily-needs/${encodeURIComponent(needId)}/application/submit`,
        {},
      );
      if (!response?.ok) {
        if (response?.status === 409) {
          handleConflict();
          return;
        }
        setActionError({ code: loadErrorForResponse(response) });
        return;
      }
      let data = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      }
      applyServerDetail(data);
      setNotice('submitted');
      refetchEverything();
    } catch (caught) {
      const code = errorCodeFromException(caught);
      if (code !== 'aborted') setActionError({ code });
    } finally {
      unlockAction();
    }
  }

  async function approveApplication() {
    if (!lockAction('approve')) return;
    const note = approvalNote.trim();
    if (note.length > APPROVAL_NOTE_MAX) {
      setActionError({ code: 'tooLong', max: APPROVAL_NOTE_MAX });
      unlockAction();
      return;
    }
    try {
      const response = await api.post(
        `${PREWAREHOUSE_API}/daily-needs/${encodeURIComponent(needId)}/application/approve`,
        note ? { note } : {},
      );
      if (!response?.ok) {
        if (response?.status === 409) {
          handleConflict();
          return;
        }
        setActionError({ code: loadErrorForResponse(response) });
        return;
      }
      let data = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      }
      applyServerDetail(data);
      setNotice('approved');
      setApprovalNote('');
      refetchEverything();
    } catch (caught) {
      const code = errorCodeFromException(caught);
      if (code !== 'aborted') setActionError({ code });
    } finally {
      unlockAction();
    }
  }

  function openReject() {
    if (busyRef.current) return;
    setRejectError(null);
    setRejectReason('');
    setRejectOpen(true);
  }

  function closeReject() {
    if (busyRef.current) return;
    setRejectOpen(false);
    setRejectError(null);
    setRejectReason('');
  }

  async function rejectApplication() {
    const reason = rejectReason.trim();
    if (!reason) {
      setRejectError({ type: 'validation', value: { field: 'reason', code: 'required', max: REJECTION_REASON_MAX } });
      return;
    }
    if (reason.length > REJECTION_REASON_MAX) {
      setRejectError({ type: 'validation', value: { field: 'reason', code: 'tooLong', max: REJECTION_REASON_MAX } });
      return;
    }
    if (!lockAction('reject')) return;
    setRejectError(null);
    try {
      const response = await api.post(
        `${PREWAREHOUSE_API}/daily-needs/${encodeURIComponent(needId)}/application/reject`,
        { reason },
      );
      if (!response?.ok) {
        if (response?.status === 409) {
          setRejectOpen(false);
          handleConflict();
          return;
        }
        setRejectError({ type: 'request', code: loadErrorForResponse(response) });
        return;
      }
      let data = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      }
      applyServerDetail(data);
      setRejectOpen(false);
      setRejectReason('');
      setNotice('rejected');
      refetchEverything();
    } catch (caught) {
      const code = errorCodeFromException(caught);
      if (code !== 'aborted') setRejectError({ type: 'request', code });
    } finally {
      unlockAction();
    }
  }

  function handleContentConflict() {
    setContentEditor(null);
    handleConflict();
  }

  function handleContentSaved(data) {
    setContentEditor(null);
    setActionError(null);
    applyServerDetail(data);
    setNotice(contentEditor?.mode === 'create' ? 'created' : 'contentSaved');
    refetchEverything();
  }

  function handleAssignmentsSaved(data) {
    setActionError(null);
    applyServerDetail(data);
    setNotice('assignmentsSaved');
    refetchEverything();
  }

  function handleAssignmentsConflict() {
    handleConflict();
  }

  function handleSiteSaved(data) {
    setActionError(null);
    applyServerDetail(data);
    setNotice('siteSaved');
    refetchEverything();
  }

  const modalTitle = t('shipyardPrewarehouse.dailyNeeds.detail.title');
  const detailDisableClose = Boolean(busy);

  return (
    <>
      <Modal
        title={modalTitle}
        onClose={detailDisableClose ? undefined : onClose}
        disableClose={detailDisableClose}
        size="wide"
      >
        <div className="daily-need-detail" data-testid="daily-need-detail">
          {notice && (
            <div className="shipyard-notice shipyard-notice-success" role="status" data-testid="detail-success">
              {t(`shipyardPrewarehouse.dailyNeeds.notices.${notice}`)}
            </div>
          )}
          {actionError && (
            <div className="shipyard-notice shipyard-notice-error" role="alert" data-testid="detail-action-error">
              {t(`shipyardPrewarehouse.dailyNeeds.errors.${actionError.code}`, {
                max: actionError.max,
              })}
            </div>
          )}
          {detailState.status === 'loading' && (
            <p className="daily-need-loading" role="status">
              {t('shipyardPrewarehouse.dailyNeeds.detail.loading')}
            </p>
          )}
          {detailState.status === 'error' && (
            <div className="shipyard-notice shipyard-notice-error" role="alert" data-testid="detail-error">
              <span>{errorText(t, detailState.error)}</span>
              <button type="button" className="btn btn-sm" onClick={() => setDetailTick((value) => value + 1)}>
                {t('shipyardPrewarehouse.dailyNeeds.retry')}
              </button>
            </div>
          )}
          {detail && (
            <>
              <div className="daily-need-detail-hero">
                <div>
                  <span className="daily-need-detail-eyebrow">{t('shipyardPrewarehouse.dailyNeeds.detail.applicationStatus')}</span>
                  <span className={`daily-need-status daily-need-status-${applicationStatus.toLowerCase()}`} data-testid="detail-status">
                    {statusLabel(t, applicationStatus)}
                  </span>
                  {applicationStatus === 'REJECTED' && detail.rejection_reason && (
                    <div className="daily-need-rejection-reason" data-testid="detail-rejection-reason">
                      <strong>{t('shipyardPrewarehouse.dailyNeeds.detail.rejectionReason')}</strong>
                      <span>{detail.rejection_reason}</span>
                    </div>
                  )}
                </div>
                <div className="daily-need-detail-meta">
                  <span>{t('shipyardPrewarehouse.dailyNeeds.detail.version', { version: detail.version ?? '—' })}</span>
                  <span>{t('shipyardPrewarehouse.dailyNeeds.detail.updatedAt')}：{formatDateTime(detail.updated_at)}</span>
                </div>
              </div>

              {!canWrite && (
                <div className="shipyard-notice shipyard-notice-warning" role="status" data-testid="detail-readonly">
                  {t('shipyardPrewarehouse.dailyNeeds.detail.readonly')}
                </div>
              )}
              {canWrite && !editable && (
                <div className="shipyard-notice shipyard-notice-warning" role="status" data-testid="detail-locked">
                  {applicationStatus === 'PENDING'
                    ? t('shipyardPrewarehouse.dailyNeeds.detail.lockedPending')
                    : t('shipyardPrewarehouse.dailyNeeds.detail.lockedApproved')}
                </div>
              )}

              <DetailSection
                title={t('shipyardPrewarehouse.dailyNeeds.detail.contentTitle')}
                actions={editable ? (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setContentEditor({ mode: 'edit' })}
                    data-testid="detail-edit-content"
                  >
                    {t('shipyardPrewarehouse.dailyNeeds.content.edit')}
                  </button>
                ) : null}
              >
                <dl className="daily-need-content-grid" data-testid="detail-content">
                  {DAILY_CONTENT_FIELDS.map((field) => (
                    <div className="daily-need-content-item" key={field}>
                      <dt>{fieldLabel(t, field)}</dt>
                        <dd className={field === 'ship_no' || field === 'pallet_no' ? 'mono' : undefined}>
                          {displayText(t, detail[field])}
                          {field === 'completed_at' && (
                            <span className="daily-need-inline-hint">
                              {'（'}
                              {t('shipyardPrewarehouse.dailyNeeds.outbound.manualCompletedNote')}
                              {'）'}
                            </span>
                          )}
                        </dd>
                    </div>
                  ))}
                </dl>
              </DetailSection>

              <DetailSection title={t('shipyardPrewarehouse.dailyNeeds.outbound.sectionTitle')}>
                <dl
                  className="daily-need-content-grid"
                  data-testid="daily-need-outbound-link"
                >
                  <div className="daily-need-content-item">
                    <dt>{t('shipyardPrewarehouse.dailyNeeds.outbound.orderId')}</dt>
                    <dd className="mono" data-testid="daily-need-outbound-order-id">
                      {detail.outbound_order_id
                        ? String(detail.outbound_order_id)
                        : t('shipyardPrewarehouse.dailyNeeds.outbound.unlinked')}
                    </dd>
                  </div>
                  <div className="daily-need-content-item">
                    <dt>{t('shipyardPrewarehouse.dailyNeeds.outbound.orderStatus')}</dt>
                    <dd data-testid="daily-need-outbound-order-status">
                      {outboundOrderStatusText(t, detail.outbound_order_status)}
                    </dd>
                  </div>
                  <div className="daily-need-content-item">
                    <dt>{t('shipyardPrewarehouse.dailyNeeds.outbound.logisticsStatus')}</dt>
                    <dd data-testid="daily-need-outbound-logistics-status">
                      {outboundLogisticsStatusText(t, detail.outbound_logistics_status)}
                    </dd>
                  </div>
                  {detail.outbound_signed_at && (
                    <div className="daily-need-content-item">
                      <dt>{t('shipyardPrewarehouse.dailyNeeds.outbound.signedAt')}</dt>
                      <dd data-testid="daily-need-outbound-signed-at">
                        {formatDateTime(detail.outbound_signed_at)}
                      </dd>
                    </div>
                  )}
                </dl>
              </DetailSection>

              <DetailSection title={t('shipyardPrewarehouse.dailyNeeds.assignments.title')}>
                {editable ? (
                  <AssignmentsEditor
                    detail={detail}
                    warehouseId={warehouseId}
                    onSaved={handleAssignmentsSaved}
                    onConflict={handleAssignmentsConflict}
                    onDirtyChange={setAssignmentsDirty}
                  />
                ) : (
                  <AssignmentsSummary assignments={detail.assignments} />
                )}
              </DetailSection>

              <DetailSection title={t('shipyardPrewarehouse.dailyNeeds.application.title')}>
                {editable && hasSavedAssignments && (
                  <div className="daily-need-application-actions">
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={submitApplication}
                      disabled={busy === 'submit' || assignmentsDirty}
                      data-testid="submit-application"
                    >
                      {busy === 'submit'
                        ? t('shipyardPrewarehouse.dailyNeeds.saving')
                        : t('shipyardPrewarehouse.dailyNeeds.application.submit')}
                    </button>
                  </div>
                )}
                {editable && hasSavedAssignments && assignmentsDirty && (
                  <p className="daily-need-inline-hint" data-testid="submit-unsaved-hint">
                    {t('shipyardPrewarehouse.dailyNeeds.application.saveAssignmentsFirst')}
                  </p>
                )}
                {editable && !hasSavedAssignments && (
                  <p className="daily-need-inline-hint" data-testid="submit-needs-assignments">
                    {t('shipyardPrewarehouse.dailyNeeds.application.needAssignments')}
                  </p>
                )}
                {canDecide && (
                  <div className="daily-need-approval-box">
                    <div className="form-group">
                      <label htmlFor="daily-need-approval-note">
                        {t('shipyardPrewarehouse.dailyNeeds.application.noteLabel')}
                      </label>
                      <textarea
                        id="daily-need-approval-note"
                        className="form-input daily-need-textarea"
                        rows={2}
                        maxLength={APPROVAL_NOTE_MAX}
                        value={approvalNote}
                        disabled={busy === 'approve' || busy === 'reject'}
                        onChange={(event) => {
                          setApprovalNote(event.target.value);
                          if (actionError) setActionError(null);
                        }}
                      />
                    </div>
                    <div className="daily-need-application-actions">
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={approveApplication}
                        disabled={busy === 'approve' || busy === 'reject'}
                        data-testid="approve-application"
                      >
                        {busy === 'approve'
                          ? t('shipyardPrewarehouse.dailyNeeds.saving')
                          : t('shipyardPrewarehouse.dailyNeeds.application.approve')}
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger"
                        onClick={openReject}
                        disabled={busy === 'approve'}
                        data-testid="open-reject"
                      >
                        {t('shipyardPrewarehouse.dailyNeeds.application.reject')}
                      </button>
                    </div>
                  </div>
                )}
                {!editable && !canDecide && (
                  <p className="daily-need-inline-hint">
                    {applicationStatus === 'APPROVED'
                      ? t('shipyardPrewarehouse.dailyNeeds.application.approvedHint')
                      : applicationStatus === 'PENDING'
                        ? t('shipyardPrewarehouse.dailyNeeds.application.pendingHint')
                        : t('shipyardPrewarehouse.dailyNeeds.application.unavailable')}
                  </p>
                )}
              </DetailSection>

              <DetailSection title={t('shipyardPrewarehouse.dailyNeeds.site.title')}>
                {canWrite ? (
                  <SiteStatusForm
                    detail={detail}
                    onSaved={handleSiteSaved}
                    onConflict={handleConflict}
                  />
                ) : (
                  <p className="daily-need-inline-hint" data-testid="site-readonly">
                    {t('shipyardPrewarehouse.dailyNeeds.site.readonly')}
                  </p>
                )}
              </DetailSection>

              <DetailSection title={t('shipyardPrewarehouse.dailyNeeds.history.title')}>
                {historyState.status === 'loading' && (
                  <p className="daily-need-loading" role="status">
                    {t('shipyardPrewarehouse.dailyNeeds.history.loading')}
                  </p>
                )}
                {historyState.status === 'error' && (
                  <div className="shipyard-notice shipyard-notice-error" role="alert" data-testid="history-error">
                    <span>{errorText(t, historyState.error)}</span>
                    <button type="button" className="btn btn-sm" onClick={() => setHistoryTick((value) => value + 1)}>
                      {t('shipyardPrewarehouse.dailyNeeds.retry')}
                    </button>
                  </div>
                )}
                {historyState.status === 'success' && historyState.items.length === 0 && (
                  <p className="daily-need-inline-hint" data-testid="history-empty">
                    {t('shipyardPrewarehouse.dailyNeeds.history.empty')}
                  </p>
                )}
                {historyState.status === 'success' && historyState.items.length > 0 && (
                  <ol className="daily-need-history" data-testid="history-list">
                    {historyState.items.map((item, index) => (
                      <li key={item?.id ?? `${item?.at}-${index}`} data-testid={`history-item-${index}`}>
                        <div className="daily-need-history-head">
                          <strong>
                            {t(`shipyardPrewarehouse.dailyNeeds.history.types.${item?.type}`, {
                              defaultValue: String(item?.type || '—'),
                            })}
                          </strong>
                          <span>{item?.actor_name || item?.actor_id || emptyValue(t)}</span>
                          <time>{formatDateTime(item?.at)}</time>
                        </div>
                        <p>{historySummary(t, item?.changes)}</p>
                      </li>
                    ))}
                  </ol>
                )}
              </DetailSection>
            </>
          )}
        </div>
      </Modal>
      {contentEditor && detail && (
        <DailyNeedContentModal
          key={`${contentEditor.mode}-${detail.id}`}
          mode={contentEditor.mode}
          detail={contentEditor.mode === 'edit' ? detail : null}
          warehouseId={warehouseId}
          onClose={() => setContentEditor(null)}
          onSaved={handleContentSaved}
          onConflict={handleContentConflict}
        />
      )}
      {rejectOpen && (
        <RejectModal
          reason={rejectReason}
          onReasonChange={(value) => {
            setRejectReason(value);
            if (rejectError) setRejectError(null);
          }}
          error={rejectError}
          busy={busy === 'reject'}
          onCancel={closeReject}
          onConfirm={rejectApplication}
        />
      )}
    </>
  );
}

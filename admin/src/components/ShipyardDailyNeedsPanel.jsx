import { Fragment, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.js';
import { formatDateTime } from '../utils/shipyardDisplay.js';
import {
  PrewarehouseCsvExportButton,
  PrewarehouseCsvExportFeedback,
} from './PrewarehouseCsvExportControls.jsx';
import { DailyNeedContentModal } from './ShipyardDailyNeedDetail.jsx';
import {
  runPagedCsvExport,
  usePagedCsvExport,
} from '../utils/prewarehouseCsvExport.js';
import {
  DAILY_CONTENT_FIELD_MAX,
  DAILY_INLINE_CONTENT_FIELDS,
  DAILY_NEED_PAGE_SIZE,
  DAILY_NEED_STATUSES,
  DAILY_SITE_FIELDS,
  buildChangedContentPayload,
  buildChangedSiteStatusPayload,
  buildDailyNeedsCsvColumns,
  canWriteDailyNeeds,
  dailyOutboundListLinkText,
  errorCodeFromException,
  errorCodeFromStatus,
  errorText,
  fieldLabel,
  statusLabel,
  textValue,
} from '../utils/shipyardDailyNeeds.js';

const PREWAREHOUSE_API = '/shipyard/prewarehouse';
const DAILY_NEEDS_PATH = `${PREWAREHOUSE_API}/daily-needs`;
const DAILY_NEEDS_IMPORT_PATH = `${DAILY_NEEDS_PATH}/import`;
const RESOURCES_PATH = `${PREWAREHOUSE_API}/delivery-resources`;
const WORKERS_PATH = `${PREWAREHOUSE_API}/delivery-workers`;
const DAILY_NEEDS_FILTER_FIELDS = ['application_status', 'ship_no', 'pallet_no', 'q'];
const EMPTY_FILTERS = Object.freeze({
  application_status: '',
  ship_no: '',
  pallet_no: '',
  q: '',
});
const EDITABLE_STATUSES = ['DRAFT', 'REJECTED'];
const MIN_ASSIGNMENT_GROUPS = 3;
const LEADING_FIELDS = [
  'ship_no',
  'section_no',
  'pallet_no',
  'pallet_name',
  'work_order_status',
  'arrival_status',
  'applicant_name',
  'department',
  'delivery_address',
  'contact_name',
  'contact_phone',
  'demand_window_text',
];
const TRAILING_SITE_FIELDS = ['confirmed_by', 'completed_at', 'confirmation_status'];
const IMPORT_COUNT_KEYS = ['created', 'updated', 'unchanged', 'locked_preserved', 'assignments_updated'];
const STANDARD_ROW_ERROR_CODES = new Set(['unauthorized', 'forbidden', 'notFound', 'conflict', 'invalid', 'network', 'unknown']);
const INLINE_ERROR_CODES = new Set([
  'applicationLocked',
  'notEditable',
  'assignmentsRequired',
  'siteUnsaved',
  'mastersLoading',
  'mastersError',
  'requiresMasters',
  'noChanges',
  'siteNoChanges',
]);

function emptyValue(t) {
  return t('shipyardPrewarehouse.dailyNeeds.emptyValue');
}

function displayText(t, value) {
  if (value === null || value === undefined || String(value).trim() === '') return emptyValue(t);
  return String(value);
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

function isEditableStatus(status) {
  return EDITABLE_STATUSES.includes(status);
}

function maxAssignmentGroups(rows) {
  let max = MIN_ASSIGNMENT_GROUPS;
  for (const row of Array.isArray(rows) ? rows : []) {
    const count = Array.isArray(row?.assignments) ? row.assignments.length : 0;
    if (count > max) max = count;
  }
  return max;
}

function assignmentCellText(row, index, nameKey, idKey) {
  const item = Array.isArray(row?.assignments) ? row.assignments[index] : null;
  if (!item) return '';
  const raw = item?.[nameKey] || item?.[idKey];
  return raw === null || raw === undefined ? '' : String(raw);
}

function assignmentHeader(t, kind, index) {
  const key = kind === 'resource' ? 'resourceLabel' : 'workerLabel';
  return t('shipyardPrewarehouse.dailyNeeds.assignments.groupLabel', {
    label: t(`shipyardPrewarehouse.dailyNeeds.assignments.${key}`),
    index,
  });
}

function baseRowState(item) {
  const fields = {};
  for (const field of DAILY_INLINE_CONTENT_FIELDS) {
    fields[field] = textValue(item?.[field]);
  }
  const site = {};
  for (const field of DAILY_SITE_FIELDS) {
    site[field] = textValue(item?.[field]);
  }
  const assignments = Array.isArray(item?.assignments)
    ? item.assignments.map((pair) => ({
      resource_id: textValue(pair?.resource_id),
      worker_id: textValue(pair?.worker_id),
    }))
    : [];
  return { fields, site, assignments };
}

function normalizedText(value) {
  const trimmed = String(value ?? '').trim();
  return trimmed === '' ? null : trimmed;
}

function contentIsDirty(item, state) {
  return DAILY_INLINE_CONTENT_FIELDS.some(
    (field) => normalizedText(state.fields[field]) !== normalizedText(item?.[field]),
  );
}

function siteIsDirty(item, state) {
  return DAILY_SITE_FIELDS.some(
    (field) => normalizedText(state.site[field]) !== normalizedText(item?.[field]),
  );
}

function trimTrailingBlankPairs(assignments) {
  const list = (Array.isArray(assignments) ? assignments : []).map((pair) => ({
    resource_id: textValue(pair?.resource_id),
    worker_id: textValue(pair?.worker_id),
  }));
  while (list.length > 0 && !list[list.length - 1].resource_id && !list[list.length - 1].worker_id) {
    list.pop();
  }
  return list;
}

function pairSignature(assignments) {
  return JSON.stringify(
    trimTrailingBlankPairs(assignments).map((pair) => [pair.resource_id, pair.worker_id]),
  );
}

function assignmentsIsDirty(item, state) {
  const original = Array.isArray(item?.assignments) ? item.assignments : [];
  return pairSignature(state.assignments) !== pairSignature(original);
}

function validateAssignments(state, masters) {
  const pairs = trimTrailingBlankPairs(state.assignments);
  if (pairs.length === 0) return { error: { code: 'assignmentsRequired' }, pairs: [] };
  if (pairs.some((pair) => !pair.resource_id || !pair.worker_id)) {
    return { error: { code: 'incompletePair' }, pairs: [] };
  }
  const seen = new Set();
  for (const pair of pairs) {
    const key = `${pair.resource_id}\u0000${pair.worker_id}`;
    if (seen.has(key)) return { error: { code: 'duplicatePair' }, pairs: [] };
    seen.add(key);
  }
  if (masters?.status === 'success') {
    const resourceIds = new Set(masters.resources.map((item) => item.id));
    const workerIds = new Set(masters.workers.map((item) => item.id));
    if (pairs.some((pair) => !resourceIds.has(pair.resource_id) || !workerIds.has(pair.worker_id))) {
      return { error: { code: 'unavailablePair' }, pairs: [] };
    }
  } else {
    return { error: { code: 'requiresMasters' }, pairs: [] };
  }
  return { error: null, pairs };
}

function normalizeImportResult(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const result = {};
  for (const key of IMPORT_COUNT_KEYS) {
    const value = Number(data[key]);
    if (!Number.isInteger(value) || value < 0) return null;
    result[key] = value;
  }
  if (!Array.isArray(data.warnings)) return null;
  result.warnings = data.warnings.map((warning) => {
    if (!warning || typeof warning !== 'object') return null;
    return {
      sheet: textValue(warning.sheet),
      row: warning.row === null || warning.row === undefined ? '' : String(warning.row),
      field: textValue(warning.field),
      message: textValue(warning.message),
    };
  }).filter(Boolean);
  result.sheets = Array.isArray(data.sheets_processed)
    ? data.sheets_processed.map((sheet) => textValue(sheet)).filter(Boolean)
    : [];
  return result;
}

function importErrorCodeFromStatus(status) {
  if (status === 400) return 'invalid';
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 409) return 'conflict';
  if (status === 413) return 'tooLarge';
  if (status === 415) return 'unsupportedType';
  if (status === 422) return 'structure';
  return 'unknown';
}

function importErrorDetails(data) {
  const detailsValue = data?.details;
  const raw = Array.isArray(detailsValue)
    ? detailsValue
    : (detailsValue && typeof detailsValue === 'object' ? [detailsValue] : []);
  if (raw.length === 0) return [];
  const details = [];
  for (const item of raw.slice(0, 20)) {
    if (!item || typeof item !== 'object') continue;
    const row = Number(item.row);
    const sheet = typeof item.sheet === 'string' ? item.sheet.trim().slice(0, 80) : '';
    const field = typeof item.field === 'string' ? item.field.trim() : '';
    if (!Number.isFinite(row) && !sheet && !field) continue;
    details.push({ row: Number.isFinite(row) ? row : null, sheet, field });
  }
  return details;
}

function safeFieldLabel(t, field) {
  if (!field) return emptyValue(t);
  const known = [...DAILY_INLINE_CONTENT_FIELDS, ...DAILY_SITE_FIELDS];
  if (known.includes(field)) return fieldLabel(t, field);
  return field.length > 40 ? field.slice(0, 40) : field;
}

function importErrorMessage(t, error) {
  const code = error?.code || 'unknown';
  if (['invalid', 'tooLarge', 'unsupportedType', 'structure'].includes(code)) {
    return t(`shipyardPrewarehouse.dailyNeeds.import.errors.${code}`);
  }
  if (code === 'invalidFile') {
    return t('shipyardPrewarehouse.dailyNeeds.import.invalidFile');
  }
  return errorText(t, code);
}

function inlineErrorText(t, error) {
  if (!error) return '';
  if (error.type === 'validation' && error.value) {
    return t(`shipyardPrewarehouse.dailyNeeds.validation.${error.value.code}`, {
      field: fieldLabel(t, error.value.field),
      max: error.value.max ?? DAILY_CONTENT_FIELD_MAX[error.value.field],
    });
  }
  if (error.type === 'field') {
    return t('shipyardPrewarehouse.dailyNeeds.inline.fieldInvalid', {
      field: fieldLabel(t, error.field),
    });
  }
  if (['incompletePair', 'duplicatePair', 'unavailablePair'].includes(error.code)) {
    return t(`shipyardPrewarehouse.dailyNeeds.assignmentsErrors.${error.code}`);
  }
  if (INLINE_ERROR_CODES.has(error.code)) {
    return t(`shipyardPrewarehouse.dailyNeeds.inline.errors.${error.code}`);
  }
  if (STANDARD_ROW_ERROR_CODES.has(error.code)) {
    return errorText(t, error.code);
  }
  return errorText(t, 'unknown');
}

export default function DailyNeedsPanel({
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
  const [listState, setListState] = useState({
    status: 'loading',
    items: [],
    total: 0,
    error: null,
  });
  const [createOpen, setCreateOpen] = useState(false);
  const [notice, setNotice] = useState(null);
  const { exportState, exporting, runExport } = usePagedCsvExport(t);
  const [masters, setMasters] = useState({
    status: 'idle',
    resources: [],
    workers: [],
    error: null,
  });
  const [mastersTick, setMastersTick] = useState(0);
  const [rowEdits, setRowEdits] = useState({});
  const [rowErrors, setRowErrors] = useState({});
  const [rowBusy, setRowBusy] = useState({});
  const [importState, setImportState] = useState({
    status: 'idle',
    result: null,
    error: null,
    fileName: '',
  });
  const fileInputRef = useRef(null);
  const importControllerRef = useRef(null);
  const importSeqRef = useRef(0);
  const rowControllersRef = useRef(new Set());
  const rowBusyRef = useRef(new Map());
  const epochRef = useRef(0);
  const mountedRef = useRef(true);

  const hasEditableRows = canWrite
    && listState.status === 'success'
    && listState.items.some((item) => isEditableStatus(item.application_status));
  const noActiveOptions = masters.status === 'success'
    && (masters.resources.length === 0 || masters.workers.length === 0);

  useEffect(() => {
    mountedRef.current = true;
    const controllers = rowControllersRef.current;
    const busy = rowBusyRef.current;
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      importSeqRef.current += 1;
      if (importControllerRef.current) {
        importControllerRef.current.abort();
        importControllerRef.current = null;
      }
      for (const controller of controllers) controller.abort();
      controllers.clear();
      busy.clear();
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    epochRef.current += 1;
    for (const actionController of rowControllersRef.current) actionController.abort();
    rowControllersRef.current.clear();
    Promise.resolve().then(async () => {
      if (!active || controller.signal.aborted) return;
      setRowEdits({});
      setRowBusy({});
      setRowErrors((previous) => {
        const kept = {};
        for (const [id, entry] of Object.entries(previous)) {
          if (entry?.persist) kept[id] = entry;
        }
        return Object.keys(kept).length === Object.keys(previous).length ? previous : kept;
      });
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
            error: errorCodeFromStatus(response?.status),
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

  useEffect(() => {
    if (!hasEditableRows) return undefined;
    const controller = new AbortController();
    let active = true;
    Promise.resolve().then(async () => {
      if (!active || controller.signal.aborted) return;
      setMasters({ status: 'loading', resources: [], workers: [], error: null });
      try {
        const [resourceResponse, workerResponse] = await Promise.all([
          api.get(`${RESOURCES_PATH}?warehouse_id=${encodeURIComponent(warehouseId)}`, {
            signal: controller.signal,
          }),
          api.get(`${WORKERS_PATH}?warehouse_id=${encodeURIComponent(warehouseId)}`, {
            signal: controller.signal,
          }),
        ]);
        if (!active || controller.signal.aborted) return;
        if (!resourceResponse?.ok || !workerResponse?.ok) {
          const failed = resourceResponse?.ok ? workerResponse : resourceResponse;
          setMasters({
            status: 'error',
            resources: [],
            workers: [],
            error: errorCodeFromStatus(failed?.status),
          });
          return;
        }
        const [resourceData, workerData] = await Promise.all([
          resourceResponse.json(),
          workerResponse.json(),
        ]);
        if (!active || controller.signal.aborted) return;
        const resources = Array.isArray(resourceData?.items)
          ? resourceData.items.filter((item) => item?.is_active === true)
          : [];
        const workers = Array.isArray(workerData?.items)
          ? workerData.items.filter((item) => item?.is_active === true)
          : [];
        setMasters({ status: 'success', resources, workers, error: null });
      } catch (caught) {
        if (!active || controller.signal.aborted) return;
        const code = errorCodeFromException(caught);
        if (code !== 'aborted') {
          setMasters({ status: 'error', resources: [], workers: [], error: code });
        }
      }
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [hasEditableRows, warehouseId, mastersTick]);

  let groupCount = MIN_ASSIGNMENT_GROUPS;
  for (const item of listState.items) {
    const serverCount = Array.isArray(item?.assignments) ? item.assignments.length : 0;
    const editCount = rowEdits[item.id]?.assignments?.length || 0;
    groupCount = Math.max(groupCount, serverCount, editCount);
  }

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
    runExport((signal) => runPagedCsvExport({
      api,
      path: DAILY_NEEDS_PATH,
      params: dailyNeedsFilterQuery(warehouseId, snapshot),
      itemsKey: 'items',
      columnsForRows: (rows) => buildDailyNeedsCsvColumns(t, maxAssignmentGroups(rows)),
      filenamePrefix: 'prewarehouse-daily-needs',
      signal,
    }));
  }

  function currentRow(item) {
    return rowEdits[item.id] || baseRowState(item);
  }

  function updateRow(item, updater) {
    setRowEdits((previous) => {
      const current = previous[item.id] || baseRowState(item);
      return { ...previous, [item.id]: updater(current) };
    });
  }

  function clearRowFeedback(id, field) {
    setRowErrors((previous) => {
      const current = previous[id];
      if (!current || current.persist) return previous;
      const fields = { ...(current.fields || {}) };
      if (field) delete fields[field];
      if (Object.keys(fields).length === 0) {
        const next = { ...previous };
        delete next[id];
        return next;
      }
      return { ...previous, [id]: { ...current, general: null, fields } };
    });
  }

  function setRowField(item, field, value) {
    updateRow(item, (current) => ({
      ...current,
      fields: { ...current.fields, [field]: value },
    }));
    clearRowFeedback(item.id, field);
  }

  function setRowSiteField(item, field, value) {
    updateRow(item, (current) => ({
      ...current,
      site: { ...current.site, [field]: value },
    }));
    clearRowFeedback(item.id, field);
  }

  function setAssignmentField(item, index, key, value) {
    updateRow(item, (current) => {
      const assignments = current.assignments.map((pair) => ({ ...pair }));
      while (assignments.length <= index) {
        assignments.push({ resource_id: '', worker_id: '' });
      }
      assignments[index] = { ...assignments[index], [key]: value };
      return { ...current, assignments };
    });
    clearRowFeedback(item.id, null);
  }

  function addAssignment(item) {
    updateRow(item, (current) => {
      const assignments = current.assignments.map((pair) => ({ ...pair }));
      assignments.push({ resource_id: '', worker_id: '' });
      return { ...current, assignments };
    });
    clearRowFeedback(item.id, null);
  }

  function removeAssignment(item, index) {
    updateRow(item, (current) => {
      const assignments = current.assignments.map((pair) => ({ ...pair }));
      if (index < assignments.length) assignments.splice(index, 1);
      return { ...current, assignments };
    });
    clearRowFeedback(item.id, null);
  }

  function cancelRow(item) {
    setRowEdits((previous) => {
      if (!previous[item.id]) return previous;
      const next = { ...previous };
      delete next[item.id];
      return next;
    });
    setRowErrors((previous) => {
      if (!previous[item.id] || previous[item.id].persist) return previous;
      const next = { ...previous };
      delete next[item.id];
      return next;
    });
  }

  function setRowValidation(id, validation) {
    setRowErrors((previous) => ({
      ...previous,
      [id]: {
        general: { type: 'validation', value: validation },
        fields: {
          ...(previous[id]?.fields || {}),
          [validation.field]: { type: 'validation', value: validation },
        },
      },
    }));
  }

  function setRowGeneralError(id, code, options = {}) {
    setRowErrors((previous) => ({
      ...previous,
      [id]: {
        general: { type: 'request', code },
        fields: {},
        persist: Boolean(options.persist),
      },
    }));
  }

  function setRowFieldError(id, field) {
    setRowErrors((previous) => ({
      ...previous,
      [id]: {
        general: previous[id]?.general || null,
        fields: {
          ...(previous[id]?.fields || {}),
          [field]: { type: 'field', field },
        },
      },
    }));
  }

  function clearRowErrors(id) {
    setRowErrors((previous) => {
      if (!previous[id]) return previous;
      const next = { ...previous };
      delete next[id];
      return next;
    });
  }

  function beginRowAction(item, kind) {
    const id = item.id;
    if (rowBusyRef.current.has(id)) return null;
    const token = Symbol('row-action');
    rowBusyRef.current.set(id, token);
    const controller = new AbortController();
    rowControllersRef.current.add(controller);
    const epoch = epochRef.current;
    setRowBusy((previous) => ({ ...previous, [id]: kind }));
    clearRowErrors(id);
    return {
      id,
      controller,
      token,
      isCurrent: () => (
        mountedRef.current
        && epochRef.current === epoch
        && !controller.signal.aborted
      ),
      finish() {
        rowControllersRef.current.delete(controller);
        if (rowBusyRef.current.get(id) === token) {
          rowBusyRef.current.delete(id);
          if (mountedRef.current) {
            setRowBusy((previous) => {
              if (!previous[id]) return previous;
              const next = { ...previous };
              delete next[id];
              return next;
            });
          }
        }
      },
    };
  }

  async function handleRowResponseError(response, id, isCurrent) {
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (!isCurrent()) return;
    const status = response?.status;
    const reason = typeof data?.reason === 'string' ? data.reason : null;
    const field = typeof data?.field === 'string' ? data.field : null;
    if (status === 409) {
      if (reason === 'ASSIGNMENTS_REQUIRED') {
        setRowGeneralError(id, 'assignmentsRequired');
        return;
      }
      if (reason === 'APPLICATION_LOCKED') {
        setRowGeneralError(id, 'applicationLocked', { persist: true });
        refreshList();
        return;
      }
      if (reason === 'NOT_EDITABLE') {
        setRowGeneralError(id, 'notEditable', { persist: true });
        refreshList();
        return;
      }
      setRowGeneralError(id, 'conflict');
      return;
    }
    if (status === 422 || status === 400) {
      const knownFields = [...DAILY_INLINE_CONTENT_FIELDS, ...DAILY_SITE_FIELDS];
      if (field && knownFields.includes(field)) {
        setRowFieldError(id, field);
      } else {
        setRowGeneralError(id, 'invalid');
      }
      return;
    }
    setRowGeneralError(id, errorCodeFromStatus(status));
  }

  async function saveRow(item) {
    const context = beginRowAction(item, 'save');
    if (!context) return;
    const { id, controller, isCurrent } = context;
    try {
      const state = currentRow(item);
      const built = buildChangedContentPayload(state.fields, item);
      if (built.error) {
        setRowValidation(id, built.error);
        return;
      }
      const contentDirty = Object.keys(built.payload).length > 0;
      const assignmentsDirty = assignmentsIsDirty(item, state);
      if (!contentDirty && !assignmentsDirty) {
        setRowGeneralError(id, 'noChanges');
        return;
      }
      let assignmentPayload = null;
      if (assignmentsDirty) {
        if (masters.status !== 'success') {
          setRowGeneralError(id, masters.status === 'error' ? 'mastersError' : 'mastersLoading');
          return;
        }
        const validated = validateAssignments(state, masters);
        if (validated.error) {
          setRowGeneralError(id, validated.error.code);
          return;
        }
        assignmentPayload = validated.pairs;
      }
      let changed = false;
      if (contentDirty) {
        const response = await api.patch(
          `${DAILY_NEEDS_PATH}/${encodeURIComponent(id)}`,
          built.payload,
          { signal: controller.signal },
        );
        if (!isCurrent()) return;
        if (!response?.ok) {
          await handleRowResponseError(response, id, isCurrent);
          return;
        }
        changed = true;
      }
      if (assignmentPayload) {
        const response = await api.put(
          `${DAILY_NEEDS_PATH}/${encodeURIComponent(id)}/assignments`,
          { assignments: assignmentPayload },
          { signal: controller.signal },
        );
        if (!isCurrent()) return;
        if (!response?.ok) {
          await handleRowResponseError(response, id, isCurrent);
          return;
        }
        changed = true;
      }
      if (changed) {
        setNotice('rowSaved');
        refreshList();
      }
    } catch (caught) {
      if (!isCurrent()) return;
      const code = errorCodeFromException(caught);
      if (code !== 'aborted') setRowGeneralError(id, code);
    } finally {
      context.finish();
    }
  }

  async function submitRow(item) {
    const context = beginRowAction(item, 'submit');
    if (!context) return;
    const { id, controller, isCurrent } = context;
    try {
      const state = currentRow(item);
      if (masters.status !== 'success') {
        setRowGeneralError(id, masters.status === 'error' ? 'mastersError' : 'mastersLoading');
        return;
      }
      if (siteIsDirty(item, state)) {
        setRowGeneralError(id, 'siteUnsaved');
        return;
      }
      const built = buildChangedContentPayload(state.fields, item);
      if (built.error) {
        setRowValidation(id, built.error);
        return;
      }
      const validated = validateAssignments(state, masters);
      if (validated.error) {
        setRowGeneralError(id, validated.error.code);
        return;
      }
      const contentDirty = Object.keys(built.payload).length > 0;
      const assignmentsDirty = assignmentsIsDirty(item, state);
      if (contentDirty) {
        const response = await api.patch(
          `${DAILY_NEEDS_PATH}/${encodeURIComponent(id)}`,
          built.payload,
          { signal: controller.signal },
        );
        if (!isCurrent()) return;
        if (!response?.ok) {
          await handleRowResponseError(response, id, isCurrent);
          return;
        }
      }
      if (assignmentsDirty) {
        const response = await api.put(
          `${DAILY_NEEDS_PATH}/${encodeURIComponent(id)}/assignments`,
          { assignments: validated.pairs },
          { signal: controller.signal },
        );
        if (!isCurrent()) return;
        if (!response?.ok) {
          await handleRowResponseError(response, id, isCurrent);
          return;
        }
      }
      const response = await api.post(
        `${DAILY_NEEDS_PATH}/${encodeURIComponent(id)}/application/submit`,
        {},
        { signal: controller.signal },
      );
      if (!isCurrent()) return;
      if (!response?.ok) {
        await handleRowResponseError(response, id, isCurrent);
        return;
      }
      setNotice(item.application_status === 'REJECTED' ? 'resubmitted' : 'submitted');
      refreshList();
    } catch (caught) {
      if (!isCurrent()) return;
      const code = errorCodeFromException(caught);
      if (code !== 'aborted') setRowGeneralError(id, code);
    } finally {
      context.finish();
    }
  }

  async function saveSiteRow(item) {
    const context = beginRowAction(item, 'site');
    if (!context) return;
    const { id, controller, isCurrent } = context;
    try {
      const state = currentRow(item);
      const built = buildChangedSiteStatusPayload(state.site, item);
      if (built.error) {
        setRowValidation(id, built.error);
        return;
      }
      if (Object.keys(built.payload).length === 0) {
        setRowGeneralError(id, 'siteNoChanges');
        return;
      }
      const response = await api.patch(
        `${DAILY_NEEDS_PATH}/${encodeURIComponent(id)}/site-status`,
        built.payload,
        { signal: controller.signal },
      );
      if (!isCurrent()) return;
      if (!response?.ok) {
        await handleRowResponseError(response, id, isCurrent);
        return;
      }
      setNotice('siteSavedRow');
      refreshList();
    } catch (caught) {
      if (!isCurrent()) return;
      const code = errorCodeFromException(caught);
      if (code !== 'aborted') setRowGeneralError(id, code);
    } finally {
      context.finish();
    }
  }

  function triggerImportPick() {
    if (!canWrite || importState.status === 'uploading' || importControllerRef.current) return;
    if (!fileInputRef.current) return;
    fileInputRef.current.value = '';
    fileInputRef.current.click();
  }

  function cancelImport() {
    if (importState.status !== 'uploading') return;
    importSeqRef.current += 1;
    const controller = importControllerRef.current;
    importControllerRef.current = null;
    if (controller) controller.abort();
    if (!mountedRef.current) return;
    setImportState({ status: 'idle', result: null, error: null, fileName: '' });
    setNotice('importCancelled');
  }

  async function uploadImportFile(file) {
    if (!canWrite || importControllerRef.current) return;
    const name = String(file?.name || '');
    setNotice(null);
    if (!/\.xlsx$/i.test(name)) {
      setImportState({ status: 'error', result: null, error: { code: 'invalidFile', details: [] }, fileName: name });
      return;
    }
    importSeqRef.current += 1;
    const seq = importSeqRef.current;
    const controller = new AbortController();
    importControllerRef.current = controller;
    setImportState({ status: 'uploading', result: null, error: null, fileName: name });
    const form = new FormData();
    form.append('file', file);
    form.append('warehouse_id', String(warehouseId));
    try {
      const response = await api.postForm(DAILY_NEEDS_IMPORT_PATH, form, {
        signal: controller.signal,
      });
      if (!mountedRef.current || importSeqRef.current !== seq || controller.signal.aborted) return;
      if (importControllerRef.current === controller) importControllerRef.current = null;
      if (!response?.ok) {
        let data = null;
        try {
          data = await response.json();
        } catch {
          data = null;
        }
        if (!mountedRef.current || importSeqRef.current !== seq || controller.signal.aborted) return;
        setImportState({
          status: 'error',
          result: null,
          error: {
            code: importErrorCodeFromStatus(response?.status),
            details: importErrorDetails(data),
          },
          fileName: name,
        });
        return;
      }
      let data = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      }
      if (!mountedRef.current || importSeqRef.current !== seq || controller.signal.aborted) return;
      const result = normalizeImportResult(data);
      if (!result) {
        setImportState({
          status: 'error',
          result: null,
          error: { code: 'unknown', details: [] },
          fileName: name,
        });
        return;
      }
      setImportState({ status: 'success', result, error: null, fileName: name });
      refreshList();
    } catch (caught) {
      if (!mountedRef.current || importSeqRef.current !== seq || controller.signal.aborted) return;
      if (importControllerRef.current === controller) importControllerRef.current = null;
      const code = errorCodeFromException(caught);
      if (code === 'aborted') return;
      setImportState({
        status: 'error',
        result: null,
        error: { code, details: [] },
        fileName: name,
      });
    }
  }

  function handleImportInput(event) {
    const input = event.target;
    const file = input?.files?.[0] || null;
    if (input) input.value = '';
    if (!file) return;
    uploadImportFile(file);
  }

  function fieldAria(field, rowLabel) {
    return `${fieldLabel(t, field)} · ${rowLabel}`;
  }

  function renderContentCell(item, state, field, rowLabel, busy, errors) {
    const editable = canWrite && isEditableStatus(item.application_status);
    const fieldError = errors?.fields?.[field] || null;
    return (
      <td
        key={field}
        className="daily-need-inline-cell"
        data-testid={`daily-need-cell-${item.id}-${field}`}
      >
        {editable ? (
          <div className="daily-need-inline-field">
            <input
              type="text"
              className="form-input daily-need-inline-input"
              value={state.fields[field]}
              aria-label={fieldAria(field, rowLabel)}
              aria-invalid={fieldError ? true : undefined}
              disabled={Boolean(busy)}
              onChange={(event) => setRowField(item, field, event.target.value)}
              data-testid={`daily-need-input-${item.id}-${field}`}
            />
            {fieldError && (
              <span
                className="daily-need-inline-field-error"
                role="alert"
                data-testid={`daily-need-field-error-${item.id}-${field}`}
              >
                {inlineErrorText(t, fieldError)}
              </span>
            )}
          </div>
        ) : (
          <span className={field === 'ship_no' || field === 'pallet_no' ? 'mono' : undefined}>
            {displayText(t, item[field])}
          </span>
        )}
      </td>
    );
  }

  function renderSiteCell(item, state, field, rowLabel, busy, errors) {
    const fieldError = errors?.fields?.[field] || null;
    return (
      <td
        key={field}
        className="daily-need-inline-cell"
        data-testid={`daily-need-cell-${item.id}-${field}`}
      >
        {canWrite ? (
          <div className="daily-need-inline-field">
            <input
              type="text"
              className="form-input daily-need-inline-input"
              value={state.site[field]}
              aria-label={fieldAria(field, rowLabel)}
              aria-invalid={fieldError ? true : undefined}
              disabled={Boolean(busy)}
              onChange={(event) => setRowSiteField(item, field, event.target.value)}
              data-testid={`daily-need-site-input-${item.id}-${field}`}
            />
            {fieldError && (
              <span
                className="daily-need-inline-field-error"
                role="alert"
                data-testid={`daily-need-field-error-${item.id}-${field}`}
              >
                {inlineErrorText(t, fieldError)}
              </span>
            )}
          </div>
        ) : (
          <span>{displayText(t, item[field])}</span>
        )}
      </td>
    );
  }

  function renderAssignmentCell(item, state, index, kind, editableRow, rowLabel, busy) {
    const idKey = kind === 'resource' ? 'resource_id' : 'worker_id';
    const nameKey = kind === 'resource' ? 'resource_name' : 'worker_name';
    const labelKey = kind === 'resource' ? 'resourceLabel' : 'workerLabel';
    const options = kind === 'resource' ? masters.resources : masters.workers;
    const pair = state.assignments[index] || { resource_id: '', worker_id: '' };
    const currentId = textValue(pair[idKey]);
    const originalPair = Array.isArray(item.assignments) ? item.assignments[index] : null;
    const currentName = originalPair?.[nameKey] || originalPair?.[idKey] || '';
    const needsUnavailableOption = currentId && !options.some((option) => option.id === currentId);
    return (
      <td
        key={`${kind}-${index}`}
        className="daily-need-inline-cell"
        data-testid={`daily-need-cell-${item.id}-${kind}-${index + 1}`}
      >
        {editableRow ? (
          <div className="daily-need-inline-field">
            <select
              className="form-select daily-need-inline-select"
              value={currentId}
              aria-label={`${t(`shipyardPrewarehouse.dailyNeeds.assignments.${labelKey}`)} ${index + 1} · ${rowLabel}`}
              disabled={Boolean(busy) || masters.status !== 'success'}
              onChange={(event) => setAssignmentField(item, index, idKey, event.target.value)}
              data-testid={`daily-need-${kind}-${item.id}-${index + 1}`}
            >
              <option value="">
                {t(kind === 'resource'
                  ? 'shipyardPrewarehouse.dailyNeeds.inline.selectResource'
                  : 'shipyardPrewarehouse.dailyNeeds.inline.selectWorker')}
              </option>
              {options.map((option) => (
                <option key={option.id} value={option.id}>{option.name}</option>
              ))}
              {needsUnavailableOption && (
                <option value={currentId}>
                  {`${currentName || currentId}（${t('shipyardPrewarehouse.dailyNeeds.assignments.unavailable')}）`}
                </option>
              )}
            </select>
            {kind === 'resource' && index < state.assignments.length && (
              <button
                type="button"
                className="btn btn-sm daily-need-inline-remove"
                disabled={Boolean(busy)}
                onClick={() => removeAssignment(item, index)}
                aria-label={`${t('shipyardPrewarehouse.dailyNeeds.assignments.removeLabel', { index: index + 1 })} · ${rowLabel}`}
                data-testid={`daily-need-remove-assignment-${item.id}-${index + 1}`}
              >
                {t('shipyardPrewarehouse.dailyNeeds.assignments.remove')}
              </button>
            )}
          </div>
        ) : (
          <span>
            {displayText(t, assignmentCellText(item, index, nameKey, idKey))}
          </span>
        )}
      </td>
    );
  }

  const total = listState.total || 0;
  const totalPages = Math.max(1, Math.ceil(total / DAILY_NEED_PAGE_SIZE));
  const page = Math.floor(offset / DAILY_NEED_PAGE_SIZE) + 1;
  const importing = importState.status === 'uploading';
  const importResult = importState.status === 'success' ? importState.result : null;
  const importError = importState.status === 'error' ? importState.error : null;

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
              className="btn btn-sm"
              onClick={() => setCreateOpen(true)}
              data-testid="daily-needs-new"
            >
              {t('shipyardPrewarehouse.dailyNeeds.list.new')}
            </button>
          )}
          {canWrite && (
            <>
              <input
                ref={fileInputRef}
                type="file"
                accept=".xlsx"
                className="daily-needs-import-file"
                aria-label={t('shipyardPrewarehouse.dailyNeeds.import.fileInputLabel')}
                disabled={importing}
                onChange={handleImportInput}
                data-testid="daily-needs-import-file"
              />
              <button
                type="button"
                className="btn btn-primary"
                onClick={triggerImportPick}
                disabled={importing}
                data-testid="daily-needs-import"
              >
                {importing
                  ? t('shipyardPrewarehouse.dailyNeeds.import.importing')
                  : t('shipyardPrewarehouse.dailyNeeds.import.button')}
              </button>
              {importing && (
                <button
                  type="button"
                  className="btn"
                  onClick={cancelImport}
                  data-testid="daily-needs-import-cancel"
                >
                  {t('shipyardPrewarehouse.dailyNeeds.import.cancel')}
                </button>
              )}
            </>
          )}
        </div>
      </div>

      <PrewarehouseCsvExportFeedback
        state={exportState}
        testId="daily-needs-export-feedback"
      />

      {notice && (
        <div className="shipyard-notice shipyard-notice-success" role="status" data-testid="daily-needs-success">
          {t(`shipyardPrewarehouse.dailyNeeds.notices.${notice}`)}
        </div>
      )}

      {importError && (
        <div className="shipyard-notice shipyard-notice-error" role="alert" data-testid="daily-needs-import-error">
          <span>{importErrorMessage(t, importError)}</span>
          {Array.isArray(importError.details) && importError.details.length > 0 && (
            <ul className="daily-needs-import-error-details" data-testid="daily-needs-import-error-details">
              {importError.details.map((detail, index) => (
                <li key={`${detail.sheet}-${detail.row}-${detail.field}-${index}`}>
                  {t('shipyardPrewarehouse.dailyNeeds.import.errors.rowDetail', {
                    sheet: detail.sheet || t('shipyardPrewarehouse.dailyNeeds.import.unknownSheet'),
                    row: detail.row === null ? emptyValue(t) : detail.row,
                    field: detail.field
                      ? safeFieldLabel(t, detail.field)
                      : t('shipyardPrewarehouse.dailyNeeds.import.unknownField'),
                  })}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {importResult && (
        <div className="daily-needs-import-result" role="status" data-testid="daily-needs-import-result">
          <div className="daily-needs-import-result-head">
            <strong>{t('shipyardPrewarehouse.dailyNeeds.import.resultTitle')}</strong>
            {importState.fileName && (
              <span className="daily-need-cell-note" data-testid="daily-needs-import-file-name">
                {importState.fileName}
              </span>
            )}
          </div>
          <div className="daily-needs-import-counts">
            {IMPORT_COUNT_KEYS.map((key) => (
              <span
                key={key}
                className="daily-needs-import-count"
                data-testid={`daily-needs-import-count-${key}`}
              >
                {t(`shipyardPrewarehouse.dailyNeeds.import.counts.${key}`)}：{importResult[key]}
              </span>
            ))}
          </div>
          {importResult.sheets.length > 0 && (
            <p className="daily-need-cell-note" data-testid="daily-needs-import-sheets">
              {t('shipyardPrewarehouse.dailyNeeds.import.sheets', {
                sheets: importResult.sheets.join('、'),
              })}
            </p>
          )}
          <p className="daily-need-inline-hint">
            {t('shipyardPrewarehouse.dailyNeeds.import.draftHint')}
          </p>
          <div className="daily-needs-import-warnings" data-testid="daily-needs-import-warnings">
            <strong>
              {t('shipyardPrewarehouse.dailyNeeds.import.warningsTitle', {
                count: importResult.warnings.length,
              })}
            </strong>
            {importResult.warnings.length === 0 ? (
              <p>{t('shipyardPrewarehouse.dailyNeeds.import.noWarnings')}</p>
            ) : (
              <ul>
                {importResult.warnings.map((warning, index) => (
                  <li key={index} data-testid={`daily-needs-import-warning-${index}`}>
                    {t('shipyardPrewarehouse.dailyNeeds.import.warningLine', {
                      sheet: warning.sheet || t('shipyardPrewarehouse.dailyNeeds.import.unknownSheet'),
                      row: warning.row === '' ? emptyValue(t) : warning.row,
                      field: safeFieldLabel(t, warning.field),
                      message: warning.message || emptyValue(t),
                    })}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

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

      {hasEditableRows && masters.status === 'error' && (
        <div className="shipyard-notice shipyard-notice-error" role="alert" data-testid="daily-needs-masters-error">
          <span>{t('shipyardPrewarehouse.dailyNeeds.inline.mastersError')}</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setMastersTick((value) => value + 1)}
            data-testid="daily-needs-masters-retry"
          >
            {t('shipyardPrewarehouse.dailyNeeds.retry')}
          </button>
        </div>
      )}
      {hasEditableRows && masters.status === 'loading' && (
        <p className="daily-need-inline-hint" role="status" data-testid="daily-needs-masters-loading">
          {t('shipyardPrewarehouse.dailyNeeds.inline.mastersLoading')}
        </p>
      )}
      {hasEditableRows && noActiveOptions && (
        <div className="shipyard-notice shipyard-notice-warning" role="status" data-testid="daily-needs-no-options">
          {t('shipyardPrewarehouse.dailyNeeds.inline.noActiveOptions')}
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
        <div className="shipyard-table-wrap daily-needs-table-wrap">
          <table className="daily-needs-table daily-needs-inline-table" data-testid="daily-needs-table">
            <thead>
              <tr>
                {LEADING_FIELDS.map((field) => (
                  <th key={field} data-testid={`daily-needs-col-${field}`}>
                    {fieldLabel(t, field)}
                  </th>
                ))}
                {Array.from({ length: groupCount }, (_, index) => (
                  <Fragment key={`assignment-head-${index}`}>
                    <th data-testid={`daily-needs-col-resource-${index + 1}`}>
                      {assignmentHeader(t, 'resource', index + 1)}
                    </th>
                    <th data-testid={`daily-needs-col-worker-${index + 1}`}>
                      {assignmentHeader(t, 'worker', index + 1)}
                    </th>
                  </Fragment>
                ))}
                {TRAILING_SITE_FIELDS.map((field) => (
                  <th key={field} data-testid={`daily-needs-col-${field}`}>
                    {fieldLabel(t, field)}
                  </th>
                ))}
                <th data-testid="daily-needs-col-status">
                  {t('shipyardPrewarehouse.dailyNeeds.list.columns.status')}
                </th>
                <th data-testid="daily-needs-col-outbound">
                  {t('shipyardPrewarehouse.dailyNeeds.list.columns.outboundAndOrder')}
                </th>
                <th data-testid="daily-needs-col-rejection">
                  {t('shipyardPrewarehouse.dailyNeeds.list.columns.rejectionReason')}
                </th>
                <th data-testid="daily-needs-col-updated">
                  {t('shipyardPrewarehouse.dailyNeeds.list.columns.updatedAt')}
                </th>
                <th data-testid="daily-needs-col-actions">
                  {t('shipyardPrewarehouse.dailyNeeds.actions')}
                </th>
              </tr>
            </thead>
            <tbody>
              {listState.items.map((item) => {
                const rowState = currentRow(item);
                const rowError = rowErrors[item.id] || null;
                const errors = rowError ? { general: rowError.general, fields: rowError.fields || {} } : null;
                const busy = rowBusy[item.id] || null;
                const editableRow = canWrite && isEditableStatus(item.application_status);
                const contentDirty = editableRow && contentIsDirty(item, rowState);
                const assignmentsDirty = editableRow && assignmentsIsDirty(item, rowState);
                const siteDirty = canWrite && siteIsDirty(item, rowState);
                const rowDirty = contentDirty || assignmentsDirty || siteDirty;
                const rowKey = item.ship_no || item.pallet_no || item.id;
                const rowLabel = t('shipyardPrewarehouse.dailyNeeds.inline.rowLabel', { row: rowKey });
                const submitDisabled = Boolean(busy) || masters.status !== 'success' || noActiveOptions;
                return (
                  <tr key={item.id} data-testid={`daily-need-row-${item.id}`}>
                    {LEADING_FIELDS.map((field) => (
                      DAILY_SITE_FIELDS.includes(field)
                        ? renderSiteCell(item, rowState, field, rowLabel, busy, errors)
                        : renderContentCell(item, rowState, field, rowLabel, busy, errors)
                    ))}
                    {Array.from({ length: groupCount }, (_, index) => (
                      <Fragment key={`assignment-cell-${index}`}>
                        {renderAssignmentCell(item, rowState, index, 'resource', editableRow, rowLabel, busy)}
                        {renderAssignmentCell(item, rowState, index, 'worker', editableRow, rowLabel, busy)}
                      </Fragment>
                    ))}
                    {TRAILING_SITE_FIELDS.map((field) => (
                      renderSiteCell(item, rowState, field, rowLabel, busy, errors)
                    ))}
                    <td data-testid={`daily-need-cell-${item.id}-status`}>
                      <span className={`daily-need-status daily-need-status-${String(item.application_status).toLowerCase()}`}>
                        {statusLabel(t, item.application_status)}
                      </span>
                    </td>
                    <td data-testid={`daily-need-cell-${item.id}-outbound`}>
                      <div className="daily-need-cell-stack">
                        {dailyOutboundListLinkText(t, item) && (
                          <span
                            className="daily-need-cell-note"
                            data-testid={`daily-need-outbound-link-${item.id}`}
                          >
                            {dailyOutboundListLinkText(t, item)}
                          </span>
                        )}
                        <span
                          className="mono daily-need-cell-note"
                          data-testid={`daily-need-outbound-order-${item.id}`}
                        >
                          {displayText(t, item.outbound_order_id)}
                        </span>
                      </div>
                    </td>
                    <td
                      className={item.rejection_reason ? 'daily-need-rejection-cell' : undefined}
                      data-testid={`daily-need-cell-${item.id}-rejection`}
                    >
                      {displayText(t, item.rejection_reason)}
                    </td>
                    <td data-testid={`daily-need-cell-${item.id}-updated`}>
                      {formatDateTime(item.updated_at)}
                    </td>
                    <td className="daily-need-inline-actions-cell">
                      <div className="daily-need-row-actions">
                        {editableRow && (
                          <>
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              disabled={Boolean(busy)}
                              onClick={() => saveRow(item)}
                              data-testid={`daily-need-save-${item.id}`}
                            >
                              {busy === 'save'
                                ? t('shipyardPrewarehouse.dailyNeeds.saving')
                                : t('shipyardPrewarehouse.dailyNeeds.inline.save')}
                            </button>
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              disabled={submitDisabled}
                              onClick={() => submitRow(item)}
                              data-testid={`daily-need-submit-${item.id}`}
                            >
                              {busy === 'submit'
                                ? t('shipyardPrewarehouse.dailyNeeds.inline.submitting')
                                : (item.application_status === 'REJECTED'
                                  ? t('shipyardPrewarehouse.dailyNeeds.inline.resubmit')
                                  : t('shipyardPrewarehouse.dailyNeeds.inline.submit'))}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={Boolean(busy) || !rowDirty}
                              onClick={() => cancelRow(item)}
                              data-testid={`daily-need-cancel-${item.id}`}
                            >
                              {t('shipyardPrewarehouse.dailyNeeds.inline.cancel')}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={Boolean(busy) || rowState.assignments.length < groupCount}
                              onClick={() => addAssignment(item)}
                              data-testid={`daily-need-add-assignment-${item.id}`}
                            >
                              {t('shipyardPrewarehouse.dailyNeeds.inline.addAssignment')}
                            </button>
                          </>
                        )}
                        {canWrite && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={Boolean(busy) || !siteDirty}
                            onClick={() => saveSiteRow(item)}
                            data-testid={`daily-need-site-save-${item.id}`}
                          >
                            {busy === 'site'
                              ? t('shipyardPrewarehouse.dailyNeeds.saving')
                              : t('shipyardPrewarehouse.dailyNeeds.inline.saveSite')}
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => onOpenDetail(item.id)}
                          data-testid={`daily-need-view-${item.id}`}
                        >
                          {t('shipyardPrewarehouse.dailyNeeds.list.view')}
                        </button>
                      </div>
                      {errors?.general && (
                        <div
                          className="daily-need-inline-error"
                          role="alert"
                          data-testid={`daily-need-inline-error-${item.id}`}
                        >
                          {inlineErrorText(t, errors.general)}
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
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

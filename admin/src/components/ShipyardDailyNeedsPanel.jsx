import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.js';
import {
  PrewarehouseCsvExportButton,
  PrewarehouseCsvExportFeedback,
} from './PrewarehouseCsvExportControls.jsx';
import { DailyNeedContentModal } from './ShipyardDailyNeedDetail.jsx';
import MultiSelectFilter from './MultiSelectFilter.jsx';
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
const DAILY_NEEDS_FILTER_FIELDS = ['application_status', 'ship_no', 'pallet_no'];
const EDITABLE_STATUSES = ['DRAFT', 'REJECTED'];
const IMPORT_COUNT_KEYS = ['created', 'updated', 'unchanged', 'locked_preserved', 'assignments_updated'];

function emptyFilters() {
  return { application_status: [], ship_no: [], pallet_no: [] };
}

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
    for (const value of Array.isArray(filters[field]) ? filters[field] : []) {
      if (value) query.append(field, value);
    }
  }
  return query;
}

function hasActiveFilters(filters) {
  return DAILY_NEEDS_FILTER_FIELDS.some(
    (field) => Array.isArray(filters[field]) && filters[field].length > 0,
  );
}

function isEditableStatus(status) {
  return EDITABLE_STATUSES.includes(status);
}

function maxAssignmentGroups(rows) {
  let max = 3;
  for (const row of Array.isArray(rows) ? rows : []) {
    const count = Array.isArray(row?.assignments) ? row.assignments.length : 0;
    if (count > max) max = count;
  }
  return max;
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

function filterValueLabel(t, field, value) {
  return field === 'application_status' ? statusLabel(t, value) : value;
}

export default function DailyNeedsPanel({
  warehouseId,
  user,
  onOpenDetail,
  reloadSignal,
}) {
  const { t } = useTranslation();
  const canWrite = canWriteDailyNeeds(user);
  const [appliedFilters, setAppliedFilters] = useState(emptyFilters);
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
  const [filterOptionsState, setFilterOptionsState] = useState({
    status: 'loading',
    error: null,
    application_status: DAILY_NEED_STATUSES,
    ship_no: [],
    pallet_no: [],
  });
  const { exportState, exporting, runExport } = usePagedCsvExport(t);
  const [importState, setImportState] = useState({
    status: 'idle',
    result: null,
    error: null,
    fileName: '',
  });
  const fileInputRef = useRef(null);
  const importControllerRef = useRef(null);
  const importSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      importSeqRef.current += 1;
      if (importControllerRef.current) {
        importControllerRef.current.abort();
        importControllerRef.current = null;
      }
    };
  }, []);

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
    const controller = new AbortController();
    let active = true;
    Promise.resolve().then(async () => {
      if (!active || controller.signal.aborted) return;
      setFilterOptionsState((previous) => ({ ...previous, status: 'loading', error: null }));
      try {
        const response = await api.get(
          `${DAILY_NEEDS_PATH}/filter-options?warehouse_id=${encodeURIComponent(warehouseId)}`,
          { signal: controller.signal },
        );
        if (!active || controller.signal.aborted) return;
        if (!response?.ok) {
          setFilterOptionsState((previous) => ({
            ...previous,
            status: 'error',
            error: errorCodeFromStatus(response?.status),
            application_status: DAILY_NEED_STATUSES,
          }));
          return;
        }
        let data = null;
        try {
          data = await response.json();
        } catch {
          data = null;
        }
        if (!active || controller.signal.aborted) return;
        if (!data || typeof data !== 'object') {
          setFilterOptionsState((previous) => ({
            ...previous,
            status: 'error',
            error: 'unknown',
            application_status: DAILY_NEED_STATUSES,
          }));
          return;
        }
        const statuses = Array.isArray(data.application_status) && data.application_status.length > 0
          ? data.application_status.map((value) => String(value))
          : [...DAILY_NEED_STATUSES];
        const shipNos = Array.isArray(data.ship_no)
          ? data.ship_no.map((value) => String(value)).filter(Boolean)
          : [];
        const palletNos = Array.isArray(data.pallet_no)
          ? data.pallet_no.map((value) => String(value)).filter(Boolean)
          : [];
        setFilterOptionsState({
          status: 'success',
          error: null,
          application_status: statuses,
          ship_no: shipNos,
          pallet_no: palletNos,
        });
      } catch (caught) {
        if (!active || controller.signal.aborted) return;
        const code = errorCodeFromException(caught);
        if (code !== 'aborted') {
          setFilterOptionsState((previous) => ({
            ...previous,
            status: 'error',
            error: code,
            application_status: DAILY_NEED_STATUSES,
          }));
        }
      }
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [warehouseId, refreshTick, reloadSignal]);

  function changeFilter(field, values) {
    setNotice(null);
    setAppliedFilters((previous) => ({ ...previous, [field]: values }));
    setOffset(0);
  }

  function removeFilterValue(field, value) {
    changeFilter(
      field,
      (appliedFilters[field] || []).filter((item) => item !== value),
    );
  }

  function clearFilters() {
    setAppliedFilters(emptyFilters());
    setOffset(0);
    setNotice(null);
  }

  function refreshList() {
    setRefreshTick((value) => value + 1);
  }

  function goToOffset(nextOffset) {
    setOffset(nextOffset);
  }

  function handleCreated(data) {
    setCreateOpen(false);
    setNotice(data?.id ? null : 'createdRefresh');
    refreshList();
    if (data?.id) onOpenDetail(data.id);
  }

  function exportDailyNeeds() {
    const snapshot = {
      application_status: [...appliedFilters.application_status],
      ship_no: [...appliedFilters.ship_no],
      pallet_no: [...appliedFilters.pallet_no],
    };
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
      // Keep the current column filters. The list refreshes with them, and if
      // the imported rows fall outside the filter the filtered-empty state
      // explains why and offers "clear filters" (never looks like data loss).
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

  const total = listState.total || 0;
  const totalPages = Math.max(1, Math.ceil(total / DAILY_NEED_PAGE_SIZE));
  const page = Math.floor(offset / DAILY_NEED_PAGE_SIZE) + 1;
  const importing = importState.status === 'uploading';
  const importResult = importState.status === 'success' ? importState.result : null;
  const importError = importState.status === 'error' ? importState.error : null;
  const activeFilters = hasActiveFilters(appliedFilters);
  const filterChips = [];
  for (const field of DAILY_NEEDS_FILTER_FIELDS) {
    for (const value of appliedFilters[field] || []) {
      filterChips.push({ field, value, label: filterValueLabel(t, field, value) });
    }
  }
  const filterOptionsLoading = filterOptionsState.status === 'loading';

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
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setCreateOpen(true)}
                data-testid="daily-needs-new"
              >
                {t('shipyardPrewarehouse.dailyNeeds.list.new')}
              </button>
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

      <div className="daily-needs-filters" data-testid="daily-needs-filters" role="group" aria-label={t('shipyardPrewarehouse.dailyNeeds.filters.title')}>
        <MultiSelectFilter
          id="daily-needs-filter-status"
          label={t('shipyardPrewarehouse.dailyNeeds.filters.status')}
          options={filterOptionsState.application_status}
          selected={appliedFilters.application_status}
          onChange={(values) => changeFilter('application_status', values)}
          testId="daily-needs-filter-status"
          loading={filterOptionsLoading}
          loadingText={t('shipyardPrewarehouse.dailyNeeds.filters.optionsLoading')}
          emptyText={t('shipyardPrewarehouse.dailyNeeds.filters.optionsEmpty')}
          clearText={t('shipyardPrewarehouse.dailyNeeds.filters.clearColumn')}
          formatOption={(value) => statusLabel(t, value)}
        />
        <MultiSelectFilter
          id="daily-needs-filter-ship-no"
          label={fieldLabel(t, 'ship_no')}
          options={filterOptionsState.ship_no}
          selected={appliedFilters.ship_no}
          onChange={(values) => changeFilter('ship_no', values)}
          testId="daily-needs-filter-ship-no"
          loading={filterOptionsLoading}
          loadingText={t('shipyardPrewarehouse.dailyNeeds.filters.optionsLoading')}
          emptyText={t('shipyardPrewarehouse.dailyNeeds.filters.optionsEmpty')}
          clearText={t('shipyardPrewarehouse.dailyNeeds.filters.clearColumn')}
        />
        <MultiSelectFilter
          id="daily-needs-filter-pallet-no"
          label={fieldLabel(t, 'pallet_no')}
          options={filterOptionsState.pallet_no}
          selected={appliedFilters.pallet_no}
          onChange={(values) => changeFilter('pallet_no', values)}
          testId="daily-needs-filter-pallet-no"
          loading={filterOptionsLoading}
          loadingText={t('shipyardPrewarehouse.dailyNeeds.filters.optionsLoading')}
          emptyText={t('shipyardPrewarehouse.dailyNeeds.filters.optionsEmpty')}
          clearText={t('shipyardPrewarehouse.dailyNeeds.filters.clearColumn')}
        />
        <div className="daily-needs-filter-actions">
          <button
            type="button"
            className="btn"
            onClick={clearFilters}
            disabled={!activeFilters}
            data-testid="daily-needs-filter-clear"
          >
            {t('shipyardPrewarehouse.dailyNeeds.filters.clear')}
          </button>
        </div>
        {filterOptionsState.status === 'error' && (
          <div className="shipyard-notice shipyard-notice-error daily-needs-filter-options-error" role="alert" data-testid="daily-needs-filter-options-error">
            <span>{t('shipyardPrewarehouse.dailyNeeds.filters.optionsLoadError')}</span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={refreshList}
              data-testid="daily-needs-filter-options-retry"
            >
              {t('shipyardPrewarehouse.dailyNeeds.retry')}
            </button>
          </div>
        )}
      </div>

      {activeFilters && (
        <div className="daily-needs-active-filters" data-testid="daily-needs-active-filters">
          <span className="daily-needs-active-filters-label">
            {t('shipyardPrewarehouse.dailyNeeds.filters.active')}：
          </span>
          {filterChips.map((chip, index) => (
            <span
              className="daily-needs-filter-chip"
              key={`${chip.field}-${chip.value}`}
              data-testid={`daily-needs-filter-chip-${chip.field}-${index}`}
            >
              <span>{`${fieldLabel(t, chip.field)}：${chip.label}`}</span>
              <button
                type="button"
                onClick={() => removeFilterValue(chip.field, chip.value)}
                aria-label={t('shipyardPrewarehouse.dailyNeeds.filters.removeValue', {
                  field: fieldLabel(t, chip.field),
                  value: chip.label,
                })}
                data-testid={`daily-needs-filter-chip-remove-${chip.field}-${index}`}
              >
                &times;
              </button>
            </span>
          ))}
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
      {listState.status === 'success' && listState.items.length === 0 && !activeFilters && (
        <p className="shipyard-notice daily-need-empty" data-testid="daily-needs-empty">
          {t('shipyardPrewarehouse.dailyNeeds.list.empty')}
        </p>
      )}
      {listState.status === 'success' && listState.items.length === 0 && activeFilters && (
        <div className="shipyard-notice daily-need-empty daily-needs-empty-filtered" data-testid="daily-needs-empty-filtered">
          <p>{t('shipyardPrewarehouse.dailyNeeds.list.emptyFiltered')}</p>
          <p className="daily-need-cell-note" data-testid="daily-needs-empty-filter-summary">
            {t('shipyardPrewarehouse.dailyNeeds.filters.active')}
            {'：'}
            {filterChips.map((chip) => `${fieldLabel(t, chip.field)}：${chip.label}`).join('；')}
          </p>
          <button
            type="button"
            className="btn btn-sm"
            onClick={clearFilters}
            data-testid="daily-needs-empty-clear-filters"
          >
            {t('shipyardPrewarehouse.dailyNeeds.filters.clear')}
          </button>
        </div>
      )}
      {listState.status === 'success' && listState.items.length > 0 && (
        <div className="shipyard-table-wrap daily-needs-table-wrap">
          <table className="daily-needs-table daily-needs-main-table" data-testid="daily-needs-table">
            <thead>
              <tr>
                <th data-testid="daily-needs-col-ship_no">{fieldLabel(t, 'ship_no')}</th>
                <th data-testid="daily-needs-col-section_no">{fieldLabel(t, 'section_no')}</th>
                <th data-testid="daily-needs-col-pallet_no">{fieldLabel(t, 'pallet_no')}</th>
                <th data-testid="daily-needs-col-applicant_name">{fieldLabel(t, 'applicant_name')}</th>
                <th data-testid="daily-needs-col-demand_window_text">{fieldLabel(t, 'demand_window_text')}</th>
                <th data-testid="daily-needs-col-arrival_status">{fieldLabel(t, 'arrival_status')}</th>
                <th data-testid="daily-needs-col-status">
                  {t('shipyardPrewarehouse.dailyNeeds.list.columns.status')}
                </th>
                <th data-testid="daily-needs-col-actions">
                  {t('shipyardPrewarehouse.dailyNeeds.actions')}
                </th>
              </tr>
            </thead>
            <tbody>
              {listState.items.map((item) => {
                const editable = canWrite && isEditableStatus(item.application_status);
                const outboundLinkText = dailyOutboundListLinkText(t, item);
                return (
                  <tr key={item.id} data-testid={`daily-need-row-${item.id}`}>
                    <td data-testid={`daily-need-cell-${item.id}-ship_no`}>
                      <span className="mono daily-need-truncate" title={String(item.ship_no ?? '')}>
                        {displayText(t, item.ship_no)}
                      </span>
                    </td>
                    <td data-testid={`daily-need-cell-${item.id}-section_no`}>
                      <span className="daily-need-truncate" title={String(item.section_no ?? '')}>
                        {displayText(t, item.section_no)}
                      </span>
                    </td>
                    <td data-testid={`daily-need-cell-${item.id}-pallet_no`}>
                      <span className="mono daily-need-truncate" title={String(item.pallet_no ?? '')}>
                        {displayText(t, item.pallet_no)}
                      </span>
                    </td>
                    <td data-testid={`daily-need-cell-${item.id}-applicant_name`}>
                      <span className="daily-need-truncate" title={String(item.applicant_name ?? '')}>
                        {displayText(t, item.applicant_name)}
                      </span>
                    </td>
                    <td data-testid={`daily-need-cell-${item.id}-demand_window_text`}>
                      <span className="daily-need-truncate" title={String(item.demand_window_text ?? '')}>
                        {displayText(t, item.demand_window_text)}
                      </span>
                    </td>
                    <td data-testid={`daily-need-cell-${item.id}-arrival_status`}>
                      <span className="daily-need-truncate" title={String(item.arrival_status ?? '')}>
                        {displayText(t, item.arrival_status)}
                      </span>
                    </td>
                    <td data-testid={`daily-need-cell-${item.id}-status`}>
                      <div className="daily-need-cell-stack">
                        <span className={`daily-need-status daily-need-status-${String(item.application_status).toLowerCase()}`}>
                          {statusLabel(t, item.application_status)}
                        </span>
                        {outboundLinkText && (
                          <span
                            className="daily-need-cell-note"
                            data-testid={`daily-need-outbound-link-${item.id}`}
                          >
                            {outboundLinkText}
                          </span>
                        )}
                      </div>
                    </td>
                    <td data-testid={`daily-need-cell-${item.id}-actions`}>
                      <div className="daily-need-row-actions">
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => onOpenDetail(item.id)}
                          data-testid={`daily-need-view-${item.id}`}
                        >
                          {t('shipyardPrewarehouse.dailyNeeds.list.view')}
                        </button>
                        {editable && (
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            onClick={() => onOpenDetail(item.id, { edit: true })}
                            data-testid={`daily-need-edit-${item.id}`}
                          >
                            {item.application_status === 'REJECTED'
                              ? t('shipyardPrewarehouse.dailyNeeds.list.reapply')
                              : t('shipyardPrewarehouse.dailyNeeds.list.editApply')}
                          </button>
                        )}
                      </div>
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

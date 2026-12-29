import { useCallback, useEffect, useRef, useState } from 'react';

// Shared client-side CSV export helpers for the prewarehouse admin lists.
// Each list already serves paginated, filtered GET endpoints (limit <= 200),
// so export walks the pages, builds the file locally and never writes to the
// page's list state. No server-side export endpoint is involved.

export const CSV_EXPORT_PAGE_LIMIT = 200;
export const CSV_EXPORT_MAX_PAGES = 500;
const FORMULA_LEAD = /^[=+\-@\t\r]/;
const NUMERIC_TEXT = /^-?\d+(?:\.\d+)?$/;

export class CsvExportError extends Error {
  constructor(kind, status = 0) {
    super(kind);
    this.name = 'CsvExportError';
    this.kind = kind;
    this.status = status;
  }
}

export function isAbortError(error) {
  return Boolean(error) && (error.name === 'AbortError' || error.code === 'ABORT_ERR');
}

function newAbortError() {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

export function csvExportErrorKindFromStatus(status) {
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'notFound';
  if (status === 409) return 'conflict';
  if (status === 422) return 'invalid';
  if (Number.isFinite(status) && status >= 500) return 'server';
  return 'failed';
}

export function csvExportErrorMessageKey(error) {
  const kind = error && typeof error.kind === 'string' ? error.kind : '';
  return ['unauthorized', 'forbidden', 'notFound', 'conflict', 'invalid', 'server', 'failed',
    'network', 'changed', 'tooManyPages', 'invalidResponse'].includes(kind)
    ? kind
    : 'failed';
}

function escapeCell(rawText, numeric) {
  let text = rawText;
  if (numeric) {
    // Only real numeric values may bypass formula protection. Anything else
    // (e.g. "=cmd|..." smuggled into a numeric column) is handled as text.
    const isNumber = typeof rawText === 'number'
      ? Number.isFinite(rawText)
      : typeof rawText === 'string' && NUMERIC_TEXT.test(rawText.trim());
    if (isNumber) {
      text = typeof rawText === 'number' ? String(rawText) : rawText.trim();
      return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    }
    text = String(rawText);
  }
  if (FORMULA_LEAD.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function csvCell(value, { numeric = false } = {}) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') {
    // Never emit "[object Object]" for a nested field; column maps must
    // expand nested data into readable text.
    throw new CsvExportError('invalidResponse');
  }
  return escapeCell(value, numeric);
}

export function buildCsv(columns, rows) {
  const list = Array.isArray(columns) ? columns : [];
  const records = Array.isArray(rows) ? rows : [];
  const lines = [list.map((column) => csvCell(column.label)).join(',')];
  for (const row of records) {
    lines.push(list.map((column) => {
      const raw = typeof column.value === 'function' ? column.value(row) : row?.[column.key];
      return csvCell(raw, { numeric: Boolean(column.numeric) });
    }).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

export function formatCsvTimestamp(date = new Date()) {
  const value = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(value.getTime())) return '00000000-000000';
  return `${value.getFullYear()}${pad2(value.getMonth() + 1)}${pad2(value.getDate())}`
    + `-${pad2(value.getHours())}${pad2(value.getMinutes())}${pad2(value.getSeconds())}`;
}

export function buildCsvFilename(prefix, date = new Date()) {
  const safePrefix = String(prefix || 'prewarehouse-export')
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/^-+|-+$/g, '') || 'prewarehouse-export';
  return `${safePrefix}-${formatCsvTimestamp(date)}.csv`;
}

export function triggerCsvDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  let link = null;
  try {
    link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.rel = 'noopener';
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
  } finally {
    if (link) link.remove();
    URL.revokeObjectURL(url);
  }
}

function appendParams(query, params) {
  if (!params) return;
  if (typeof URLSearchParams !== 'undefined' && params instanceof URLSearchParams) {
    for (const [key, value] of params.entries()) query.append(key, value);
    return;
  }
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined || value === '') continue;
    query.set(key, String(value));
  }
}

export async function fetchCsvExportPage({
  api,
  path,
  params,
  itemsKey,
  limit,
  offset,
  signal,
}) {
  if (signal?.aborted) throw newAbortError();
  const query = new URLSearchParams();
  appendParams(query, params);
  query.set('limit', String(limit));
  query.set('offset', String(offset));
  let response;
  try {
    response = await api.get(`${path}?${query.toString()}`, {
      signal,
      cache: 'no-store',
    });
  } catch (error) {
    if (isAbortError(error) || signal?.aborted) throw newAbortError();
    throw new CsvExportError('network');
  }
  if (signal?.aborted) throw newAbortError();
  if (!response?.ok) {
    throw new CsvExportError(csvExportErrorKindFromStatus(response?.status), response?.status || 0);
  }
  let data;
  try {
    data = await response.json();
  } catch (error) {
    if (isAbortError(error) || signal?.aborted) throw newAbortError();
    throw new CsvExportError('invalidResponse');
  }
  if (signal?.aborted) throw newAbortError();
  return { items: data?.[itemsKey], total: data?.total };
}

function validatePage(page, limit) {
  if (!page || typeof page !== 'object' || !Array.isArray(page.items)) {
    throw new CsvExportError('invalidResponse');
  }
  const rawTotal = page.total;
  if (rawTotal === null || rawTotal === undefined || rawTotal === '') {
    throw new CsvExportError('invalidResponse');
  }
  const total = Number(rawTotal);
  if (!Number.isFinite(total) || total < 0 || !Number.isInteger(total)) {
    throw new CsvExportError('invalidResponse');
  }
  if (page.items.length > limit) throw new CsvExportError('invalidResponse');
  return { items: page.items, total };
}

export async function collectPagedRows({
  fetchPage,
  pageSize = CSV_EXPORT_PAGE_LIMIT,
  maxPages = CSV_EXPORT_MAX_PAGES,
  signal,
}) {
  const requested = Math.floor(Number(pageSize));
  const limit = Number.isFinite(requested) && requested > 0
    ? Math.min(requested, CSV_EXPORT_PAGE_LIMIT)
    : CSV_EXPORT_PAGE_LIMIT;
  const pageLimit = Math.max(1, Number.isFinite(Number(maxPages)) ? Math.floor(Number(maxPages)) : CSV_EXPORT_MAX_PAGES);
  if (signal?.aborted) throw newAbortError();

  const first = validatePage(await fetchPage({ limit, offset: 0, signal }), limit);
  if (signal?.aborted) throw newAbortError();
  const total = first.total;
  let rows = first.items.slice();
  let pageCount = 1;
  if (rows.length > total) throw new CsvExportError('changed');
  if (rows.length < total && rows.length < limit) throw new CsvExportError('changed');

  while (rows.length < total) {
    if (pageCount >= pageLimit) throw new CsvExportError('tooManyPages');
    const page = validatePage(
      await fetchPage({ limit, offset: rows.length, signal }),
      limit,
    );
    if (signal?.aborted) throw newAbortError();
    if (page.total !== total) throw new CsvExportError('changed');
    if (page.items.length === 0) throw new CsvExportError('changed');
    if (page.items.length < limit && rows.length + page.items.length < total) {
      throw new CsvExportError('changed');
    }
    rows = rows.concat(page.items);
    pageCount += 1;
  }
  if (rows.length !== total) throw new CsvExportError('changed');
  return rows;
}

export async function runPagedCsvExport({
  api,
  path,
  params,
  itemsKey,
  columns,
  columnsForRows,
  filenamePrefix,
  signal,
  pageSize = CSV_EXPORT_PAGE_LIMIT,
  maxPages = CSV_EXPORT_MAX_PAGES,
  now = new Date(),
  triggerDownload = triggerCsvDownload,
}) {
  const rows = await collectPagedRows({
    fetchPage: ({ limit, offset, signal: pageSignal }) => fetchCsvExportPage({
      api,
      path,
      params,
      itemsKey,
      limit,
      offset,
      signal: pageSignal,
    }),
    pageSize,
    maxPages,
    signal,
  });
  if (signal?.aborted) throw newAbortError();
  // Some wide tables (daily needs: 3+ assignment pairs) only know how many
  // resource/worker columns to emit after every page was collected.
  const resolvedColumns = typeof columnsForRows === 'function'
    ? columnsForRows(rows)
    : columns;
  const csv = buildCsv(resolvedColumns, rows);
  const filename = buildCsvFilename(filenamePrefix, now);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  triggerDownload(blob, filename);
  return { filename, rowCount: rows.length };
}

// Runs one export task at a time, keeps its state independent from the page
// list, and aborts/invalidates it when the hosting panel unmounts (warehouse
// switch, closing the import panel, navigating away).
export function usePagedCsvExport(t) {
  const [exportState, setExportState] = useState({ status: 'idle', message: '' });
  const seqRef = useRef(0);
  const busyRef = useRef(false);
  const controllerRef = useRef(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      seqRef.current += 1;
      const controller = controllerRef.current;
      controllerRef.current = null;
      busyRef.current = false;
      controller?.abort();
    };
  }, []);

  const runExport = useCallback(async (task) => {
    if (busyRef.current) return null;
    busyRef.current = true;
    const seq = seqRef.current + 1;
    seqRef.current = seq;
    const controller = new AbortController();
    controllerRef.current = controller;
    setExportState({
      status: 'loading',
      message: t('shipyardPrewarehouse.csvExport.busy'),
    });
    try {
      const result = await task(controller.signal);
      if (!mountedRef.current || seqRef.current !== seq || controller.signal.aborted) {
        return null;
      }
      setExportState({
        status: 'success',
        message: t('shipyardPrewarehouse.csvExport.success', {
          filename: result?.filename || '',
        }),
      });
      return result;
    } catch (error) {
      if (!mountedRef.current || seqRef.current !== seq) return null;
      if (isAbortError(error) || controller.signal.aborted) {
        setExportState({ status: 'idle', message: '' });
        return null;
      }
      setExportState({
        status: 'error',
        message: t(`shipyardPrewarehouse.csvExport.errors.${csvExportErrorMessageKey(error)}`),
      });
      return null;
    } finally {
      if (seqRef.current === seq) {
        busyRef.current = false;
        controllerRef.current = null;
      }
    }
  }, [t]);

  return {
    exportState,
    exporting: exportState.status === 'loading',
    runExport,
  };
}

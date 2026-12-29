import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.js';
import DataTable from './DataTable.jsx';
import Modal from './Modal.jsx';
import MultiSelectFilter from './MultiSelectFilter.jsx';
import {
  PrewarehouseCsvExportButton,
  PrewarehouseCsvExportFeedback,
} from './PrewarehouseCsvExportControls.jsx';
import {
  isAbortError,
  runPagedCsvExport,
  triggerCsvDownload,
  usePagedCsvExport,
} from '../utils/prewarehouseCsvExport.js';
import { formatDateTime } from '../utils/shipyardDisplay.js';

const IMPORTS_PATH = '/shipyard/prewarehouse/imports';
const HISTORY_PAGE_SIZE = 50;
const EXPORT_FILENAME_PREFIX = 'prewarehouse-inbound-imports';
const DOWNLOAD_ERROR_KINDS = ['unauthorized', 'forbidden', 'notFound', 'server', 'failed', 'network'];

function textOrDash(value) {
  if (value === null || value === undefined || value === '') return '—';
  return String(value);
}

function csvText(value) {
  return value === null || value === undefined ? '' : String(value);
}

function formatFileSize(bytes) {
  const value = Number(bytes);
  if (bytes === null || bytes === undefined || bytes === '') return '—';
  if (!Number.isFinite(value) || value < 0) return '—';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

// The list and the export share the same query shape; paging is only present
// for list requests and appended by the export helper (limit/offset).
function inboundImportsFilterQuery(warehouseId, keyword, paging = {}) {
  const query = new URLSearchParams({ warehouse_id: String(warehouseId) });
  if (paging.limit !== undefined) query.set('limit', String(paging.limit));
  if (paging.offset !== undefined) query.set('offset', String(paging.offset));
  if (keyword) query.set('q', keyword);
  return query;
}

function buildInboundImportsCsvColumns(t) {
  return [
    {
      label: t('shipyardPrewarehouse.inboundImports.columns.fileName'),
      value: (row) => csvText(row?.source_file_name),
    },
    {
      label: t('shipyardPrewarehouse.inboundImports.columns.sheetName'),
      value: (row) => csvText(row?.source_sheet_name),
    },
    {
      label: t('shipyardPrewarehouse.inboundImports.columns.fileSize'),
      value: (row) => (row?.source_file_size === null || row?.source_file_size === undefined
        ? ''
        : formatFileSize(row.source_file_size)),
    },
    {
      label: t('shipyardPrewarehouse.inboundImports.columns.acceptedRowCount'),
      numeric: true,
      value: (row) => row?.accepted_row_count ?? '',
    },
    {
      label: t('shipyardPrewarehouse.inboundImports.columns.palletGroupCount'),
      numeric: true,
      value: (row) => row?.pallet_group_count ?? '',
    },
    {
      label: t('shipyardPrewarehouse.inboundImports.columns.itemCount'),
      numeric: true,
      value: (row) => row?.item_count ?? '',
    },
    {
      label: t('shipyardPrewarehouse.inboundImports.columns.skippedNoPalletCount'),
      numeric: true,
      value: (row) => row?.skipped_no_pallet_count ?? '',
    },
    {
      label: t('shipyardPrewarehouse.inboundImports.columns.poolCount'),
      numeric: true,
      value: (row) => row?.pool_count ?? '',
    },
    {
      label: t('shipyardPrewarehouse.inboundImports.columns.poolLineCount'),
      numeric: true,
      value: (row) => row?.pool_line_count ?? '',
    },
    {
      label: t('shipyardPrewarehouse.inboundImports.columns.importedBy'),
      value: (row) => csvText(row?.imported_by),
    },
    {
      label: t('shipyardPrewarehouse.inboundImports.columns.importedAt'),
      value: (row) => csvText(row?.imported_at),
    },
    {
      label: t('shipyardPrewarehouse.inboundImports.columns.importId'),
      value: (row) => csvText(row?.import_id),
    },
  ];
}

function downloadErrorKind(status) {
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'notFound';
  if (Number.isFinite(status) && status >= 500) return 'server';
  return 'failed';
}

function sanitizeOriginalFilename(value) {
  let name = Array.from(String(value || ''))
    .filter((character) => {
      const code = character.charCodeAt(0);
      return code >= 0x20 && code !== 0x7f;
    })
    .join('')
    .trim();
  name = name.split(/[\\/]/).pop() || '';
  name = name.replace(/[<>:"|?*]/g, '').trim();
  if (!name || name === '.' || name === '..' || !/\.xlsx$/i.test(name)) return '';
  return name;
}

function fallbackOriginalFilename(importId) {
  const safeId = String(importId || '').replace(/[^A-Za-z0-9._-]/g, '-');
  return `import-${safeId}.xlsx`;
}

function originalFilename(response, importId) {
  const fallback = fallbackOriginalFilename(importId);
  const header = typeof response?.headers?.get === 'function'
    ? response.headers.get('Content-Disposition')
    : '';
  if (!header) return fallback;

  const extended = /(?:^|;)\s*filename\*\s*=\s*(?:"([^"]*)"|([^;]*))/i.exec(header);
  if (extended) {
    const raw = String(extended[1] ?? extended[2] ?? '').trim().replace(/^[^']*'[^']*'/, '');
    let decoded = '';
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      decoded = '';
    }
    const safe = sanitizeOriginalFilename(decoded);
    if (safe) return safe;
  }

  const plain = /(?:^|;)\s*filename\s*=\s*(?:"((?:\\.|[^"])*)"|([^;]*))/i.exec(header);
  if (plain) {
    const raw = plain[1] !== undefined
      ? plain[1].replace(/\\(.)/g, '$1')
      : plain[2].trim();
    const safe = sanitizeOriginalFilename(raw);
    if (safe) return safe;
  }
  return fallback;
}

export default function PrewarehouseInboundImportsSection({ warehouseId, canRead = true }) {
  const { t } = useTranslation();
  const [items, setItems] = useState([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [queryInput, setQueryInput] = useState('');
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [reloadTick, setReloadTick] = useState(0);
  const { exportState, exporting, runExport } = usePagedCsvExport(t);

  const [downloadingId, setDownloadingId] = useState(null);
  const [downloadError, setDownloadError] = useState('');
  const downloadControllerRef = useRef(null);
  const downloadBusyRef = useRef(false);
  const aliveRef = useRef(true);

  // Unmount (navigate away / warehouse switch via the parent key) aborts an
  // in-flight original-file download; late responses are ignored by the
  // controller identity and alive checks.
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      const controller = downloadControllerRef.current;
      downloadControllerRef.current = null;
      downloadBusyRef.current = false;
      controller?.abort();
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    Promise.resolve().then(async () => {
      if (cancelled) return;
      setLoading(true);
      setLoadError('');
      try {
        const params = inboundImportsFilterQuery(warehouseId, query, {
          limit: HISTORY_PAGE_SIZE,
          offset,
        });
        const response = await api.get(`${IMPORTS_PATH}?${params.toString()}`, {
          signal: controller.signal,
          cache: 'no-store',
        });
        if (cancelled) return;
        if (!response?.ok) {
          setLoadError(t('shipyardPrewarehouse.inboundImports.loadError'));
          return;
        }
        let data;
        try {
          data = await response.json();
        } catch {
          if (!cancelled) setLoadError(t('shipyardPrewarehouse.inboundImports.loadError'));
          return;
        }
        if (cancelled) return;
        const nextTotal = Number(data?.total);
        if (!Array.isArray(data?.items)
          || data.total === null
          || data.total === undefined
          || data.total === ''
          || !Number.isFinite(nextTotal)
          || nextTotal < 0
          || !Number.isInteger(nextTotal)) {
          setLoadError(t('shipyardPrewarehouse.inboundImports.loadError'));
          return;
        }
        setItems(data.items);
        setTotal(nextTotal);
      } catch {
        if (!cancelled) setLoadError(t('shipyardPrewarehouse.inboundImports.loadError'));
      } finally {
        if (!cancelled) setLoading(false);
      }
    });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [warehouseId, query, offset, reloadTick, t]);

  function applyQuery(event) {
    event.preventDefault();
    const next = queryInput.trim();
    setQueryInput(next);
    setQuery(next);
    setOffset(0);
    setReloadTick((value) => value + 1);
  }

  function clearQuery() {
    setQueryInput('');
    setQuery('');
    setOffset(0);
    setReloadTick((value) => value + 1);
  }

  function exportInboundImports() {
    const snapshot = { q: query };
    const columns = buildInboundImportsCsvColumns(t);
    runExport((signal) => runPagedCsvExport({
      api,
      path: IMPORTS_PATH,
      params: inboundImportsFilterQuery(warehouseId, snapshot.q),
      itemsKey: 'items',
      columns,
      filenamePrefix: EXPORT_FILENAME_PREFIX,
      signal,
    }));
  }

  async function downloadOriginal(row) {
    const importId = row?.import_id;
    if (!importId || downloadBusyRef.current) return;
    downloadBusyRef.current = true;
    const controller = new AbortController();
    downloadControllerRef.current?.abort();
    downloadControllerRef.current = controller;
    setDownloadingId(importId);
    setDownloadError('');
    const isCurrent = () => aliveRef.current
      && !controller.signal.aborted
      && downloadControllerRef.current === controller;
    try {
      const response = await api.get(`${IMPORTS_PATH}/${encodeURIComponent(importId)}/file`, {
        signal: controller.signal,
        cache: 'no-store',
      });
      if (!isCurrent()) return;
      if (!response?.ok) {
        if (response?.status === 404) {
          // The record may have been deleted while downloading; the local
          // message explains it and the list is refreshed in place.
          setDownloadError(t('shipyardPrewarehouse.inboundImports.downloadErrors.notFound'));
          setReloadTick((value) => value + 1);
          return;
        }
        setDownloadError(t(
          `shipyardPrewarehouse.inboundImports.downloadErrors.${downloadErrorKind(response?.status)}`,
        ));
        return;
      }
      const blob = await response.blob();
      if (!isCurrent()) return;
      triggerCsvDownload(blob, originalFilename(response, importId));
    } catch (error) {
      if (!isCurrent()) return;
      if (isAbortError(error)) return;
      setDownloadError(t('shipyardPrewarehouse.inboundImports.downloadErrors.network'));
    } finally {
      if (downloadControllerRef.current === controller) {
        downloadControllerRef.current = null;
        downloadBusyRef.current = false;
        if (aliveRef.current) setDownloadingId(null);
      }
    }
  }

  const pageCount = Math.max(1, Math.ceil(total / HISTORY_PAGE_SIZE));
  const currentPage = Math.floor(offset / HISTORY_PAGE_SIZE) + 1;
  const [detailRow, setDetailRow] = useState(null);
  const [fileNameFilter, setFileNameFilter] = useState([]);
  const [sheetFilter, setSheetFilter] = useState([]);
  const fileNameOptions = [...new Set(items.map((item) => item.source_file_name).filter(Boolean))];
  const sheetOptions = [...new Set(items.map((item) => item.source_sheet_name).filter(Boolean))];
  const visibleItems = items.filter((item) => (
    (fileNameFilter.length === 0 || fileNameFilter.includes(item.source_file_name))
    && (sheetFilter.length === 0 || sheetFilter.includes(item.source_sheet_name))
  ));
  const emptyMessage = loading
    ? t('shipyardPrewarehouse.inboundImports.loading')
    : (query
      ? t('shipyardPrewarehouse.inboundImports.emptyFiltered')
      : t('shipyardPrewarehouse.inboundImports.empty'));

  const columns = [
    {
      key: 'source_file_name',
      label: t('shipyardPrewarehouse.inboundImports.columns.fileName'),
      render: (row) => (
        <span className="prewarehouse-inbound-import-file" title={row.source_file_name || ''}>
          {textOrDash(row.source_file_name)}
        </span>
      ),
    },
    {
      key: 'accepted_row_count',
      label: t('shipyardPrewarehouse.inboundImports.columns.acceptedRowCount'),
      mono: true,
      render: (row) => (
        <span
          className="prewarehouse-inbound-list-cell"
          title={t('shipyardPrewarehouse.inboundImports.countsHint', {
            groups: textOrDash(row.pallet_group_count),
            items: textOrDash(row.item_count),
          })}
        >
          <span>{textOrDash(row.accepted_row_count)}</span>
          <span className="prewarehouse-muted">
            {t('shipyardPrewarehouse.inboundImports.countsHint', {
              groups: textOrDash(row.pallet_group_count),
              items: textOrDash(row.item_count),
            })}
          </span>
        </span>
      ),
    },
    {
      key: 'imported_by',
      label: t('shipyardPrewarehouse.inboundImports.columns.importedBy'),
      render: (row) => textOrDash(row.imported_by),
    },
    {
      key: 'imported_at',
      label: t('shipyardPrewarehouse.inboundImports.columns.importedAt'),
      render: (row) => formatDateTime(row.imported_at),
    },
    {
      key: 'actions',
      label: t('shipyardPrewarehouse.inboundImports.columns.actions'),
      render: (row) => (
        <div className="prewarehouse-row-actions">
          <button
            type="button"
            className="btn btn-sm"
            data-testid={`prewarehouse-inbound-import-detail-${row.import_id}`}
            onClick={(event) => {
              event.stopPropagation();
              setDetailRow(row);
            }}
          >
            {t('shipyardPrewarehouse.inboundImports.viewDetail')}
          </button>
          {canRead && (
            <button
              type="button"
              className="btn btn-sm"
              data-testid={`prewarehouse-inbound-import-download-${row.import_id}`}
              disabled={downloadingId !== null}
              onClick={(event) => {
                event.stopPropagation();
                downloadOriginal(row);
              }}
            >
              {downloadingId === row.import_id
                ? t('shipyardPrewarehouse.inboundImports.downloading')
                : t('shipyardPrewarehouse.inboundImports.download')}
            </button>
          )}
        </div>
      ),
    },
  ];

  return (
    <section className="settings-section" data-testid="prewarehouse-inbound-imports-section">
      <div className="prewarehouse-import-history-head">
        <div>
          <h3>{t('shipyardPrewarehouse.inboundImports.title')}</h3>
          <p className="settings-note">{t('shipyardPrewarehouse.inboundImports.note')}</p>
        </div>
        <div className="prewarehouse-import-history-actions">
          {canRead && (
            <PrewarehouseCsvExportButton
              exporting={exporting}
              onClick={exportInboundImports}
              testId="prewarehouse-inbound-imports-export"
            />
          )}
        </div>
      </div>

      <PrewarehouseCsvExportFeedback
        state={exportState}
        testId="prewarehouse-inbound-imports-export-feedback"
      />

      <form
        className="prewarehouse-filter"
        role="search"
        onSubmit={applyQuery}
        data-testid="prewarehouse-inbound-imports-search"
      >
        <label htmlFor="prewarehouse-inbound-imports-q">
          <span>{t('shipyardPrewarehouse.inboundImports.searchLabel')}</span>
          <input
            id="prewarehouse-inbound-imports-q"
            className="form-input"
            value={queryInput}
            onChange={(event) => setQueryInput(event.target.value)}
            placeholder={t('shipyardPrewarehouse.inboundImports.searchPlaceholder')}
          />
        </label>
        <button type="submit" className="btn btn-primary">
          {t('shipyardPrewarehouse.inboundImports.search')}
        </button>
        <button
          type="button"
          className="btn"
          onClick={clearQuery}
          disabled={!queryInput && !query}
        >
          {t('shipyardPrewarehouse.inboundImports.clear')}
        </button>
      </form>

      <div className="prewarehouse-outbound-filter" data-testid="prewarehouse-inbound-imports-column-filters">
        <MultiSelectFilter
          id="prewarehouse-inbound-imports-file-filter"
          label={t('shipyardPrewarehouse.inboundImports.columns.fileName')}
          options={fileNameOptions}
          selected={fileNameFilter}
          onChange={setFileNameFilter}
          testId="prewarehouse-inbound-imports-file-filter"
          emptyText={t('shipyardPrewarehouse.inboundImports.empty')}
          clearText={t('shipyardPrewarehouse.inboundImports.clear')}
        />
        <MultiSelectFilter
          id="prewarehouse-inbound-imports-sheet-filter"
          label={t('shipyardPrewarehouse.inboundImports.columns.sheetName')}
          options={sheetOptions}
          selected={sheetFilter}
          onChange={setSheetFilter}
          testId="prewarehouse-inbound-imports-sheet-filter"
          emptyText={t('shipyardPrewarehouse.inboundImports.empty')}
          clearText={t('shipyardPrewarehouse.inboundImports.clear')}
        />
      </div>

      {loadError && (
        <div
          className="shipyard-notice shipyard-notice-error"
          role="alert"
          data-testid="prewarehouse-inbound-imports-load-error"
        >
          <span>{loadError}</span>
          <button
            type="button"
            className="btn btn-sm"
            data-testid="prewarehouse-inbound-imports-retry"
            onClick={() => setReloadTick((value) => value + 1)}
          >
            {t('shipyardPrewarehouse.inboundImports.retry')}
          </button>
        </div>
      )}

      {downloadError && (
        <div
          className="shipyard-notice shipyard-notice-error"
          role="alert"
          data-testid="prewarehouse-inbound-imports-download-feedback"
        >
          <span>{downloadError}</span>
        </div>
      )}

      <DataTable
        columns={columns}
        data={visibleItems}
        rowKey="import_id"
        emptyMessage={emptyMessage}
        pagination={total > 0
          ? { page: currentPage, pages: pageCount, total }
          : null}
        onPageChange={(page) => setOffset((page - 1) * HISTORY_PAGE_SIZE)}
        exportable={false}
      />

      {detailRow && (
        <Modal
          title={t('shipyardPrewarehouse.inboundImports.detailTitle')}
          onClose={() => setDetailRow(null)}
          footer={(
            <button type="button" className="btn" onClick={() => setDetailRow(null)}>
              {t('common.close')}
            </button>
          )}
        >
          <div data-testid="prewarehouse-inbound-import-detail">
            <div className="prewarehouse-detail-grid">
              {[
                ['source_file_name', detailRow.source_file_name],
                ['sheetName', detailRow.source_sheet_name],
                ['fileSize', formatFileSize(detailRow.source_file_size)],
                ['acceptedRowCount', detailRow.accepted_row_count],
                ['palletGroupCount', detailRow.pallet_group_count],
                ['itemCount', detailRow.item_count],
                ['skippedNoPalletCount', detailRow.skipped_no_pallet_count],
                ['poolCount', detailRow.pool_count],
                ['poolLineCount', detailRow.pool_line_count],
                ['importedBy', detailRow.imported_by],
                ['importedAt', formatDateTime(detailRow.imported_at)],
              ].map(([key, value]) => (
                <div className="prewarehouse-detail-field" key={key}>
                  <span className="prewarehouse-detail-label">
                    {t(`shipyardPrewarehouse.inboundImports.columns.${key}`)}
                  </span>
                  <span className="prewarehouse-detail-value">
                    {textOrDash(value)}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </Modal>
      )}
    </section>
  );
}

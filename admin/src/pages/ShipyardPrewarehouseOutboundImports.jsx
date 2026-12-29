import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import DataTable from '../components/DataTable.jsx';
import Modal from '../components/Modal.jsx';
import MultiSelectFilter from '../components/MultiSelectFilter.jsx';
import {
  PrewarehouseCsvExportButton,
  PrewarehouseCsvExportFeedback,
} from '../components/PrewarehouseCsvExportControls.jsx';
import { canAccessPath } from '../navigation.js';
import { formatDateTime, formatQuantity } from '../utils/shipyardDisplay.js';
import {
  runPagedCsvExport,
  usePagedCsvExport,
} from '../utils/prewarehouseCsvExport.js';

const IMPORT_BASE = '/shipyard/prewarehouse/outbound-imports';
const HISTORY_PAGE_SIZE = 50;
const IMPORT_STATUSES = ['PARSED', 'CONFIRMED'];

function formatFileSize(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return '—';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function textOrDash(value, t) {
  if (value === null || value === undefined || value === '') {
    return t('shipyardPrewarehouse.outboundImport.emptyValue');
  }
  return String(value);
}

function csvText(value) {
  return value === null || value === undefined ? '' : String(value);
}

function outboundImportsFilterQuery(warehouseId, status, paging = {}) {
  const query = new URLSearchParams({ warehouse_id: String(warehouseId) });
  if (paging.limit !== undefined) query.set('limit', String(paging.limit));
  if (paging.offset !== undefined) query.set('offset', String(paging.offset));
  if (status) query.set('status', status);
  return query;
}

function importStatusText(value, t) {
  if (!value) return t('shipyardPrewarehouse.outboundImport.emptyValue');
  return t(`shipyardPrewarehouse.outboundImport.statuses.${value}`, {
    defaultValue: String(value),
  });
}

function importStatusClass(value) {
  if (value === 'CONFIRMED') return 'is-completed';
  return 'is-pending';
}

function buildOutboundImportsCsvColumns(t) {
  return [
    {
      label: t('shipyardPrewarehouse.outboundImport.history.columns.status'),
      value: (row) => (row?.status ? importStatusText(row.status, t) : ''),
    },
    {
      label: t('shipyardPrewarehouse.outboundImport.history.columns.fileName'),
      value: (row) => csvText(row?.file_name),
    },
    {
      label: t('shipyardPrewarehouse.csvExport.columns.fileSize'),
      value: (row) => (row?.file_size === null || row?.file_size === undefined
        ? ''
        : formatFileSize(row.file_size)),
    },
    {
      label: t('shipyardPrewarehouse.outboundImport.history.columns.sourceDocumentNo'),
      value: (row) => csvText(row?.source_document_no),
    },
    {
      label: t('shipyardPrewarehouse.csvExport.columns.rowCount'),
      numeric: true,
      value: (row) => row?.row_count ?? '',
    },
    {
      label: t('shipyardPrewarehouse.csvExport.columns.errorCount'),
      numeric: true,
      value: (row) => row?.error_count ?? '',
    },
    {
      label: t('shipyardPrewarehouse.csvExport.columns.uploadedBy'),
      value: (row) => csvText(row?.uploaded_by),
    },
    {
      label: t('shipyardPrewarehouse.csvExport.columns.uploadedAt'),
      value: (row) => csvText(row?.uploaded_at),
    },
    {
      label: t('shipyardPrewarehouse.csvExport.columns.confirmedBy'),
      value: (row) => csvText(row?.confirmed_by),
    },
    {
      label: t('shipyardPrewarehouse.csvExport.columns.confirmedAt'),
      value: (row) => csvText(row?.confirmed_at),
    },
    {
      label: t('shipyardPrewarehouse.outboundImport.history.columns.createdOrderId'),
      value: (row) => csvText(row?.created_order_id),
    },
  ];
}

async function readResponseData(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function diagnosticFromItem(item, fallbackField = '') {
  if (item === null || item === undefined) return null;
  const source = typeof item === 'object' ? item : { message: String(item) };
  const field = typeof source.field === 'string' ? source.field : fallbackField;
  const message = [source.message, source.description, source.detail, source.reason, source.code, source.error]
    .find((value) => typeof value === 'string' && value.trim());
  const rowNo = source.row_no ?? source.source_row_no ?? source.row ?? null;
  const column = source.column ?? source.column_letter ?? '';
  const code = typeof source.code === 'string' ? source.code : '';
  if (!message && !field && rowNo === null && !column && !code) return null;
  return {
    message: message ? message.trim() : '',
    field,
    rowNo,
    column,
    code,
  };
}

function normalizeTextList(value) {
  const items = Array.isArray(value) ? value : [value];
  const result = [];
  for (const item of items) {
    if (typeof item !== 'string' && typeof item !== 'number') continue;
    if (typeof item === 'number' && !Number.isFinite(item)) continue;
    const text = String(item).trim();
    if (text && !result.includes(text)) result.push(text);
  }
  return result;
}

function normalizeInteger(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return value;
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  return null;
}

function normalizeIntegerList(value) {
  const items = Array.isArray(value) ? value : [value];
  const result = [];
  for (const item of items) {
    const parsed = normalizeInteger(item);
    if (parsed !== null && !result.includes(parsed)) result.push(parsed);
  }
  return result;
}

function describeFailure(data, fallbackMessage) {
  const primary = [];
  const details = [];
  const addPrimary = (value) => {
    if (typeof value !== 'string') return;
    const message = value.trim();
    if (message && !primary.includes(message)) primary.push(message);
  };
  const addDetailEntry = (diagnostic) => {
    if (!diagnostic) return;
    const signature = JSON.stringify([
      diagnostic.rowNo ?? null,
      diagnostic.field ?? '',
      diagnostic.column ?? '',
      diagnostic.code ?? '',
      diagnostic.message ?? '',
      diagnostic.columns ?? [],
      diagnostic.headerRows ?? [],
      diagnostic.candidateSheets ?? [],
      diagnostic.visibleSheets ?? [],
      diagnostic.errorCount ?? null,
    ]);
    if (details.some((entry) => entry.signature === signature)) return;
    details.push({ ...diagnostic, signature });
  };
  const addDetail = (item, fallbackField = '') => {
    addDetailEntry(diagnosticFromItem(item, fallbackField));
  };
  const addStructuredDetail = (values) => addDetailEntry({
    message: '',
    field: '',
    rowNo: null,
    column: '',
    code: '',
    ...values,
  });

  if (data && typeof data === 'object') {
    addPrimary(data.message);
    if (Array.isArray(data.messages)) {
      for (const item of data.messages) {
        const diagnostic = diagnosticFromItem(item);
        if (diagnostic) {
          addPrimary(diagnostic.message);
          addDetail(item);
        }
      }
    }
    for (const key of ['errors', 'row_errors']) {
      if (!Array.isArray(data[key])) continue;
      for (const item of data[key]) addDetail(item);
    }

    const summary = { message: '', field: '', rowNo: null, column: '', code: '' };
    let hasSummary = false;
    const rowNo = normalizeInteger(data.row_no);
    if (rowNo !== null) {
      summary.rowNo = rowNo;
      hasSummary = true;
    }
    const errorCount = normalizeInteger(data.error_count);
    if (errorCount !== null) {
      summary.errorCount = errorCount;
      hasSummary = true;
    }
    if (hasSummary) addDetailEntry(summary);

    if (Array.isArray(data.conflicts)) {
      for (const item of data.conflicts) {
        if (!item || typeof item !== 'object') continue;
        const diagnostic = diagnosticFromItem(item);
        const columns = normalizeTextList(
          item.columns ?? item.column_letters ?? item.column_letter,
        );
        if (!diagnostic && columns.length === 0) continue;
        addDetailEntry({
          ...(diagnostic || { message: '', field: '', rowNo: null, column: '', code: '' }),
          ...(columns.length > 0 ? { columns } : {}),
        });
      }
    } else if (data.conflicts && typeof data.conflicts === 'object') {
      for (const [rawField, rawColumns] of Object.entries(data.conflicts)) {
        const field = rawField.trim();
        const columns = normalizeTextList(rawColumns);
        if (!field || columns.length === 0) continue;
        addStructuredDetail({ field, columns });
      }
    }

    const headerRows = normalizeIntegerList(data.header_rows);
    if (headerRows.length > 0) addStructuredDetail({ headerRows });
    const candidateSheets = normalizeTextList(data.candidate_sheets);
    if (candidateSheets.length > 0) addStructuredDetail({ candidateSheets });
    const visibleSheets = normalizeTextList(data.visible_sheets);
    if (visibleSheets.length > 0) addStructuredDetail({ visibleSheets });

    if (primary.length === 0) {
      if (typeof data.error === 'string') addPrimary(data.error);
      else if (typeof data.reason === 'string') addPrimary(data.reason);
    }
  }

  const fallbackField = typeof data?.field === 'string' ? data.field : '';
  const field = fallbackField || details.find((entry) => entry.field)?.field || '';
  return {
    message: primary.join('；') || fallbackMessage,
    field,
    details,
  };
}

function DiagnosticList({ details, t }) {
  const { i18n } = useTranslation();
  if (!details || details.length === 0) return null;
  const language = String(i18n.resolvedLanguage || i18n.language || '').toLowerCase();
  const isEnglish = language.startsWith('en');
  const listSeparator = isEnglish ? ', ' : '、';
  const labeled = (label, value) => `${label}${isEnglish ? ': ' : '：'}${value}`;
  const labels = isEnglish
    ? {
      conflictColumns: 'Conflict columns',
      headerRows: 'Candidate header rows',
      candidateSheets: 'Candidate worksheets',
      visibleSheets: 'Visible worksheets',
      errorCount: 'Errors',
    }
    : {
      conflictColumns: '冲突列',
      headerRows: '候选表头行',
      candidateSheets: '候选工作表',
      visibleSheets: '可见工作表',
      errorCount: '错误数',
    };
  return (
    <ul className="prewarehouse-import-diagnostics">
      {details.map((detail, index) => (
        <li key={`${detail.rowNo ?? '-'}-${detail.field ?? ''}-${detail.code ?? ''}-${index}`}>
          {detail.rowNo !== null && detail.rowNo !== undefined && (
            <span>{t('shipyardPrewarehouse.outboundImport.failure.row', { row: detail.rowNo })}</span>
          )}
          {detail.field && <span className="mono">{detail.field}</span>}
          {detail.column && (
            <span>{t('shipyardPrewarehouse.outboundImport.failure.column', { column: detail.column })}</span>
          )}
          {Array.isArray(detail.columns) && detail.columns.length > 0 && (
            <span>{labeled(labels.conflictColumns, detail.columns.join(listSeparator))}</span>
          )}
          {Array.isArray(detail.headerRows) && detail.headerRows.length > 0 && (
            <span>
              {labeled(
                labels.headerRows,
                detail.headerRows.map((row) => (
                  t('shipyardPrewarehouse.outboundImport.failure.row', { row })
                )).join(listSeparator),
              )}
            </span>
          )}
          {Array.isArray(detail.candidateSheets) && detail.candidateSheets.length > 0 && (
            <span>{labeled(labels.candidateSheets, detail.candidateSheets.join(listSeparator))}</span>
          )}
          {Array.isArray(detail.visibleSheets) && detail.visibleSheets.length > 0 && (
            <span>{labeled(labels.visibleSheets, detail.visibleSheets.join(listSeparator))}</span>
          )}
          {detail.message && <span>{detail.message}</span>}
          {detail.code && detail.code !== detail.message && (
            <span className="prewarehouse-import-code">{detail.code}</span>
          )}
          {detail.errorCount !== null && detail.errorCount !== undefined && (
            <span>{labeled(labels.errorCount, detail.errorCount)}</span>
          )}
        </li>
      ))}
    </ul>
  );
}

function FailureNotice({ failure, t, testId, children, context }) {
  if (!failure) return null;
  return (
    <div
      className="shipyard-notice shipyard-notice-error prewarehouse-import-failure"
      role="alert"
      data-testid={testId}
    >
      <div className="prewarehouse-import-failure-body">
        {context}
        <div>{failure.message}</div>
        {failure.field && (
          <div className="prewarehouse-import-failure-field">
            {t('shipyardPrewarehouse.outboundImport.failure.field', { field: failure.field })}
          </div>
        )}
        <DiagnosticList details={failure.details} t={t} />
      </div>
      {children && <div className="prewarehouse-import-failure-action">{children}</div>}
    </div>
  );
}

function MetaField({ label, children, mono = false }) {
  return (
    <div className="prewarehouse-detail-field">
      <span className="detail-label">{label}</span>
      <span className={`prewarehouse-detail-value${mono ? ' mono' : ''}`}>{children}</span>
    </div>
  );
}

function ImportPreview({
  detail,
  canWrite,
  confirmBusy,
  downloadBusy,
  onConfirm,
  onOpenOrder,
  onDownload,
  t,
}) {
  const rows = Array.isArray(detail.rows) ? detail.rows : [];
  const rowErrors = Array.isArray(detail.row_errors) ? detail.row_errors : [];
  const canConfirm = detail.can_confirm === true;
  const status = String(detail.status || '');
  let reason = '';
  if (!canConfirm) {
    if (status === 'CONFIRMED') reason = t('shipyardPrewarehouse.outboundImport.preview.confirmedNote');
    else if (Number(detail.row_count) === 0) reason = t('shipyardPrewarehouse.outboundImport.preview.zeroRows');
    else if (Number(detail.error_count) > 0) reason = t('shipyardPrewarehouse.outboundImport.preview.errorRows');
    else reason = t('shipyardPrewarehouse.outboundImport.preview.backendDenied');
  }
  const createdOrderId = detail.created_order_id ? String(detail.created_order_id) : '';
  const rowErrorDetails = rowErrors.length > 0
    ? rowErrors.map((item) => diagnosticFromItem(item)).filter(Boolean)
    : rows.flatMap((row) => (Array.isArray(row.errors) ? row.errors : []).map((item) => {
      const diagnostic = diagnosticFromItem(item);
      if (diagnostic && diagnostic.rowNo === null) {
        return { ...diagnostic, rowNo: row.source_row_no ?? null };
      }
      return diagnostic;
    }).filter(Boolean));
  const hasRowErrors = Number(detail.error_count) > 0
    || rowErrors.length > 0
    || rowErrorDetails.length > 0;

  return (
    <div className="prewarehouse-import-preview" data-testid="prewarehouse-outbound-import-preview">
      <div className="prewarehouse-import-preview-head">
        <div>
          <h4>{t('shipyardPrewarehouse.outboundImport.preview.title')}</h4>
          <p className="settings-note">
            {t('shipyardPrewarehouse.outboundImport.preview.note')}
          </p>
        </div>
        <div className="prewarehouse-import-preview-actions">
          <button
            type="button"
            className="btn btn-sm"
            data-testid="prewarehouse-outbound-import-download-preview"
            disabled={downloadBusy}
            onClick={() => onDownload(detail.import_id, detail.file_name)}
          >
            {downloadBusy
              ? t('shipyardPrewarehouse.outboundImport.history.downloading')
              : t('shipyardPrewarehouse.outboundImport.history.downloadOriginal')}
          </button>
          {canWrite && (
            <button
              type="button"
              className="btn btn-primary"
              data-testid="prewarehouse-outbound-import-confirm-button"
              disabled={!canConfirm || confirmBusy}
              onClick={() => onConfirm(detail)}
            >
              {confirmBusy
                ? t('shipyardPrewarehouse.outboundImport.preview.confirming')
                : t('shipyardPrewarehouse.outboundImport.preview.confirm')}
            </button>
          )}
        </div>
      </div>

      {!canConfirm && (
        <div className="shipyard-notice shipyard-notice-warning" role="status">
          <span>{reason}</span>
        </div>
      )}

      <div className="prewarehouse-import-meta" data-testid="prewarehouse-outbound-import-meta">
        <MetaField label={t('shipyardPrewarehouse.outboundImport.preview.fields.importId')} mono>
          {textOrDash(detail.import_id, t)}
        </MetaField>
        <MetaField label={t('shipyardPrewarehouse.outboundImport.preview.fields.status')}>
          <span className={`prewarehouse-outbound-status ${importStatusClass(status)}`}>
            {importStatusText(status, t)}
          </span>
        </MetaField>
        <MetaField label={t('shipyardPrewarehouse.outboundImport.preview.fields.fileName')}>
          {textOrDash(detail.file_name, t)}
        </MetaField>
        <MetaField label={t('shipyardPrewarehouse.outboundImport.preview.fields.fileSize')}>
          {formatFileSize(detail.file_size)}
        </MetaField>
        <MetaField label={t('shipyardPrewarehouse.outboundImport.preview.fields.fileSha256')} mono>
          {textOrDash(detail.file_sha256, t)}
        </MetaField>
        <MetaField label={t('shipyardPrewarehouse.outboundImport.preview.fields.sheetName')}>
          {textOrDash(detail.sheet_name, t)}
        </MetaField>
        <MetaField label={t('shipyardPrewarehouse.outboundImport.preview.fields.sourceDocumentNo')}>
          {textOrDash(detail.source_document_no, t)}
        </MetaField>
        <MetaField label={t('shipyardPrewarehouse.outboundImport.preview.fields.sourceDateRaw')}>
          {textOrDash(detail.source_date_raw, t)}
        </MetaField>
        <MetaField label={t('shipyardPrewarehouse.outboundImport.preview.fields.rowCount')}>
          {textOrDash(detail.row_count, t)}
        </MetaField>
        <MetaField label={t('shipyardPrewarehouse.outboundImport.preview.fields.errorCount')}>
          {textOrDash(detail.error_count, t)}
        </MetaField>
        <MetaField label={t('shipyardPrewarehouse.outboundImport.preview.fields.canConfirm')}>
          {canConfirm
            ? t('shipyardPrewarehouse.outboundImport.preview.yes')
            : t('shipyardPrewarehouse.outboundImport.preview.no')}
        </MetaField>
        <MetaField label={t('shipyardPrewarehouse.outboundImport.preview.fields.uploadedBy')}>
          {textOrDash(detail.uploaded_by, t)}
        </MetaField>
        <MetaField label={t('shipyardPrewarehouse.outboundImport.preview.fields.uploadedAt')}>
          {formatDateTime(detail.uploaded_at)}
        </MetaField>
        <MetaField label={t('shipyardPrewarehouse.outboundImport.preview.fields.confirmedBy')}>
          {textOrDash(detail.confirmed_by, t)}
        </MetaField>
        <MetaField label={t('shipyardPrewarehouse.outboundImport.preview.fields.confirmedAt')}>
          {formatDateTime(detail.confirmed_at)}
        </MetaField>
        <MetaField label={t('shipyardPrewarehouse.outboundImport.preview.fields.createdOrderId')}>
          {createdOrderId ? (
            <span className="prewarehouse-import-order-cell">
              <span className="mono">{createdOrderId}</span>
              <button
                type="button"
                className="btn btn-sm"
                data-testid="prewarehouse-outbound-import-preview-order"
                onClick={() => onOpenOrder(createdOrderId)}
              >
                {t('shipyardPrewarehouse.outboundImport.history.openOrder')}
              </button>
            </span>
          ) : textOrDash(null, t)}
        </MetaField>
      </div>

      {hasRowErrors && (
        <div className="prewarehouse-import-all-errors" data-testid="prewarehouse-outbound-import-row-errors">
          <h5>
            {t('shipyardPrewarehouse.outboundImport.preview.rowErrorsTitle', {
              count: textOrDash(detail.error_count, t),
            })}
          </h5>
          <DiagnosticList details={rowErrorDetails} t={t} />
        </div>
      )}

      <h5 className="prewarehouse-import-rows-title">
        {t('shipyardPrewarehouse.outboundImport.preview.rowsTitle', { count: rows.length })}
      </h5>
      <div className="prewarehouse-import-table-wrap">
        <table className="prewarehouse-import-table">
          <thead>
            <tr>
              <th>{t('shipyardPrewarehouse.outboundImport.preview.columns.sourceRowNo')}</th>
              <th>{t('shipyardPrewarehouse.outboundImport.preview.columns.sequenceNo')}</th>
              <th>{t('shipyardPrewarehouse.outboundImport.preview.columns.shipNo')}</th>
              <th>{t('shipyardPrewarehouse.outboundImport.preview.columns.palletNo')}</th>
              <th>{t('shipyardPrewarehouse.outboundImport.preview.columns.materialSpec')}</th>
              <th>{t('shipyardPrewarehouse.outboundImport.preview.columns.requestedQuantity')}</th>
              <th>{t('shipyardPrewarehouse.outboundImport.preview.columns.unit')}</th>
              <th>{t('shipyardPrewarehouse.outboundImport.preview.columns.keeper')}</th>
              <th>{t('shipyardPrewarehouse.outboundImport.preview.columns.remark')}</th>
              <th>{t('shipyardPrewarehouse.outboundImport.preview.columns.errors')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={10} className="prewarehouse-import-rows-empty">
                  {t('shipyardPrewarehouse.outboundImport.preview.rowsEmpty')}
                </td>
              </tr>
            )}
            {rows.map((row, rowIndex) => {
              const errors = Array.isArray(row.errors) ? row.errors : [];
              return (
                <tr
                  key={row.row_id || `${row.source_row_no ?? 'row'}-${rowIndex}`}
                  data-testid="prewarehouse-outbound-import-row"
                  data-source-row-no={row.source_row_no ?? ''}
                >
                  <td>{textOrDash(row.source_row_no, t)}</td>
                  <td>{textOrDash(row.sequence_no, t)}</td>
                  <td>{textOrDash(row.ship_no, t)}</td>
                  <td>{textOrDash(row.pallet_no, t)}</td>
                  <td>{textOrDash(row.material_spec, t)}</td>
                <td className="mono">{formatQuantity(row.requested_quantity)}</td>
                  <td>{textOrDash(row.unit, t)}</td>
                  <td>{textOrDash(row.keeper, t)}</td>
                  <td>{textOrDash(row.remark, t)}</td>
                  <td>
                    {errors.length === 0 ? (
                      textOrDash(null, t)
                    ) : (
                      <DiagnosticList
                        details={errors.map((item) => {
                          const diagnostic = diagnosticFromItem(item);
                          if (diagnostic && diagnostic.rowNo === null) {
                            return { ...diagnostic, rowNo: row.source_row_no ?? null };
                          }
                          return diagnostic;
                        }).filter(Boolean)}
                        t={t}
                      />
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="settings-note">{t('shipyardPrewarehouse.outboundImport.preview.readOnly')}</p>
    </div>
  );
}

export default function ShipyardPrewarehouseOutboundImports({
  warehouseId,
  canWrite,
  onClose,
  onOpenOrder,
  onConfirmed,
}) {
  const { t } = useTranslation();
  const { user } = useAuth();
  const canExport = canAccessPath(user, '/shipyard-prewarehouse/outbound');
  const { exportState, exporting, runExport } = usePagedCsvExport(t);
  const aliveRef = useRef(false);
  const historyControllerRef = useRef(null);
  const uploadControllerRef = useRef(null);
  const previewControllerRef = useRef(null);
  const confirmControllerRef = useRef(null);
  const downloadControllerRef = useRef(null);
  const fileInputRef = useRef(null);
  const uploadBusyRef = useRef(false);
  const confirmBusyRef = useRef(false);

  const [historyStatus, setHistoryStatus] = useState('');
  const [historyOffset, setHistoryOffset] = useState(0);
  const [historyTick, setHistoryTick] = useState(0);
  const [historyState, setHistoryState] = useState({
    imports: [],
    total: 0,
    loading: true,
    error: '',
  });
  const [selectedFile, setSelectedFile] = useState(null);
  const [dragActive, setDragActive] = useState(false);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [uploadIssue, setUploadIssue] = useState(null);
  const [uploadConflict, setUploadConflict] = useState(null);
  const [preview, setPreview] = useState(null);
  const [activeImportId, setActiveImportId] = useState(null);
  const [previewLoadingId, setPreviewLoadingId] = useState(null);
  const [previewError, setPreviewError] = useState(null);
  const [confirmTarget, setConfirmTarget] = useState(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmError, setConfirmError] = useState(null);
  const [notice, setNotice] = useState('');
  const [downloadBusyId, setDownloadBusyId] = useState(null);
  const [downloadError, setDownloadError] = useState('');
  const [detailRow, setDetailRow] = useState(null);
  const [fileNameFilter, setFileNameFilter] = useState([]);
  const [sourceDocFilter, setSourceDocFilter] = useState([]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      historyControllerRef.current?.abort();
      uploadControllerRef.current?.abort();
      previewControllerRef.current?.abort();
      confirmControllerRef.current?.abort();
      downloadControllerRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    historyControllerRef.current?.abort();
    historyControllerRef.current = controller;
    const params = outboundImportsFilterQuery(warehouseId, historyStatus, {
      limit: HISTORY_PAGE_SIZE,
      offset: historyOffset,
    });
    Promise.resolve().then(async () => {
      if (!aliveRef.current || controller.signal.aborted) return;
      setHistoryState((previous) => ({ ...previous, loading: true, error: '' }));
      try {
        const response = await api.get(`${IMPORT_BASE}?${params.toString()}`, {
          signal: controller.signal,
          cache: 'no-store',
        });
        if (!aliveRef.current || controller.signal.aborted) return;
        if (!response.ok) {
          setHistoryState((previous) => ({
            ...previous,
            loading: false,
            error: t('shipyardPrewarehouse.outboundImport.history.loadError'),
          }));
          return;
        }
        const data = await response.json();
        if (!aliveRef.current || controller.signal.aborted) return;
        const imports = Array.isArray(data?.imports) ? data.imports : [];
        const total = Number.isFinite(Number(data?.total)) ? Number(data.total) : 0;
        if (imports.length === 0 && total > 0 && historyOffset > 0) {
          setHistoryOffset(Math.max(0, (Math.ceil(total / HISTORY_PAGE_SIZE) - 1) * HISTORY_PAGE_SIZE));
          return;
        }
        setHistoryState({
          imports,
          total,
          loading: false,
          error: '',
        });
      } catch {
        if (!aliveRef.current || controller.signal.aborted) return;
        setHistoryState((previous) => ({
          ...previous,
          loading: false,
          error: t('shipyardPrewarehouse.outboundImport.history.loadError'),
        }));
      }
    });
    return () => {
      controller.abort();
      if (historyControllerRef.current === controller) historyControllerRef.current = null;
    };
  }, [historyOffset, historyStatus, historyTick, t, warehouseId]);

  function exportOutboundImports() {
    const snapshot = { status: historyStatus };
    const columns = buildOutboundImportsCsvColumns(t);
    runExport((signal) => runPagedCsvExport({
      api,
      path: IMPORT_BASE,
      params: outboundImportsFilterQuery(warehouseId, snapshot.status),
      itemsKey: 'imports',
      columns,
      filenamePrefix: 'prewarehouse-outbound-imports',
      signal,
    }));
  }

  function resetFileInput() {
    if (fileInputRef.current) fileInputRef.current.value = '';
  }

  function cancelPreviewRequest() {
    previewControllerRef.current?.abort();
    previewControllerRef.current = null;
    setActiveImportId(null);
    setPreview(null);
    setPreviewError(null);
    setConfirmTarget(null);
    setConfirmError(null);
    if (previewLoadingId) setPreviewLoadingId(null);
  }

  function chooseFile(file) {
    if (uploadBusy || confirmBusy || uploadBusyRef.current || confirmBusyRef.current) return;
    resetFileInput();
    if (!file) return;
    if (!String(file.name || '').toLowerCase().endsWith('.xlsx')) {
      setSelectedFile(null);
      setUploadConflict(null);
      setUploadIssue({
        message: t('shipyardPrewarehouse.outboundImport.onlyXlsx'),
        field: '',
        details: [],
      });
      return;
    }
    cancelPreviewRequest();
    setSelectedFile(file);
    setUploadIssue(null);
    setUploadConflict(null);
    setPreviewError(null);
    setPreview(null);
    setNotice('');
  }

  function handleFileInput(event) {
    const file = event.target.files?.[0] || null;
    chooseFile(file);
  }

  function clearSelection() {
    if (uploadBusy || confirmBusy || uploadBusyRef.current || confirmBusyRef.current) return;
    resetFileInput();
    setSelectedFile(null);
    setUploadIssue(null);
    setUploadConflict(null);
  }

  function handleDragOver(event) {
    event.preventDefault();
    if (!uploadBusy && !confirmBusy && !uploadBusyRef.current && !confirmBusyRef.current) {
      setDragActive(true);
    }
  }

  function handleDrop(event) {
    event.preventDefault();
    setDragActive(false);
    if (uploadBusy || confirmBusy || uploadBusyRef.current || confirmBusyRef.current) return;
    chooseFile(event.dataTransfer?.files?.[0] || null);
  }

  async function uploadSelectedFile() {
    if (!canWrite || !selectedFile || uploadBusy || confirmBusy || uploadBusyRef.current) return;
    uploadBusyRef.current = true;
    const controller = new AbortController();
    uploadControllerRef.current?.abort();
    uploadControllerRef.current = controller;
    const file = selectedFile;
    cancelPreviewRequest();
    setUploadBusy(true);
    setUploadIssue(null);
    setUploadConflict(null);
    setPreview(null);
    setPreviewError(null);
    setNotice('');
    const form = new FormData();
    form.append('warehouse_id', String(warehouseId));
    form.append('file', file);
    try {
      const response = await api.postForm(IMPORT_BASE, form, { signal: controller.signal });
      if (!aliveRef.current || uploadControllerRef.current !== controller) return;
      if (!response.ok) {
        const data = await readResponseData(response);
        if (!aliveRef.current || uploadControllerRef.current !== controller) return;
        const failure = describeFailure(
          data,
          t('shipyardPrewarehouse.outboundImport.upload.failed'),
        );
        if (response.status === 409) {
          setUploadConflict({
            failure,
            importId: typeof data?.import_id === 'string' ? data.import_id : '',
            orderId: typeof data?.created_order_id === 'string' ? data.created_order_id : '',
          });
        } else {
          setUploadIssue(failure);
        }
        return;
      }
      let data;
      try {
        data = await response.json();
      } catch {
        data = null;
      }
      if (!aliveRef.current || uploadControllerRef.current !== controller) return;
      if (!data || typeof data !== 'object' || !Array.isArray(data.rows)) {
        setUploadIssue({
          message: t('shipyardPrewarehouse.outboundImport.upload.invalidPreview'),
          field: '',
          details: [],
        });
        return;
      }
      resetFileInput();
      setSelectedFile(null);
      setPreview(data);
      setActiveImportId(
        typeof data.import_id === 'string' && data.import_id ? data.import_id : null,
      );
      setPreviewError(null);
      setNotice(t('shipyardPrewarehouse.outboundImport.upload.success'));
      setHistoryTick((value) => value + 1);
    } catch {
      if (!aliveRef.current || uploadControllerRef.current !== controller) return;
      setUploadIssue({
        message: t('shipyardPrewarehouse.outboundImport.upload.failed'),
        field: '',
        details: [],
      });
    } finally {
      if (uploadControllerRef.current === controller) {
        uploadControllerRef.current = null;
        uploadBusyRef.current = false;
        if (aliveRef.current) setUploadBusy(false);
      }
    }
  }

  async function openPreview(importId) {
    if (!importId || uploadBusy || confirmBusy || downloadBusyId) return;
    previewControllerRef.current?.abort();
    const controller = new AbortController();
    previewControllerRef.current = controller;
    setActiveImportId(importId);
    setPreview(null);
    setPreviewLoadingId(importId);
    setPreviewError(null);
    setNotice('');
    setConfirmTarget(null);
    setConfirmError(null);
    try {
      const response = await api.get(`${IMPORT_BASE}/${encodeURIComponent(importId)}`, {
        signal: controller.signal,
        cache: 'no-store',
      });
      if (!aliveRef.current || previewControllerRef.current !== controller) return;
      if (!response.ok) {
        const data = await readResponseData(response);
        if (!aliveRef.current || previewControllerRef.current !== controller) return;
        setPreviewError({
          importId,
          failure: describeFailure(
            data,
            t('shipyardPrewarehouse.outboundImport.preview.loadError'),
          ),
        });
        return;
      }
      let data;
      try {
        data = await response.json();
      } catch {
        data = null;
      }
      if (!aliveRef.current || previewControllerRef.current !== controller) return;
      if (!data || typeof data !== 'object' || !Array.isArray(data.rows)) {
        setPreviewError({
          importId,
          failure: {
            message: t('shipyardPrewarehouse.outboundImport.upload.invalidPreview'),
            field: '',
            details: [],
          },
        });
        return;
      }
      if (data.import_id !== importId) {
        setPreviewError({
          importId,
          failure: {
            message: t('shipyardPrewarehouse.outboundImport.upload.invalidPreview'),
            field: '',
            details: [],
          },
        });
        return;
      }
      setPreview(data);
      setPreviewError(null);
      setUploadIssue(null);
      setUploadConflict(null);
    } catch {
      if (!aliveRef.current || previewControllerRef.current !== controller) return;
      setPreviewError({
        importId,
        failure: {
          message: t('shipyardPrewarehouse.outboundImport.preview.loadError'),
          field: '',
          details: [],
        },
      });
    } finally {
      if (previewControllerRef.current === controller) {
        previewControllerRef.current = null;
        if (aliveRef.current) setPreviewLoadingId(null);
      }
    }
  }

  function isCurrentConfirmable(detail) {
    return Boolean(
      canWrite
      && detail
      && detail.can_confirm === true
      && activeImportId
      && detail.import_id === activeImportId
      && preview
      && preview.import_id === activeImportId
      && preview.can_confirm === true,
    );
  }

  function openConfirm(detail) {
    if (
      !isCurrentConfirmable(detail)
      || confirmBusy
      || uploadBusy
      || confirmBusyRef.current
    ) return;
    setConfirmError(null);
    setConfirmTarget(detail);
  }

  function closeConfirm() {
    if (confirmBusy || confirmBusyRef.current) return;
    setConfirmTarget(null);
    setConfirmError(null);
  }

  async function submitConfirm() {
    if (
      !isCurrentConfirmable(confirmTarget)
      || confirmBusy
      || confirmBusyRef.current
    ) return;
    confirmBusyRef.current = true;
    const target = confirmTarget;
    const controller = new AbortController();
    confirmControllerRef.current?.abort();
    confirmControllerRef.current = controller;
    setConfirmBusy(true);
    setConfirmError(null);
    try {
      const response = await api.post(
        `${IMPORT_BASE}/${encodeURIComponent(target.import_id)}/confirm`,
        undefined,
        { signal: controller.signal },
      );
      if (!aliveRef.current || confirmControllerRef.current !== controller) return;
      if (!response.ok) {
        const data = await readResponseData(response);
        if (!aliveRef.current || confirmControllerRef.current !== controller) return;
        setConfirmError(describeFailure(
          data,
          t('shipyardPrewarehouse.outboundImport.confirm.failed'),
        ));
        return;
      }
      let data;
      try {
        data = await response.json();
      } catch {
        data = null;
      }
      if (!aliveRef.current || confirmControllerRef.current !== controller) return;
      if (!data || typeof data !== 'object') {
        setConfirmError({
          message: t('shipyardPrewarehouse.outboundImport.confirm.invalidResponse'),
          field: '',
          details: [],
        });
        return;
      }
      const updatedImport = data.import && typeof data.import === 'object' ? data.import : null;
      if (updatedImport && updatedImport.import_id === target.import_id) {
        setPreview(updatedImport);
      }
      const orderId = data.order?.order_id
        || updatedImport?.created_order_id
        || target.created_order_id
        || '';
      setConfirmTarget(null);
      setConfirmError(null);
      setUploadIssue(null);
      setUploadConflict(null);
      setPreviewError(null);
      if (orderId) {
        setNotice(t(
          response.status === 201
            ? 'shipyardPrewarehouse.outboundImport.confirm.successCreated'
            : 'shipyardPrewarehouse.outboundImport.confirm.successExisting',
          { orderId },
        ));
      } else {
        setNotice(t('shipyardPrewarehouse.outboundImport.confirm.successNoOrder'));
      }
      setHistoryTick((value) => value + 1);
      onConfirmed(orderId);
    } catch {
      if (!aliveRef.current || confirmControllerRef.current !== controller) return;
      setConfirmError({
        message: t('shipyardPrewarehouse.outboundImport.confirm.networkFailed'),
        field: '',
        details: [],
      });
    } finally {
      if (confirmControllerRef.current === controller) {
        confirmControllerRef.current = null;
        confirmBusyRef.current = false;
        if (aliveRef.current) setConfirmBusy(false);
      }
    }
  }

  async function downloadOriginal(importId, fileName) {
    if (!importId || downloadBusyId || uploadBusy || confirmBusy) return;
    const controller = new AbortController();
    downloadControllerRef.current?.abort();
    downloadControllerRef.current = controller;
    setDownloadBusyId(importId);
    setDownloadError('');
    try {
      const response = await api.get(`${IMPORT_BASE}/${encodeURIComponent(importId)}/file`, {
        signal: controller.signal,
        cache: 'no-store',
      });
      if (!aliveRef.current || downloadControllerRef.current !== controller) return;
      if (!response.ok) {
        setDownloadError(t('shipyardPrewarehouse.outboundImport.download.failed'));
        return;
      }
      const blob = await response.blob();
      if (!aliveRef.current || downloadControllerRef.current !== controller) return;
      const url = URL.createObjectURL(blob);
      try {
        const link = document.createElement('a');
        link.href = url;
        link.download = fileName || 'outbound-import.xlsx';
        document.body.appendChild(link);
        link.click();
        link.remove();
      } finally {
        URL.revokeObjectURL(url);
      }
    } catch {
      if (!aliveRef.current || downloadControllerRef.current !== controller) return;
      setDownloadError(t('shipyardPrewarehouse.outboundImport.download.failed'));
    } finally {
      if (downloadControllerRef.current === controller) {
        downloadControllerRef.current = null;
        if (aliveRef.current) setDownloadBusyId(null);
      }
    }
  }

  const historyPage = Math.floor(historyOffset / HISTORY_PAGE_SIZE) + 1;
  const historyPages = Math.max(1, Math.ceil(historyState.total / HISTORY_PAGE_SIZE));
  const historyEmpty = historyState.loading
    ? t('shipyardPrewarehouse.outboundImport.history.loading')
    : (historyStatus
      ? t('shipyardPrewarehouse.outboundImport.history.emptyFiltered')
      : t('shipyardPrewarehouse.outboundImport.history.empty'));
  const actionsBusy = uploadBusy || confirmBusy || downloadBusyId !== null;
  const fileNameOptions = [...new Set(
    historyState.imports.map((item) => item.file_name).filter(Boolean),
  )];
  const sourceDocOptions = [...new Set(
    historyState.imports.map((item) => item.source_document_no).filter(Boolean),
  )];
  const visibleImports = historyState.imports.filter((item) => (
    (fileNameFilter.length === 0 || fileNameFilter.includes(item.file_name))
    && (sourceDocFilter.length === 0 || sourceDocFilter.includes(item.source_document_no))
  ));

  const historyColumns = [
    {
      key: 'status',
      label: t('shipyardPrewarehouse.outboundImport.history.columns.status'),
      render: (row) => (
        <span className={`prewarehouse-outbound-status ${importStatusClass(row.status)}`}>
          {importStatusText(row.status, t)}
        </span>
      ),
    },
    {
      key: 'file_name',
      label: t('shipyardPrewarehouse.outboundImport.history.columns.fileName'),
      render: (row) => (
        <span className="prewarehouse-import-history-file" data-import-id={row.import_id}>
          <span>{textOrDash(row.file_name, t)}</span>
          <span className="prewarehouse-import-history-sub">{formatFileSize(row.file_size)}</span>
        </span>
      ),
    },
    {
      key: 'source_document_no',
      label: t('shipyardPrewarehouse.outboundImport.history.columns.sourceDocumentNo'),
      render: (row) => textOrDash(row.source_document_no, t),
    },
    {
      key: 'row_count',
      label: t('shipyardPrewarehouse.outboundImport.history.columns.counts'),
      render: (row) => t('shipyardPrewarehouse.outboundImport.history.counts', {
        rows: textOrDash(row.row_count, t),
        errors: textOrDash(row.error_count, t),
      }),
    },
    {
      key: 'actions',
      label: t('shipyardPrewarehouse.outboundImport.history.columns.actions'),
      render: (row) => (
        <div className="prewarehouse-import-history-actions">
          <button
            type="button"
            className="btn btn-sm"
            data-testid={`prewarehouse-outbound-import-detail-${row.import_id}`}
            onClick={() => setDetailRow(row)}
          >
            {t('shipyardPrewarehouse.outboundImport.history.viewDetail')}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={actionsBusy || previewLoadingId === row.import_id}
            onClick={() => openPreview(row.import_id)}
          >
            {previewLoadingId === row.import_id
              ? t('shipyardPrewarehouse.outboundImport.preview.loadingShort')
              : t('shipyardPrewarehouse.outboundImport.history.viewPreview')}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={actionsBusy}
            onClick={() => downloadOriginal(row.import_id, row.file_name)}
          >
            {downloadBusyId === row.import_id
              ? t('shipyardPrewarehouse.outboundImport.history.downloading')
              : t('shipyardPrewarehouse.outboundImport.history.downloadOriginal')}
          </button>
        </div>
      ),
    },
  ];

  return (
    <section
      className="settings-section prewarehouse-import-panel"
      data-testid="prewarehouse-outbound-imports"
      aria-labelledby="prewarehouse-outbound-imports-title"
    >
      <div className="shipyard-section-heading">
        <div>
          <h3 id="prewarehouse-outbound-imports-title">
            {t('shipyardPrewarehouse.outboundImport.title')}
          </h3>
          <p className="settings-note">
            {t('shipyardPrewarehouse.outboundImport.note')}
          </p>
        </div>
        <button type="button" className="btn btn-sm" onClick={onClose}>
          {t('shipyardPrewarehouse.outboundImport.close')}
        </button>
      </div>

      {notice && (
        <div className="shipyard-notice shipyard-notice-success" role="status">
          <span>{notice}</span>
        </div>
      )}
      {downloadError && (
        <div className="shipyard-notice shipyard-notice-error" role="alert">
          <span>{downloadError}</span>
        </div>
      )}

      {canWrite ? (
        <div className="prewarehouse-import-upload">
          <h4>{t('shipyardPrewarehouse.outboundImport.upload.title')}</h4>
          <p className="settings-note">
            {t('shipyardPrewarehouse.outboundImport.upload.note')}
          </p>
          <div
            className={`prewarehouse-import-dropzone${dragActive ? ' is-active' : ''}`}
            data-testid="prewarehouse-outbound-import-dropzone"
            onDragEnter={handleDragOver}
            onDragOver={handleDragOver}
            onDragLeave={() => setDragActive(false)}
            onDrop={handleDrop}
          >
            <label htmlFor="prewarehouse-outbound-import-file">
              {t('shipyardPrewarehouse.outboundImport.upload.chooseFile')}
            </label>
            <input
              ref={fileInputRef}
              id="prewarehouse-outbound-import-file"
              type="file"
              accept=".xlsx"
              disabled={uploadBusy}
              onChange={handleFileInput}
            />
            <span>{t('shipyardPrewarehouse.outboundImport.upload.dropHint')}</span>
          </div>
          <div
            className="prewarehouse-import-selected-file"
            data-testid="prewarehouse-outbound-import-selected-file"
          >
            {selectedFile
              ? t('shipyardPrewarehouse.outboundImport.upload.selectedFile', {
                name: selectedFile.name,
                size: formatFileSize(selectedFile.size),
              })
              : t('shipyardPrewarehouse.outboundImport.upload.noFile')}
          </div>
          <div className="prewarehouse-import-upload-actions">
            <button
              type="button"
              className="btn btn-sm"
              disabled={!selectedFile || uploadBusy}
              onClick={clearSelection}
            >
              {t('shipyardPrewarehouse.outboundImport.upload.cancelSelection')}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              data-testid="prewarehouse-outbound-import-upload-button"
              disabled={!selectedFile || uploadBusy || confirmBusy}
              onClick={uploadSelectedFile}
            >
              {uploadBusy
                ? t('shipyardPrewarehouse.outboundImport.upload.uploading')
                : t('shipyardPrewarehouse.outboundImport.upload.submit')}
            </button>
          </div>
          <FailureNotice
            failure={uploadIssue}
            t={t}
            testId="prewarehouse-outbound-import-upload-error"
          />
          {uploadConflict && (
            <div
              className="shipyard-notice shipyard-notice-error prewarehouse-import-failure"
              role="alert"
              data-testid="prewarehouse-outbound-import-conflict"
            >
              <div className="prewarehouse-import-failure-body">
                <div>{uploadConflict.failure.message}</div>
                {uploadConflict.failure.field && (
                  <div className="prewarehouse-import-failure-field">
                    {t('shipyardPrewarehouse.outboundImport.failure.field', {
                      field: uploadConflict.failure.field,
                    })}
                  </div>
                )}
                <DiagnosticList details={uploadConflict.failure.details} t={t} />
              </div>
              {uploadConflict.orderId && (
                <div className="prewarehouse-import-failure-action">
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => onOpenOrder(uploadConflict.orderId)}
                  >
                    {t('shipyardPrewarehouse.outboundImport.history.openOrder')}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      ) : (
        <p className="settings-note">
          {t('shipyardPrewarehouse.outboundImport.readOnly')}
        </p>
      )}

      {previewError && (
        <FailureNotice
          failure={previewError.failure}
          t={t}
          testId="prewarehouse-outbound-import-preview-error"
          context={(
            <div className="prewarehouse-import-failure-field">
              <span>{t('shipyardPrewarehouse.outboundImport.preview.fields.importId')}</span>
              {' '}
              <span className="mono">{previewError.importId}</span>
            </div>
          )}
        >
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => openPreview(previewError.importId)}
          >
            {t('common.retry')}
          </button>
        </FailureNotice>
      )}
      {preview ? (
        <ImportPreview
          detail={preview}
          canWrite={canWrite}
          confirmBusy={confirmBusy}
          downloadBusy={downloadBusyId === preview.import_id}
          onConfirm={openConfirm}
          onOpenOrder={onOpenOrder}
          onDownload={downloadOriginal}
          t={t}
        />
      ) : (
        <p
          className="settings-note prewarehouse-import-preview-placeholder"
          data-testid="prewarehouse-outbound-import-preview-placeholder"
        >
          {previewLoadingId
            ? t('shipyardPrewarehouse.outboundImport.preview.loadingShort')
            : t('shipyardPrewarehouse.outboundImport.preview.placeholder')}
        </p>
      )}

      <div className="prewarehouse-import-history">
        <div className="prewarehouse-import-history-head">
          <h4>{t('shipyardPrewarehouse.outboundImport.history.title')}</h4>
          <div className="prewarehouse-import-history-actions">
            {canExport && (
              <PrewarehouseCsvExportButton
                exporting={exporting}
                onClick={exportOutboundImports}
                testId="prewarehouse-outbound-imports-export"
              />
            )}
            <button
              type="button"
              className="btn btn-sm"
              disabled={historyState.loading}
              onClick={() => setHistoryTick((value) => value + 1)}
            >
              {historyState.loading
                ? t('common.loading')
                : t('shipyardPrewarehouse.outboundImport.history.refresh')}
            </button>
          </div>
        </div>
        <PrewarehouseCsvExportFeedback
          state={exportState}
          testId="prewarehouse-outbound-imports-export-feedback"
        />
        <div className="prewarehouse-outbound-filter">
          <label htmlFor="prewarehouse-outbound-import-status-filter">
            <span>{t('shipyardPrewarehouse.outboundImport.filters.status')}</span>
            <select
              id="prewarehouse-outbound-import-status-filter"
              className="form-select"
              value={historyStatus}
              onChange={(event) => {
                setHistoryStatus(event.target.value);
                setHistoryOffset(0);
              }}
            >
              <option value="">{t('shipyardPrewarehouse.outboundImport.filters.all')}</option>
              {IMPORT_STATUSES.map((status) => (
                <option key={status} value={status}>
                  {importStatusText(status, t)}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="prewarehouse-outbound-filter" data-testid="prewarehouse-outbound-imports-column-filters">
          <MultiSelectFilter
            id="prewarehouse-outbound-imports-file-filter"
            label={t('shipyardPrewarehouse.outboundImport.history.columns.fileName')}
            options={fileNameOptions}
            selected={fileNameFilter}
            onChange={setFileNameFilter}
            testId="prewarehouse-outbound-imports-file-filter"
            emptyText={t('shipyardPrewarehouse.outboundImport.history.empty')}
            clearText={t('shipyardPrewarehouse.outboundImport.history.clearColumn')}
          />
          <MultiSelectFilter
            id="prewarehouse-outbound-imports-source-filter"
            label={t('shipyardPrewarehouse.outboundImport.history.columns.sourceDocumentNo')}
            options={sourceDocOptions}
            selected={sourceDocFilter}
            onChange={setSourceDocFilter}
            testId="prewarehouse-outbound-imports-source-filter"
            emptyText={t('shipyardPrewarehouse.outboundImport.history.empty')}
            clearText={t('shipyardPrewarehouse.outboundImport.history.clearColumn')}
          />
        </div>
        {historyState.error ? (
          <FailureNotice
            failure={{ message: historyState.error, field: '', details: [] }}
            t={t}
            testId="prewarehouse-outbound-import-history-error"
          >
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setHistoryTick((value) => value + 1)}
            >
              {t('common.retry')}
            </button>
          </FailureNotice>
        ) : (
          <div className="prewarehouse-import-history-list">
            <DataTable
              columns={historyColumns}
              data={visibleImports}
              rowKey="import_id"
              emptyMessage={historyEmpty}
              pagination={historyState.total > 0
                ? { page: historyPage, pages: historyPages, total: historyState.total }
                : null}
              onPageChange={(nextPage) => setHistoryOffset((nextPage - 1) * HISTORY_PAGE_SIZE)}
              exportable={false}
            />
          </div>
        )}
      </div>

      {confirmTarget && (
        <Modal
          title={t('shipyardPrewarehouse.outboundImport.confirm.title')}
          onClose={closeConfirm}
          disableClose={confirmBusy}
          footer={(
            <>
              <button
                type="button"
                className="btn"
                disabled={confirmBusy}
                onClick={closeConfirm}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={confirmBusy}
                onClick={submitConfirm}
              >
                {confirmBusy
                  ? t('shipyardPrewarehouse.outboundImport.confirm.submitting')
                  : t('shipyardPrewarehouse.outboundImport.confirm.submit')}
              </button>
            </>
          )}
        >
          <div data-testid="prewarehouse-outbound-import-confirm-dialog">
            <p>{t('shipyardPrewarehouse.outboundImport.confirm.message')}</p>
            <div className="prewarehouse-import-meta">
              <MetaField label={t('shipyardPrewarehouse.outboundImport.confirm.sourceDocumentNo')}>
                {textOrDash(confirmTarget.source_document_no, t)}
              </MetaField>
              <MetaField label={t('shipyardPrewarehouse.outboundImport.confirm.rowCount')}>
                {textOrDash(confirmTarget.row_count, t)}
              </MetaField>
              <MetaField label={t('shipyardPrewarehouse.outboundImport.confirm.target')}>
                {t('shipyardPrewarehouse.outboundImport.confirm.targetValue')}
              </MetaField>
            </div>
            {confirmError && (
              <FailureNotice
                failure={confirmError}
                t={t}
                testId="prewarehouse-outbound-import-confirm-error"
              />
            )}
          </div>
        </Modal>
      )}

      {detailRow && (
        <Modal
          title={t('shipyardPrewarehouse.outboundImport.history.detailTitle')}
          onClose={() => setDetailRow(null)}
          footer={(
            <button type="button" className="btn" onClick={() => setDetailRow(null)}>
              {t('common.close')}
            </button>
          )}
        >
          <div data-testid="prewarehouse-outbound-import-detail">
            <div className="prewarehouse-import-meta">
              <MetaField label={t('shipyardPrewarehouse.outboundImport.history.columns.status')}>
                {importStatusText(detailRow.status, t)}
              </MetaField>
              <MetaField label={t('shipyardPrewarehouse.outboundImport.history.columns.fileName')}>
                {textOrDash(detailRow.file_name, t)}
                {' · '}
                {formatFileSize(detailRow.file_size)}
              </MetaField>
              <MetaField label={t('shipyardPrewarehouse.outboundImport.history.columns.sourceDocumentNo')}>
                {textOrDash(detailRow.source_document_no, t)}
              </MetaField>
              <MetaField label={t('shipyardPrewarehouse.outboundImport.history.columns.counts')}>
                {t('shipyardPrewarehouse.outboundImport.history.counts', {
                  rows: textOrDash(detailRow.row_count, t),
                  errors: textOrDash(detailRow.error_count, t),
                })}
              </MetaField>
              <MetaField label={t('shipyardPrewarehouse.outboundImport.history.columns.uploadedByAt')}>
                {textOrDash(detailRow.uploaded_by, t)}
                {' · '}
                {formatDateTime(detailRow.uploaded_at)}
              </MetaField>
              <MetaField label={t('shipyardPrewarehouse.outboundImport.history.columns.confirmedByAt')}>
                {detailRow.confirmed_by || detailRow.confirmed_at
                  ? `${textOrDash(detailRow.confirmed_by, t)} · ${formatDateTime(detailRow.confirmed_at)}`
                  : textOrDash(null, t)}
              </MetaField>
              <MetaField label={t('shipyardPrewarehouse.outboundImport.history.columns.createdOrderId')}>
                {detailRow.created_order_id ? (
                  <span className="prewarehouse-import-order-cell">
                    <span className="mono">{detailRow.created_order_id}</span>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        setDetailRow(null);
                        onOpenOrder(detailRow.created_order_id);
                      }}
                    >
                      {t('shipyardPrewarehouse.outboundImport.history.openOrder')}
                    </button>
                  </span>
                ) : textOrDash(null, t)}
              </MetaField>
            </div>
          </div>
        </Modal>
      )}
    </section>
  );
}

import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import DataTable from '../components/DataTable.jsx';
import Modal from '../components/Modal.jsx';
import PageHeader from '../components/PageHeader.jsx';
import { useWarehouse } from '../warehouse.jsx';

const PAGE_SIZE = 50;
const UPLOAD_ROLES = ['ADMIN', 'SHIPYARD_MANAGER'];
const ACCEPTED_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const MAX_FILE_SIZE = 10 * 1024 * 1024;

// Canonical keys from api/services/shipyard/acceptance_sheet_service.py.
// parsed.fields / parsed.items may omit keys, so every renderer falls back to
// an em dash instead of assuming the key is present.
const FIELD_KEYS = [
  'acceptance_no',
  'delivery_note_no',
  'supplier',
  'delivered_by',
  'engineering_no',
  'project_no',
  'buyer',
  'po_no',
  'urgent',
];

const ITEM_KEYS = [
  'material_code',
  'item_name',
  'item_spec',
  'unit',
  'supplied_quantity',
  'ordered_quantity',
  'qualified_quantity',
  'unqualified_quantity',
  'unqualified_reason',
  'storage_location',
];

// Backend error codes from api/routes/shipyard/inbound.py. Only the code is
// mapped, never the backend `message`; unknown codes fall back to a generic
// local string.
const ERROR_KEY_BY_CODE = {
  duplicate_acceptance_sheet: 'shipyardAcceptance.errors.duplicate',
  unsupported_file_type: 'shipyardAcceptance.errors.unsupportedFileType',
  unsupported_media_type: 'shipyardAcceptance.errors.unsupportedFileType',
  file_too_large: 'shipyardAcceptance.errors.fileTooLarge',
  invalid_manifest_id: 'shipyardAcceptance.errors.invalidManifest',
  file_required: 'shipyardAcceptance.errors.fileRequired',
  invalid_warehouse_id: 'shipyardAcceptance.errors.invalidWarehouse',
  acceptance_sheet_not_found: 'shipyardAcceptance.errors.notFound',
  role_forbidden: 'shipyardAcceptance.errors.forbidden',
};

function formatDateTime(value) {
  if (!value) return '—';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  const pad = (number) => String(number).padStart(2, '0');
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} `
    + `${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
}

function displayValue(value) {
  if (value === null || value === undefined || value === '') return '—';
  return value;
}

// Browsers sometimes report an empty MIME type for a valid image (drag/drop,
// unusual file pickers). Only that case falls back to the extension; a real
// non-image MIME type is still rejected even if the name ends in .png.
function isAcceptedFile(next) {
  if (!next) return false;
  if (next.type) return ACCEPTED_TYPES.includes(next.type);
  return /\.(jpe?g|png|webp)$/i.test(next.name || '');
}

function OcrBadge({ status }) {
  const { t } = useTranslation();
  // Anything that is not an explicit OK (including a missing status) must not
  // be presented as a successful recognition.
  const ok = status === 'OK';
  return (
    <span className={`tag ${ok ? 'tag-success' : 'tag-danger'}`}>
      {ok ? t('shipyardAcceptance.ocr.ok') : t('shipyardAcceptance.ocr.failed')}
    </span>
  );
}

// Shared by the upload result panel and the read-only detail modal so the two
// views can never drift apart.
function ParsedFields({ fields }) {
  const { t } = useTranslation();
  return (
    <div className="detail-grid detail-grid-2col">
      {FIELD_KEYS.map((key) => {
        const raw = fields?.[key];
        let value = displayValue(raw);
        if (key === 'urgent' && value !== '—') {
          value = raw === true || raw === 'true'
            ? t('shipyardAcceptance.yes')
            : t('shipyardAcceptance.no');
        }
        return (
          <Fragment key={key}>
            <span className="detail-label">{t(`shipyardAcceptance.fields.${key}`)}</span>
            <span>{value}</span>
          </Fragment>
        );
      })}
    </div>
  );
}

function ParsedItems({ items }) {
  const { t } = useTranslation();
  const columns = ITEM_KEYS.map((key) => ({
    key,
    label: t(`shipyardAcceptance.itemColumns.${key}`),
    mono: ['material_code', 'item_spec', 'storage_location'].includes(key),
    render: (row) => displayValue(row?.[key]),
  }));
  return (
    <DataTable
      columns={columns}
      data={items || []}
      rowKey={(row) => ITEM_KEYS.map((key) => row?.[key] ?? '').join('|')}
      emptyMessage={t('shipyardAcceptance.result.emptyItems')}
      exportable={false}
    />
  );
}

function WarningsList({ warnings, ocrStatus }) {
  const { t } = useTranslation();
  if (!Array.isArray(warnings) || warnings.length === 0) {
    if (ocrStatus === 'FAILED') {
      return (
        <div className="shipyard-notice shipyard-notice-warning" role="status">
          <span>{t('shipyardAcceptance.detail.ocrFailedHint')}</span>
        </div>
      );
    }
    return <p className="settings-note">{t('shipyardAcceptance.result.noWarnings')}</p>;
  }
  return (
    <ul>
      {warnings.map((warning, index) => (
        // The backend warnings are free-text Chinese sentences, not codes.
        <li key={`${index}-${warning}`}>{warning}</li>
      ))}
    </ul>
  );
}

export default function ShipyardAcceptance() {
  const { t } = useTranslation();
  const { warehouseId } = useWarehouse();
  const auth = useAuth();
  const canUpload = UPLOAD_ROLES.includes(auth?.user?.role);

  const fileInputRef = useRef(null);
  // Sequence guards so a late list/detail response cannot land after the
  // warehouse or the selected row has already changed.
  const listRequestRef = useRef(0);
  // Latest warehouse, readable after an upload await. The closure's
  // `warehouseId` is the value captured when the upload started.
  const warehouseIdRef = useRef(warehouseId);

  const [manifests, setManifests] = useState([]);
  const [items, setItems] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState('');
  const [reloadToken, setReloadToken] = useState(0);

  const [file, setFile] = useState(null);
  const [manifestId, setManifestId] = useState('');
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState(null);
  const [uploadResult, setUploadResult] = useState(null);

  const [detailSheetId, setDetailSheetId] = useState(null);
  const [detailState, setDetailState] = useState(null);
  const [imageFailed, setImageFailed] = useState(false);

  // Switching warehouse clears synchronously during render, before the new
  // warehouse's rows can be shown or clicked.
  const [dataWarehouseId, setDataWarehouseId] = useState(warehouseId);
  if (dataWarehouseId !== warehouseId) {
    setDataWarehouseId(warehouseId);
    setManifests([]);
    setItems([]);
    setTotal(0);
    setPage(1);
    setListError('');
    setFile(null);
    setManifestId('');
    setBusy('');
    setNotice(null);
    setUploadResult(null);
    setDetailSheetId(null);
    setDetailState(null);
    setImageFailed(false);
  }

  const describeError = useCallback(async (response) => {
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    const key = data?.error ? ERROR_KEY_BY_CODE[data.error] : null;
    if (key) return t(key);
    if (response?.status === 404) return t('shipyardAcceptance.errors.notFound');
    if (response?.status === 403) return t('shipyardAcceptance.errors.forbidden');
    return t('shipyardAcceptance.errors.generic');
  }, [t]);

  useEffect(() => {
    warehouseIdRef.current = warehouseId;
  }, [warehouseId]);

  // Manifest picker: one page of 200 is plenty for the optional link select.
  // A failure here only leaves the picker empty, it must not block the list.
  useEffect(() => {
    if (!warehouseId) return undefined;
    let cancelled = false;
    Promise.resolve().then(async () => {
      if (cancelled) return;
      try {
        const response = await api.get(
          `/shipyard/inbound/manifests?warehouse_id=${warehouseId}&limit=200`,
        );
        if (cancelled || !response?.ok) return;
        const data = await response.json();
        if (!cancelled) setManifests(data.manifests || []);
      } catch {
        if (!cancelled) setManifests([]);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [warehouseId]);

  useEffect(() => {
    if (!warehouseId) return undefined;
    let cancelled = false;
    const requestId = listRequestRef.current + 1;
    listRequestRef.current = requestId;

    Promise.resolve().then(async () => {
      if (cancelled || listRequestRef.current !== requestId) return;
      setListLoading(true);
      setListError('');
      try {
        const offset = (page - 1) * PAGE_SIZE;
        const response = await api.get(
          '/shipyard/inbound/acceptance-sheets'
          + `?warehouse_id=${warehouseId}&limit=${PAGE_SIZE}&offset=${offset}`,
        );
        if (cancelled || listRequestRef.current !== requestId) return;
        if (!response?.ok) {
          const message = await describeError(response);
          if (cancelled || listRequestRef.current !== requestId) return;
          setItems([]);
          setTotal(0);
          setListError(message);
          return;
        }
        const data = await response.json();
        if (cancelled || listRequestRef.current !== requestId) return;
        setItems(data.sheets || []);
        setTotal(Number.isFinite(data.total) ? data.total : 0);
      } catch {
        if (cancelled || listRequestRef.current !== requestId) return;
        setItems([]);
        setTotal(0);
        setListError(t('shipyardAcceptance.errors.generic'));
      } finally {
        if (!cancelled && listRequestRef.current === requestId) setListLoading(false);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [warehouseId, page, reloadToken, describeError, t]);

  // After a delete/upload changes `total`, the current page may no longer
  // exist. Pull it back to the last page instead of leaving an empty table.
  useEffect(() => {
    if (!warehouseId) return undefined;
    const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
    if (page <= pageCount) return undefined;
    let cancelled = false;
    Promise.resolve().then(() => {
      if (!cancelled) setPage(pageCount);
    });
    return () => {
      cancelled = true;
    };
  }, [warehouseId, total, page]);

  useEffect(() => {
    if (!warehouseId || !detailSheetId) return undefined;
    let cancelled = false;
    Promise.resolve().then(async () => {
      if (cancelled) return;
      try {
        const response = await api.get(
          `/shipyard/inbound/acceptance-sheets/${encodeURIComponent(detailSheetId)}`,
        );
        if (cancelled) return;
        if (!response?.ok) {
          const message = await describeError(response);
          if (cancelled) return;
          setDetailState({ loading: false, sheet: null, error: message });
          return;
        }
        const data = await response.json();
        if (!cancelled) {
          setDetailState({ loading: false, sheet: data.sheet || null, error: '' });
        }
      } catch {
        if (!cancelled) {
          setDetailState({
            loading: false,
            sheet: null,
            error: t('shipyardAcceptance.errors.generic'),
          });
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [warehouseId, detailSheetId, describeError, t]);

  function handleFileChange(event) {
    const next = event.target.files?.[0] || null;
    if (!next) return;
    if (!isAcceptedFile(next)) {
      setFile(null);
      setNotice({
        type: 'error',
        message: t('shipyardAcceptance.errors.unsupportedFileType'),
      });
      event.target.value = '';
      return;
    }
    if (next.size > MAX_FILE_SIZE) {
      setFile(null);
      setNotice({ type: 'error', message: t('shipyardAcceptance.errors.fileTooLarge') });
      event.target.value = '';
      return;
    }
    setFile(next);
    setNotice(null);
  }

  async function uploadSheet() {
    if (busy || !warehouseId || !file) return;
    const startedFor = warehouseId;
    if (!isAcceptedFile(file)) {
      setNotice({
        type: 'error',
        message: t('shipyardAcceptance.errors.unsupportedFileType'),
      });
      return;
    }
    if (file.size > MAX_FILE_SIZE) {
      setNotice({ type: 'error', message: t('shipyardAcceptance.errors.fileTooLarge') });
      return;
    }

    setBusy('upload');
    setNotice(null);
    try {
      const form = new FormData();
      form.append('warehouse_id', String(startedFor));
      form.append('file', file);
      if (manifestId) form.append('manifest_id', manifestId);

      const response = await api.postForm(
        '/shipyard/inbound/acceptance-sheets',
        form,
      );
      // The warehouse may have changed while the upload was in flight; the
      // response belongs to the old warehouse and must not touch the new one.
      if (warehouseIdRef.current !== startedFor) return;
      if (!response?.ok) {
        const message = await describeError(response);
        if (warehouseIdRef.current !== startedFor) return;
        setNotice({ type: 'error', message });
        return;
      }
      const data = await response.json();
      if (warehouseIdRef.current !== startedFor) return;
      setUploadResult(data);
      setNotice({ type: 'success', message: t('shipyardAcceptance.upload.success') });
      setFile(null);
      setManifestId('');
      setPage(1);
      if (fileInputRef.current) fileInputRef.current.value = '';
      setReloadToken((value) => value + 1);
    } catch {
      if (warehouseIdRef.current !== startedFor) return;
      setNotice({ type: 'error', message: t('shipyardAcceptance.errors.generic') });
    } finally {
      if (warehouseIdRef.current === startedFor) setBusy('');
    }
  }

  function openDetail(sheetId) {
    if (!sheetId || !warehouseId) return;
    setImageFailed(false);
    setDetailSheetId(sheetId);
    setDetailState({ loading: true, sheet: null, error: '' });
  }

  function closeDetail() {
    setDetailSheetId(null);
    setDetailState(null);
    setImageFailed(false);
  }

  function manifestLabel(manifestIdValue) {
    if (!manifestIdValue) return '—';
    const manifest = manifests.find((entry) => entry.manifest_id === manifestIdValue);
    if (manifest?.manifest_no) return manifest.manifest_no;
    return <span className="mono">{manifestIdValue}</span>;
  }

  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const columns = [
    {
      key: 'delivery_note_no',
      label: t('shipyardAcceptance.columns.deliveryNoteNo'),
      mono: true,
    },
    { key: 'supplier', label: t('shipyardAcceptance.columns.supplier') },
    {
      key: 'ocr_status',
      label: t('shipyardAcceptance.columns.ocrStatus'),
      render: (row) => <OcrBadge status={row.ocr_status} />,
    },
    {
      key: 'manifest_id',
      label: t('shipyardAcceptance.columns.manifestNo'),
      render: (row) => manifestLabel(row.manifest_id),
    },
    { key: 'item_count', label: t('shipyardAcceptance.columns.itemCount') },
    { key: 'uploaded_by', label: t('shipyardAcceptance.columns.uploadedBy') },
    {
      key: 'created_at',
      label: t('shipyardAcceptance.columns.createdAt'),
      mono: true,
      render: (row) => formatDateTime(row.created_at),
    },
  ];

  const resultSheet = uploadResult?.sheet || null;
  const detailSheet = detailState?.sheet || null;
  const imageSrc = detailSheet?.sheet_id
    ? `/api/shipyard/inbound/acceptance-sheets/${encodeURIComponent(detailSheet.sheet_id)}/file`
    : '';

  return (
    <div className="shipyard-page">
      <PageHeader title={t('shipyardAcceptance.title')}>
        {warehouseId && (
          <button
            className="btn"
            onClick={() => setReloadToken((value) => value + 1)}
            disabled={listLoading}
          >
            {t('shipyardAcceptance.refresh')}
          </button>
        )}
      </PageHeader>

      {!warehouseId && (
        <div className="shipyard-notice shipyard-notice-warning" role="status">
          <span>{t('shipyardAcceptance.warehouseRequired')}</span>
        </div>
      )}

      {notice && (
        <div className={`shipyard-notice shipyard-notice-${notice.type}`} role="status">
          <span>{notice.message}</span>
          <button className="btn btn-sm" onClick={() => setNotice(null)}>
            {t('common.close')}
          </button>
        </div>
      )}

      {canUpload && warehouseId && (
        <section className="settings-section">
          <div className="shipyard-section-heading">
            <div>
              <h3>{t('shipyardAcceptance.upload.title')}</h3>
              <p className="settings-note">{t('shipyardAcceptance.upload.note')}</p>
            </div>
          </div>

          <div className="shipyard-actions">
            <label>
              <span>{t('shipyardAcceptance.upload.file')}</span>
              <input
                ref={fileInputRef}
                className="input"
                type="file"
                accept="image/jpeg,image/png,image/webp"
                aria-label={t('shipyardAcceptance.upload.file')}
                onChange={handleFileChange}
              />
            </label>
            <label>
              <span>{t('shipyardAcceptance.upload.manifest')}</span>
              <select
                className="input"
                value={manifestId}
                aria-label={t('shipyardAcceptance.upload.manifest')}
                onChange={(event) => setManifestId(event.target.value)}
              >
                <option value="">{t('shipyardAcceptance.upload.autoMatch')}</option>
                {manifests.map((manifest) => (
                  <option key={manifest.manifest_id} value={manifest.manifest_id}>
                    {manifest.manifest_no || manifest.manifest_id}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <p className="settings-note">{t('shipyardAcceptance.upload.fileHint')}</p>
          {file && (
            <p className="settings-note">
              {t('shipyardAcceptance.upload.selected', { name: file.name })}
            </p>
          )}
          <button
            className="btn btn-primary"
            onClick={uploadSheet}
            disabled={!file || !!busy}
          >
            {busy === 'upload'
              ? t('shipyardAcceptance.upload.submitting')
              : t('shipyardAcceptance.upload.submit')}
          </button>
        </section>
      )}

      {uploadResult && resultSheet && (
        <section className="settings-section">
          <div className="shipyard-section-heading">
            <div>
              <h3>{t('shipyardAcceptance.result.title')}</h3>
            </div>
          </div>

          <div className="detail-grid detail-grid-2col">
            <span className="detail-label">{t('shipyardAcceptance.detail.ocrStatus')}</span>
            <span><OcrBadge status={resultSheet.ocr_status} /></span>
            <span className="detail-label">
              {t('shipyardAcceptance.detail.matchedManifest')}
            </span>
            <span className="mono">
              {uploadResult.matched_manifest
                ? (uploadResult.matched_manifest.manifest_no
                  || uploadResult.matched_manifest.manifest_id
                  || '—')
                : t('shipyardAcceptance.result.unmatched')}
            </span>
          </div>

          <h4>{t('shipyardAcceptance.result.fields')}</h4>
          <ParsedFields fields={resultSheet.parsed?.fields} />

          <h4>{t('shipyardAcceptance.result.items')}</h4>
          <ParsedItems items={resultSheet.parsed?.items} />

          <h4>{t('shipyardAcceptance.result.warnings')}</h4>
          <WarningsList
            warnings={uploadResult.warnings?.length
              ? uploadResult.warnings
              : resultSheet.parsed?.warnings}
            ocrStatus={resultSheet.ocr_status}
          />
        </section>
      )}

      {warehouseId && (
      <section className="settings-section">
        <div className="shipyard-section-heading">
          <div>
            <h3>{t('shipyardAcceptance.list.title')}</h3>
            <p className="settings-note">{t('shipyardAcceptance.list.note')}</p>
          </div>
        </div>

        {listError && (
          <div role="alert" className="form-error">
            {listError}
          </div>
        )}

        {!listError && listLoading && (
          <div style={{ padding: 12, fontSize: 13, opacity: 0.6 }}>
            {t('common.loading')}
          </div>
        )}

        {!listError && !listLoading && (
          <DataTable
            rowKey="sheet_id"
            columns={columns}
            data={items}
            pagination={{ page, pages, total }}
            onPageChange={setPage}
            onRowClick={(row) => openDetail(row.sheet_id)}
            emptyMessage={t('shipyardAcceptance.list.empty')}
            exportable={false}
          />
        )}
      </section>
      )}

      {detailState && (
        <Modal
          title={t('shipyardAcceptance.detail.title', {
            deliveryNoteNo: detailSheet?.delivery_note_no || '—',
          })}
          onClose={closeDetail}
          size="wide"
        >
          {detailState.loading && <div>{t('common.loading')}</div>}
          {!detailState.loading && detailState.error && (
            <div role="alert" className="form-error">
              {detailState.error}
            </div>
          )}
          {!detailState.loading && !detailState.error && detailSheet && (
            <>
              <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
                <div style={{ flex: '1 1 320px', minWidth: 280 }}>
                  <h3>{t('shipyardAcceptance.detail.image')}</h3>
                  {imageFailed ? (
                    <div className="shipyard-notice shipyard-notice-warning" role="status">
                      <span>{t('shipyardAcceptance.detail.imageFailed')}</span>
                    </div>
                  ) : (
                    <img
                      src={imageSrc}
                      alt={t('shipyardAcceptance.detail.image')}
                      onError={() => setImageFailed(true)}
                      style={{ maxWidth: '100%', borderRadius: 8 }}
                    />
                  )}
                </div>
                <div style={{ flex: '1 1 360px', minWidth: 300 }}>
                  <h3>{t('shipyardAcceptance.detail.fields')}</h3>
                  <div className="detail-grid detail-grid-2col">
                    <span className="detail-label">
                      {t('shipyardAcceptance.detail.ocrStatus')}
                    </span>
                    <span><OcrBadge status={detailSheet.ocr_status} /></span>
                    <span className="detail-label">
                      {t('shipyardAcceptance.detail.matchedManifest')}
                    </span>
                    <span className="mono">
                      {manifestLabel(detailSheet.manifest_id)}
                    </span>
                  </div>
                  <ParsedFields fields={detailSheet.parsed?.fields} />
                </div>
              </div>

              <h3>{t('shipyardAcceptance.detail.items')}</h3>
              <ParsedItems items={detailSheet.parsed?.items} />

              <h3>{t('shipyardAcceptance.detail.warnings')}</h3>
              <WarningsList
                warnings={detailSheet.parsed?.warnings}
                ocrStatus={detailSheet.ocr_status}
              />
            </>
          )}
        </Modal>
      )}
    </div>
  );
}

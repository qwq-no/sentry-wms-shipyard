import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import DataTable from '../components/DataTable.jsx';
import Modal from '../components/Modal.jsx';
import PageHeader from '../components/PageHeader.jsx';
import { formatQuantity } from '../utils/shipyardDisplay.js';
import { useWarehouse } from '../warehouse.jsx';

const PAGE_LIMIT = 50;
const IMPORT_ROLES = ['ADMIN', 'SHIPYARD_MANAGER'];

// Error codes returned by the prewarehouse routes/parser. Unknown codes fall
// back to the backend message (when present) or a finite local fallback.
const IMPORT_ERROR_KEY_BY_CODE = {
  role_forbidden: 'forbiddenImport',
  unsupported_file_type: 'unsupportedFileType',
  unsupported_media_type: 'unsupportedMediaType',
  file_required: 'fileRequired',
  file_too_large: 'fileTooLarge',
  empty_file: 'emptyFile',
  duplicate_prewarehouse_import: 'duplicateImport',
  prewarehouse_pallet_conflict: 'palletConflict',
  prewarehouse_import_rejected: 'importRejected',
  prewarehouse_sheet_not_found: 'sheetNotFound',
  prewarehouse_sheet_not_visible: 'sheetNotVisible',
  prewarehouse_sheet_too_large: 'sheetTooLarge',
  prewarehouse_no_business_rows: 'noBusinessRows',
};

function formatDateTime(value) {
  if (!value) return '—';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  const pad = (number) => String(number).padStart(2, '0');
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} `
    + `${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
}

function textOrDash(value) {
  if (value === null || value === undefined || value === '') return '—';
  return String(value);
}

function importErrorMessage(data, status, t) {
  const mapped = IMPORT_ERROR_KEY_BY_CODE[data?.error];
  if (mapped) return t(`shipyardPrewarehouse.errors.${mapped}`);
  if (status === 403) return t('shipyardPrewarehouse.errors.forbiddenImport');
  if (typeof data?.message === 'string' && data.message.trim()) return data.message;
  return t('shipyardPrewarehouse.errors.importFailed');
}

function DetailField({ label, value, mono = false }) {
  return (
    <div className="prewarehouse-detail-field">
      <span className="detail-label">{label}</span>
      <span className={`prewarehouse-detail-value${mono ? ' mono' : ''}`}>{value}</span>
    </div>
  );
}

export default function ShipyardPrewarehouse() {
  const { t } = useTranslation();
  const { warehouseId } = useWarehouse();

  if (!warehouseId) {
    return (
      <div className="shipyard-page prewarehouse-page" data-testid="prewarehouse-page">
        <PageHeader title={t('shipyardPrewarehouse.title')} />
        <div className="shipyard-notice shipyard-notice-warning" role="status">
          <span>{t('shipyardPrewarehouse.warehouseRequired')}</span>
        </div>
      </div>
    );
  }

  return <PrewarehouseContent key={warehouseId} warehouseId={warehouseId} />;
}

function PrewarehouseContent({ warehouseId }) {
  const { t } = useTranslation();
  const auth = useAuth();
  const canImport = IMPORT_ROLES.includes(auth?.user?.role);

  const [groups, setGroups] = useState([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [filterInput, setFilterInput] = useState('');
  const [locationFilter, setLocationFilter] = useState('');
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState('');
  const [reloadTick, setReloadTick] = useState(0);

  const [detailState, setDetailState] = useState(null);
  const detailRequestRef = useRef(0);

  const [notice, setNotice] = useState(null);

  const [importOpen, setImportOpen] = useState(false);
  const [importFile, setImportFile] = useState(null);
  const [importSheet, setImportSheet] = useState('');
  const [importCandidates, setImportCandidates] = useState([]);
  const [importError, setImportError] = useState(null);
  const [importBusy, setImportBusy] = useState(false);

  const loadList = useCallback(async (isCancelled = () => false) => {
    const params = new URLSearchParams({
      warehouse_id: String(warehouseId),
      limit: String(PAGE_LIMIT),
      offset: String(offset),
    });
    if (locationFilter) params.set('actual_storage_location', locationFilter);
    try {
      const response = await api.get(
        `/shipyard/prewarehouse/pallet-groups?${params.toString()}`,
      );
      if (isCancelled()) return;
      if (!response.ok) {
        setListError(t('shipyardPrewarehouse.list.loadError'));
        return;
      }
      const data = await response.json();
      if (isCancelled()) return;
      setGroups(Array.isArray(data.pallet_groups) ? data.pallet_groups : []);
      setTotal(Number.isFinite(Number(data.total)) ? Number(data.total) : 0);
      setListError('');
    } catch {
      if (!isCancelled()) {
        setListError(t('shipyardPrewarehouse.list.loadError'));
      }
    }
  }, [locationFilter, offset, t, warehouseId]);

  useEffect(() => {
    let cancelled = false;
    Promise.resolve().then(() => {
      if (cancelled) return;
      setListLoading(true);
      loadList(() => cancelled).finally(() => {
        if (!cancelled) setListLoading(false);
      });
    });
    return () => {
      cancelled = true;
    };
  }, [loadList, reloadTick]);

  async function openDetail(groupId) {
    const requestId = detailRequestRef.current + 1;
    detailRequestRef.current = requestId;
    setDetailState({ groupId, loading: true, data: null, error: '' });
    try {
      const response = await api.get(
        `/shipyard/prewarehouse/pallet-groups/${groupId}`,
      );
      const data = await response.json().catch(() => null);
      if (detailRequestRef.current !== requestId) return;
      if (!response.ok || !data) {
        setDetailState({
          groupId,
          loading: false,
          data: null,
          error: t('shipyardPrewarehouse.detail.loadError'),
        });
        return;
      }
      setDetailState({ groupId, loading: false, data, error: '' });
    } catch {
      if (detailRequestRef.current === requestId) {
        setDetailState({
          groupId,
          loading: false,
          data: null,
          error: t('shipyardPrewarehouse.detail.loadError'),
        });
      }
    }
  }

  function closeDetail() {
    detailRequestRef.current += 1;
    setDetailState(null);
  }

  function applyFilter(event) {
    event.preventDefault();
    setOffset(0);
    setLocationFilter(filterInput.trim());
    setReloadTick((value) => value + 1);
  }

  function clearFilter() {
    setFilterInput('');
    setOffset(0);
    setLocationFilter('');
    setReloadTick((value) => value + 1);
  }

  function openImport() {
    if (!canImport) return;
    setNotice(null);
    setImportOpen(true);
  }

  function closeImport() {
    if (importBusy) return;
    setImportOpen(false);
  }

  function acceptImportFile(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.xlsx')) {
      setImportError({
        message: t('shipyardPrewarehouse.errors.unsupportedFileType'),
        diagnostics: [],
      });
      event.target.value = '';
      return;
    }
    setImportFile(file);
    setImportSheet('');
    setImportCandidates([]);
    setImportError(null);
  }

  async function submitImport(event) {
    event.preventDefault();
    if (importBusy) return;
    if (!importFile) {
      setImportError({
        message: t('shipyardPrewarehouse.errors.fileRequired'),
        diagnostics: [],
      });
      return;
    }
    if (importCandidates.length > 0 && !importSheet) {
      setImportError({
        message: t('shipyardPrewarehouse.import.sheetRequired'),
        diagnostics: [],
      });
      return;
    }

    setImportBusy(true);
    setNotice(null);
    setImportError(null);
    try {
      const form = new FormData();
      form.append('warehouse_id', String(warehouseId));
      form.append('file', importFile);
      if (importSheet) form.append('sheet_name', importSheet);
      const response = await api.postForm(
        '/shipyard/prewarehouse/imports',
        form,
      );
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (data?.error === 'prewarehouse_sheet_selection_required') {
          setImportCandidates(
            Array.isArray(data.candidate_sheets) ? data.candidate_sheets : [],
          );
          setImportSheet('');
          setImportError({
            message: t('shipyardPrewarehouse.import.sheetSelectionRequired'),
            diagnostics: [],
          });
          return;
        }
        setImportCandidates([]);
        setImportSheet('');
        setImportError({
          message: importErrorMessage(data, response.status, t),
          diagnostics: Array.isArray(data?.diagnostics) ? data.diagnostics : [],
        });
        return;
      }

      const skipped = data?.skipped_no_pallet || {};
      setImportOpen(false);
      setImportFile(null);
      setImportSheet('');
      setImportCandidates([]);
      setImportError(null);
      setNotice({
        groups: Number(data?.pallet_group_count) || 0,
        items: Number(data?.item_count) || 0,
        skipped: {
          count: Number(skipped.count) || 0,
          rows: Array.isArray(skipped.rows) ? skipped.rows : [],
        },
      });
      setReloadTick((value) => value + 1);
    } catch {
      setImportError({
        message: t('shipyardPrewarehouse.errors.importFailed'),
        diagnostics: [],
      });
    } finally {
      setImportBusy(false);
    }
  }

  const pageCount = Math.max(1, Math.ceil(total / PAGE_LIMIT));
  const currentPage = Math.floor(offset / PAGE_LIMIT) + 1;
  const emptyMessage = locationFilter
    ? t('shipyardPrewarehouse.list.emptyFiltered')
    : (canImport
      ? t('shipyardPrewarehouse.list.empty')
      : t('shipyardPrewarehouse.list.emptyReadonly'));

  const columns = [
    {
      key: 'ship_no',
      label: t('shipyardPrewarehouse.list.columns.shipNo'),
      mono: true,
      render: (row) => textOrDash(row.ship_no),
    },
    {
      key: 'pallet_no',
      label: t('shipyardPrewarehouse.list.columns.palletNo'),
      mono: true,
      render: (row) => textOrDash(row.pallet_no),
    },
    {
      key: 'actual_storage_location',
      label: t('shipyardPrewarehouse.list.columns.actualLocation'),
      render: (row) => (
        <span className={row.actual_storage_location ? 'prewarehouse-location' : 'prewarehouse-muted'}>
          {row.actual_storage_location || t('shipyardPrewarehouse.list.notReceived')}
        </span>
      ),
    },
    {
      key: 'item_count',
      label: t('shipyardPrewarehouse.list.columns.itemCount'),
      render: (row) => row.item_count ?? '—',
    },
    {
      key: 'listed_actual',
      label: t('shipyardPrewarehouse.list.columns.listedActual'),
      render: (row) => (
        <div className="prewarehouse-quantity-pair">
          <span>
            <span className="prewarehouse-quantity-label">
              {t('shipyardPrewarehouse.list.listedLabel')}
            </span>
            {' '}
            <span className="mono">{formatQuantity(row.listed_quantity_total)}</span>
          </span>
          <span>
            <span className="prewarehouse-quantity-label">
              {t('shipyardPrewarehouse.list.actualLabel')}
            </span>
            {' '}
            <span className="mono">{formatQuantity(row.actual_quantity_total)}</span>
          </span>
        </div>
      ),
    },
    {
      key: 'difference_inventory',
      label: t('shipyardPrewarehouse.list.columns.differenceInventory'),
      render: (row) => (
        <div className="prewarehouse-quantity-pair">
          <span>
            <span className="prewarehouse-quantity-label">
              {t('shipyardPrewarehouse.list.differenceLabel')}
            </span>
            {' '}
            <span className="mono">{formatQuantity(row.difference_quantity_total)}</span>
          </span>
          <span>
            <span className="prewarehouse-quantity-label">
              {t('shipyardPrewarehouse.list.inventoryLabel')}
            </span>
            {' '}
            <span className="mono">{formatQuantity(row.inventory_quantity_total)}</span>
          </span>
        </div>
      ),
    },
    {
      key: 'actions',
      label: t('shipyardPrewarehouse.list.columns.actions'),
      render: (row) => (
        <button
          type="button"
          className="btn btn-sm"
          onClick={(event) => {
            event.stopPropagation();
            openDetail(row.group_id);
          }}
        >
          {t('shipyardPrewarehouse.actions.viewDetail')}
        </button>
      ),
    },
  ];

  const detail = detailState?.data;
  const group = detail?.pallet_group;
  const receipt = detail?.receipt || null;
  const source = group?.source_import || {};
  const items = Array.isArray(detail?.items) ? detail.items : [];

  return (
    <div className="shipyard-page prewarehouse-page" data-testid="prewarehouse-page">
      <PageHeader title={t('shipyardPrewarehouse.title')}>
        <button
          type="button"
          className="btn"
          onClick={() => setReloadTick((value) => value + 1)}
          disabled={listLoading}
        >
          {listLoading ? t('common.loading') : t('shipyardPrewarehouse.refresh')}
        </button>
        {canImport && (
          <button type="button" className="btn btn-primary" onClick={openImport}>
            {t('shipyardPrewarehouse.actions.import')}
          </button>
        )}
      </PageHeader>

      {notice && (
        <div
          className="shipyard-notice shipyard-notice-success prewarehouse-import-notice"
          role="status"
          data-testid="prewarehouse-import-notice"
        >
          <div className="prewarehouse-notice-body">
            <div className="prewarehouse-notice-head">
              <span>
                {t('shipyardPrewarehouse.notice.success', {
                  groups: notice.groups,
                  items: notice.items,
                  skipped: notice.skipped.count,
                })}
              </span>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setNotice(null)}
              >
                {t('common.close')}
              </button>
            </div>
            {notice.skipped.count > 0 && (
              <div className="prewarehouse-skipped">
                <strong>
                  {t('shipyardPrewarehouse.notice.skippedTitle', {
                    count: notice.skipped.count,
                  })}
                </strong>
                <ul>
                  {notice.skipped.rows.map((row, index) => {
                    const reason = row.reason === 'NO_PALLET'
                      ? t('shipyardPrewarehouse.notice.skippedReasonNoPallet')
                      : textOrDash(row.reason);
                    return (
                      <li key={`${row.row_no ?? 'row'}-${index}`}>
                        {t('shipyardPrewarehouse.notice.skippedRow', {
                          row: textOrDash(row.row_no),
                          shipNo: textOrDash(row.ship_no),
                          drawingNo: textOrDash(row.drawing_no),
                          itemName: textOrDash(row.item_name),
                          quantity: formatQuantity(row.listed_quantity),
                          reason,
                        })}
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
          </div>
        </div>
      )}

      {listError && (
        <div className="shipyard-notice shipyard-notice-error" role="alert">
          <span>{listError}</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setReloadTick((value) => value + 1)}
          >
            {t('common.retry')}
          </button>
        </div>
      )}

      <section className="settings-section">
        <div className="shipyard-section-heading">
          <div>
            <h3>{t('shipyardPrewarehouse.list.title')}</h3>
            <p className="settings-note">{t('shipyardPrewarehouse.list.note')}</p>
          </div>
        </div>

        <form
          className="prewarehouse-filter"
          role="search"
          onSubmit={applyFilter}
        >
          <label htmlFor="prewarehouse-actual-location-filter">
            <span>{t('shipyardPrewarehouse.filters.location')}</span>
            <input
              id="prewarehouse-actual-location-filter"
              className="form-input"
              value={filterInput}
              onChange={(event) => setFilterInput(event.target.value)}
              placeholder={t('shipyardPrewarehouse.filters.locationPlaceholder')}
            />
          </label>
          <button type="submit" className="btn btn-primary">
            {t('shipyardPrewarehouse.filters.apply')}
          </button>
          <button
            type="button"
            className="btn"
            onClick={clearFilter}
            disabled={!filterInput && !locationFilter}
          >
            {t('shipyardPrewarehouse.filters.clear')}
          </button>
        </form>

        <DataTable
          columns={columns}
          data={groups}
          rowKey="group_id"
          onRowClick={(row) => openDetail(row.group_id)}
          emptyMessage={listLoading
            ? t('shipyardPrewarehouse.list.loading')
            : emptyMessage}
          pagination={total > 0
            ? { page: currentPage, pages: pageCount, total }
            : null}
          onPageChange={(page) => setOffset((page - 1) * PAGE_LIMIT)}
          exportable={false}
        />
      </section>

      {detailState && (
        <Modal
          title={t('shipyardPrewarehouse.detail.title')}
          onClose={closeDetail}
          size="wide"
          footer={(
            <button type="button" className="btn" onClick={closeDetail}>
              {t('common.close')}
            </button>
          )}
        >
          <div data-testid="prewarehouse-detail">
            {detailState.loading && (
              <div className="prewarehouse-empty" role="status">
                {t('shipyardPrewarehouse.detail.loading')}
              </div>
            )}
            {detailState.error && (
              <div className="prewarehouse-empty prewarehouse-detail-error" role="alert">
                <span>{detailState.error}</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => openDetail(detailState.groupId)}
                >
                  {t('common.retry')}
                </button>
              </div>
            )}
            {group && (
              <>
                <section className="prewarehouse-detail-section">
                  <h3>{t('shipyardPrewarehouse.detail.summary')}</h3>
                  <div className="prewarehouse-detail-grid">
                    <DetailField
                      label={t('shipyardPrewarehouse.detail.fields.shipNo')}
                      value={textOrDash(group.ship_no)}
                    />
                    <DetailField
                      label={t('shipyardPrewarehouse.detail.fields.palletNo')}
                      value={textOrDash(group.pallet_no)}
                    />
                    <DetailField
                      label={t('shipyardPrewarehouse.detail.fields.actualLocation')}
                      value={group.actual_storage_location
                        || t('shipyardPrewarehouse.list.notReceived')}
                    />
                    <DetailField
                      label={t('shipyardPrewarehouse.detail.fields.itemCount')}
                      value={group.item_count ?? '—'}
                    />
                    <DetailField
                      label={t('shipyardPrewarehouse.detail.fields.listedTotal')}
                      value={formatQuantity(group.listed_quantity_total)}
                    />
                    <DetailField
                      label={t('shipyardPrewarehouse.detail.fields.actualTotal')}
                      value={formatQuantity(group.actual_quantity_total)}
                    />
                    <DetailField
                      label={t('shipyardPrewarehouse.detail.fields.differenceTotal')}
                      value={formatQuantity(group.difference_quantity_total)}
                    />
                    <DetailField
                      label={t('shipyardPrewarehouse.detail.fields.inventoryTotal')}
                      value={formatQuantity(group.inventory_quantity_total)}
                    />
                  </div>
                </section>

                <section className="prewarehouse-detail-section">
                  <h3>{t('shipyardPrewarehouse.detail.receiptTitle')}</h3>
                  {receipt ? (
                    <div className="prewarehouse-detail-grid">
                      <DetailField
                        label={t('shipyardPrewarehouse.detail.fields.receivedBy')}
                        value={textOrDash(receipt.received_by)}
                      />
                      <DetailField
                        label={t('shipyardPrewarehouse.detail.fields.receivedAt')}
                        value={formatDateTime(receipt.received_at)}
                      />
                      <DetailField
                        label={t('shipyardPrewarehouse.detail.fields.actualLocation')}
                        value={textOrDash(receipt.actual_storage_location)}
                      />
                      <DetailField
                        label={t('shipyardPrewarehouse.detail.fields.note')}
                        value={textOrDash(receipt.note)}
                      />
                    </div>
                  ) : (
                    <div className="prewarehouse-muted" data-testid="prewarehouse-not-received">
                      {t('shipyardPrewarehouse.detail.receiptEmpty')}
                    </div>
                  )}
                </section>

                <section className="prewarehouse-detail-section">
                  <h3>{t('shipyardPrewarehouse.detail.itemsTitle')}</h3>
                  {items.length === 0 ? (
                    <div className="prewarehouse-muted">
                      {t('shipyardPrewarehouse.detail.itemsEmpty')}
                    </div>
                  ) : (
                    <div className="shipyard-table-wrap">
                      <table
                        className="prewarehouse-items-table"
                        data-testid="prewarehouse-items-table"
                      >
                        <thead>
                          <tr>
                            <th>{t('shipyardPrewarehouse.detail.columns.drawingNo')}</th>
                            <th>{t('shipyardPrewarehouse.detail.columns.itemName')}</th>
                            <th>{t('shipyardPrewarehouse.detail.columns.unit')}</th>
                            <th className="prewarehouse-num">
                              {t('shipyardPrewarehouse.detail.columns.listedQuantity')}
                            </th>
                            <th className="prewarehouse-num">
                              {t('shipyardPrewarehouse.detail.columns.actualQuantity')}
                            </th>
                            <th className="prewarehouse-num">
                              {t('shipyardPrewarehouse.detail.columns.differenceQuantity')}
                            </th>
                            <th className="prewarehouse-num">
                              {t('shipyardPrewarehouse.detail.columns.inventoryQuantity')}
                            </th>
                            <th>{t('shipyardPrewarehouse.detail.columns.sourceRowNo')}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {items.map((item) => (
                            <tr key={item.item_id}>
                              <td className="mono">{textOrDash(item.drawing_no)}</td>
                              <td>{textOrDash(item.item_name)}</td>
                              <td>{textOrDash(item.unit)}</td>
                              <td className="mono prewarehouse-num">
                                {formatQuantity(item.listed_quantity)}
                              </td>
                              <td className="mono prewarehouse-num">
                                {formatQuantity(item.actual_quantity)}
                              </td>
                              <td className="mono prewarehouse-num">
                                {formatQuantity(item.difference_quantity)}
                              </td>
                              <td className="mono prewarehouse-num">
                                {formatQuantity(item.inventory_quantity)}
                              </td>
                              <td>{textOrDash(item.source_row_no)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>

                <section className="prewarehouse-detail-section">
                  <h3>{t('shipyardPrewarehouse.detail.sourceTitle')}</h3>
                  <div className="prewarehouse-detail-grid prewarehouse-source-grid">
                    <DetailField
                      label={t('shipyardPrewarehouse.detail.fields.fileName')}
                      value={textOrDash(source.file_name)}
                    />
                    <DetailField
                      label={t('shipyardPrewarehouse.detail.fields.sheetName')}
                      value={textOrDash(source.sheet_name)}
                    />
                    <DetailField
                      label={t('shipyardPrewarehouse.detail.fields.headerRowNo')}
                      value={textOrDash(source.header_row_no)}
                    />
                    <DetailField
                      label={t('shipyardPrewarehouse.detail.fields.acceptedRowCount')}
                      value={textOrDash(source.accepted_row_count)}
                    />
                    <DetailField
                      label={t('shipyardPrewarehouse.detail.fields.skippedNoPalletCount')}
                      value={textOrDash(source.skipped_no_pallet_count)}
                    />
                    <DetailField
                      label={t('shipyardPrewarehouse.detail.fields.importedBy')}
                      value={textOrDash(source.imported_by)}
                    />
                    <DetailField
                      label={t('shipyardPrewarehouse.detail.fields.importedAt')}
                      value={formatDateTime(source.imported_at)}
                    />
                  </div>
                </section>
              </>
            )}
          </div>
        </Modal>
      )}

      {importOpen && (
        <Modal
          title={t('shipyardPrewarehouse.import.title')}
          onClose={closeImport}
          disableClose={importBusy}
          footer={(
            <>
              <button
                type="button"
                className="btn"
                onClick={closeImport}
                disabled={importBusy}
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                form="prewarehouse-import-form"
                className="btn btn-primary"
                disabled={!importFile || importBusy}
              >
                {importBusy
                  ? t('shipyardPrewarehouse.import.submitting')
                  : (importCandidates.length > 0
                    ? t('shipyardPrewarehouse.import.sheetResubmit')
                    : t('shipyardPrewarehouse.import.submit'))}
              </button>
            </>
          )}
        >
          <form
            id="prewarehouse-import-form"
            className="prewarehouse-import-form"
            onSubmit={submitImport}
          >
            <p className="settings-note">{t('shipyardPrewarehouse.import.note')}</p>
            <div className="form-group">
              <label htmlFor="prewarehouse-import-file">
                {t('shipyardPrewarehouse.import.file')}
              </label>
              <input
                id="prewarehouse-import-file"
                type="file"
                accept=".xlsx"
                onChange={acceptImportFile}
                disabled={importBusy}
              />
              <div className="prewarehouse-selected-file" data-testid="prewarehouse-import-file-name">
                {importFile
                  ? importFile.name
                  : t('shipyardPrewarehouse.import.noFile')}
              </div>
              <p className="settings-note prewarehouse-file-hint">
                {t('shipyardPrewarehouse.import.fileHint')}
              </p>
            </div>

            {importCandidates.length > 0 && (
              <div className="form-group">
                <label htmlFor="prewarehouse-import-sheet">
                  {t('shipyardPrewarehouse.import.sheetLabel')}
                </label>
                <select
                  id="prewarehouse-import-sheet"
                  className="form-select"
                  value={importSheet}
                  onChange={(event) => {
                    setImportSheet(event.target.value);
                    setImportError(null);
                  }}
                  disabled={importBusy}
                >
                  <option value="">{t('shipyardPrewarehouse.import.sheetPlaceholder')}</option>
                  {importCandidates.map((name) => (
                    <option key={name} value={name}>{name}</option>
                  ))}
                </select>
                <p className="settings-note prewarehouse-file-hint">
                  {t('shipyardPrewarehouse.import.sheetHint')}
                </p>
              </div>
            )}

            {importError && (
              <div
                className="prewarehouse-import-error"
                role="alert"
                data-testid="prewarehouse-import-error"
              >
                <div className="form-error">{importError.message}</div>
                {importError.diagnostics.length > 0 && (
                  <div className="prewarehouse-diagnostics">
                    <strong>
                      {t('shipyardPrewarehouse.import.diagnosticsTitle', {
                        count: importError.diagnostics.length,
                      })}
                    </strong>
                    <ul>
                      {importError.diagnostics.map((diagnostic, index) => (
                        <li key={`${diagnostic.code || 'diagnostic'}-${index}`}>
                          {diagnostic.row_no !== null
                            && diagnostic.row_no !== undefined
                            && (
                              <span>
                                {t('shipyardPrewarehouse.import.diagnosticsRow', {
                                  row: diagnostic.row_no,
                                })}
                                {' '}
                              </span>
                            )}
                          {diagnostic.sheet_name && (
                            <span>
                              {t('shipyardPrewarehouse.import.diagnosticsSheet', {
                                sheet: diagnostic.sheet_name,
                              })}
                              {' '}
                            </span>
                          )}
                          <span>
                            {diagnostic.message
                              || diagnostic.code
                              || t('shipyardPrewarehouse.import.diagnosticsUnknown')}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </form>
        </Modal>
      )}
    </div>
  );
}

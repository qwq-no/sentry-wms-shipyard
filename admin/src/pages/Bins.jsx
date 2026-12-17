import { useState, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { api } from '../api.js';
import { useWarehouse } from '../warehouse.jsx';
import DataTable from '../components/DataTable.jsx';
import PageHeader from '../components/PageHeader.jsx';
import Modal from '../components/Modal.jsx';
import { formatQuantity, ticketStatusLabel } from '../utils/shipyardDisplay.js';

const BIN_TYPES = [
  { value: 'Staging', labelKey: 'bins.type.staging' },
  { value: 'PickableStaging', labelKey: 'bins.type.pickableStaging' },
  { value: 'Pickable', labelKey: 'bins.type.pickable' },
];

function mapBinsById(payload) {
  const rows = Array.isArray(payload?.bins) ? payload.bins : [];
  return Object.fromEntries(rows.map((row) => [row.bin_id, row]));
}

export default function Bins() {
  const { t } = useTranslation();
  const { warehouseId } = useWarehouse();
  const [searchParams] = useSearchParams();
  const [search, setSearch] = useState(searchParams.get('q') || '');
  const [bins, setBins] = useState([]);
  const [pagination, setPagination] = useState(null);
  const [page, setPage] = useState(1);
  const [zones, setZones] = useState([]);
  const [occupancy, setOccupancy] = useState({});
  const [occupancyLoading, setOccupancyLoading] = useState(true);
  const [occupancyError, setOccupancyError] = useState('');
  const [occupancyNonce, setOccupancyNonce] = useState(0);
  const [selected, setSelected] = useState(null);
  const [detailState, setDetailState] = useState(null);
  const [showCreate, setShowCreate] = useState(false);
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState({});
  const [error, setError] = useState('');
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [exporting, setExporting] = useState(false);
  const detailRequestRef = useRef(0);

  // Switching warehouse clears the previous warehouse's occupancy, selection
  // and detail before this render commits. The effects below then fetch the
  // new warehouse, so a late response from the old one can never be shown.
  const [dataWarehouseId, setDataWarehouseId] = useState(warehouseId);
  if (dataWarehouseId !== warehouseId) {
    setDataWarehouseId(warehouseId);
    setBins([]);
    setPagination(null);
    setPage(1);
    setZones([]);
    setOccupancy({});
    setOccupancyLoading(true);
    setOccupancyError('');
    setSelected(null);
    setDetailState(null);
    setShowCreate(false);
    setEditing(false);
    setDeleteTarget(null);
    setError('');
  }

  useEffect(() => {
    if (warehouseId) { loadBins(); loadZones(); }
  }, [warehouseId, search, page]); // eslint-disable-line react-hooks/exhaustive-deps

  // B94 occupancy is loaded independently from the admin bin list. If it is
  // forbidden or fails, the list remains usable and the occupancy cells show
  // "—" with a local retry; the legacy SKU inventory is never used as fallback.
  useEffect(() => {
    if (!warehouseId) return undefined;
    let cancelled = false;
    Promise.resolve().then(async () => {
      if (cancelled) return;
      setOccupancyLoading(true);
      setOccupancyError('');
      try {
        const res = await api.get(
          `/shipyard/inventory/bins?warehouse_id=${warehouseId}&include_inactive=true`,
        );
        if (cancelled) return;
        if (!res?.ok) {
          setOccupancy({});
          setOccupancyError(
            res?.status === 403
              ? t('bins.occupancy.forbidden')
              : t('bins.occupancy.loadFailed'),
          );
          return;
        }
        const data = await res.json();
        if (cancelled) return;
        setOccupancy(mapBinsById(data));
      } catch {
        if (cancelled) return;
        setOccupancy({});
        setOccupancyError(t('bins.occupancy.loadFailed'));
      } finally {
        if (!cancelled) setOccupancyLoading(false);
      }
    });
    return () => { cancelled = true; };
  }, [warehouseId, occupancyNonce, t]);

  async function loadBins() {
    const params = new URLSearchParams({ warehouse_id: String(warehouseId), page, per_page: 50 });
    if (search) params.set('q', search);
    const res = await api.get(`/admin/bins?${params}`);
    if (res?.ok) {
      const data = await res.json();
      setBins(data.bins || []);
      setPagination({ page: data.page, pages: data.pages, total: data.total, per_page: data.per_page });
    }
  }

  // Walks all pages and downloads the full result set as CSV. Sentry's
  // admin/bins endpoint caps page_size at 50 regardless of `per_page`,
  // so we paginate server-side and concat client-side. CSV mirrors the
  // BinImportRow schema (bin_code, bin_barcode, zone, warehouse_id,
  // bin_type, aisle, pick_sequence, putaway_sequence, description) so
  // an exported file is round-trip-importable via /admin/import/bins.
  async function exportCsv() {
    setExporting(true);
    try {
      const all = [];
      let p = 1;
      // Hard stop at 200 pages (=10k bins) to avoid runaway
      while (p <= 200) {
        const params = new URLSearchParams({ warehouse_id: String(warehouseId), page: p, per_page: 50 });
        if (search) params.set('q', search);
        const res = await api.get(`/admin/bins?${params}`);
        if (!res?.ok) break;
        const data = await res.json();
        all.push(...(data.bins || []));
        if (p >= (data.pages || 1)) break;
        p += 1;
      }
      const headers = ['bin_code','bin_barcode','zone','warehouse_id','bin_type','aisle','pick_sequence','putaway_sequence','description'];
      const csvEscape = (v) => {
        if (v == null) return '';
        const s = String(v);
        return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const lines = [headers.join(',')];
      for (const b of all) {
        lines.push([
          csvEscape(b.bin_code),
          csvEscape(b.bin_barcode),
          csvEscape(b.zone_name || b.zone || ''),
          csvEscape(b.warehouse_id ?? warehouseId),
          csvEscape(b.bin_type),
          csvEscape(b.aisle ?? ''),
          csvEscape(b.pick_sequence ?? ''),
          csvEscape(b.putaway_sequence ?? ''),
          csvEscape(b.description ?? ''),
        ].join(','));
      }
      const csv = lines.join('\n');
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      const today = new Date().toISOString().split('T')[0];
      link.download = `bins_warehouse${warehouseId}_${today}.csv`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    } finally {
      setExporting(false);
    }
  }

  async function loadZones() {
    const res = await api.get(`/admin/zones?warehouse_id=${warehouseId}`);
    if (res?.ok) {
      const data = await res.json();
      setZones(data.zones || []);
    }
  }

  async function loadDetail(bin) {
    const requestId = detailRequestRef.current + 1;
    detailRequestRef.current = requestId;
    setDetailState({ loading: true, error: '', data: null });
    try {
      const res = await api.get(
        `/shipyard/inventory/bins/${bin.bin_id}?warehouse_id=${warehouseId}`,
      );
      if (requestId !== detailRequestRef.current) return;
      if (!res?.ok) {
        setDetailState({
          loading: false,
          data: null,
          error: res?.status === 403
            ? t('bins.detail.forbidden')
            : t('bins.detail.loadFailed'),
        });
        return;
      }
      const data = await res.json();
      if (requestId !== detailRequestRef.current) return;
      setDetailState({ loading: false, error: '', data });
    } catch {
      if (requestId !== detailRequestRef.current) return;
      setDetailState({
        loading: false,
        data: null,
        error: t('bins.detail.loadFailed'),
      });
    }
  }

  function viewBin(bin) {
    setSelected(bin);
    setEditing(false);
    setError('');
    setForm({ ...bin });
    loadDetail(bin);
  }

  function openEditFromRow(r) {
    setSelected(r);
    setForm(r);
    setEditing(true);
    setError('');
  }

  function closeDetail() {
    detailRequestRef.current += 1;
    setSelected(null);
    setDetailState(null);
    setError('');
  }

  async function deleteBin() {
    setError('');
    const target = deleteTarget;
    if (!target) return;
    const res = await api.delete(`/admin/bins/${target.bin_id}`);
    if (res?.ok) {
      setDeleteTarget(null);
      loadBins();
    } else {
      const data = await res?.json();
      setError(data?.error || t('bins.error.deleteFailed'));
      setDeleteTarget(null);
    }
  }

  async function saveBin() {
    setError('');
    const body = {
      bin_code: form.bin_code,
      bin_barcode: form.bin_barcode,
      bin_type: form.bin_type,
      zone_id: form.zone_id ? Number(form.zone_id) : null,
      aisle: form.aisle || null,
      pick_sequence: form.pick_sequence !== '' && form.pick_sequence != null ? Number(form.pick_sequence) : 0,
    };
    const res = editing
      ? await api.put(`/admin/bins/${selected.bin_id}`, { ...body, is_active: !!form.is_active })
      : await api.post('/admin/bins', { ...body, warehouse_id: warehouseId });
    if (res?.ok) {
      setSelected(null); setDetailState(null); setShowCreate(false); setEditing(false);
      loadBins();
    } else {
      const data = await res?.json();
      setError(data?.error || t('bins.error.saveFailed'));
    }
  }

  function occupancyCell(bin, field) {
    if (occupancyError) return '—';
    const row = occupancy[bin.bin_id];
    if (!row) return occupancyLoading ? '…' : '0';
    const value = row[field];
    return formatQuantity(value ?? 0, '0');
  }

  const columns = [
    { key: 'bin_code', label: t('bins.table.colBinCode'), mono: true },
    { key: 'bin_barcode', label: t('bins.table.colBarcode'), mono: true },
    { key: 'bin_type', label: t('bins.table.colType') },
    { key: 'zone_name', label: t('bins.table.colZone') },
    {
      key: 'ticket_count',
      label: t('bins.occupancy.ticketCount'),
      render: (r) => occupancyCell(r, 'ticket_count'),
    },
    {
      key: 'pallet_count',
      label: t('bins.occupancy.palletCount'),
      render: (r) => occupancyCell(r, 'pallet_count'),
    },
    {
      key: 'on_hand_quantity',
      label: t('bins.occupancy.onHand'),
      render: (r) => occupancyCell(r, 'on_hand_quantity'),
    },
    { key: 'aisle', label: t('bins.table.colAisle') },
    { key: 'pick_sequence', label: t('bins.table.colPickSeq') },
    { key: 'is_active', label: t('bins.table.colActive'), render: (r) => r.is_active ? t('bins.yes') : t('bins.no') },
    { key: 'actions', label: '', render: (r) => (
      <div style={{ display: 'flex', gap: 4 }}>
        <button className="btn btn-sm" onClick={(e) => { e.stopPropagation(); openEditFromRow(r); }} aria-label={t('common.edit')} title={t('common.edit')}>&#9998;</button>
        <button className="btn btn-sm btn-danger" onClick={(e) => { e.stopPropagation(); setDeleteTarget(r); }} aria-label={t('common.delete')} title={t('common.delete')}>&#128465;</button>
      </div>
    )},
  ];

  const detailTicketColumns = [
    { key: 'ticket_no', label: t('bins.detail.columns.ticketNo'), mono: true },
    { key: 'ship_no', label: t('bins.detail.columns.shipNo'), mono: true },
    {
      key: 'material',
      label: t('bins.detail.columns.material'),
      render: (row) => (
        [row.material_code, row.item_name, row.item_spec].filter(Boolean).join(' / ') || '—'
      ),
    },
    {
      key: 'on_hand_quantity',
      label: t('bins.detail.columns.quantity'),
      render: (row) => formatQuantity(row.on_hand_quantity),
    },
    {
      key: 'status',
      label: t('bins.detail.columns.status'),
      render: (row) => (
        <span title={row.status || ''}>{ticketStatusLabel(t, row.status)}</span>
      ),
    },
    {
      key: 'tag_suffixes',
      label: t('bins.detail.columns.palletSuffixes'),
      render: (row) => (
        Array.isArray(row.tag_suffixes) && row.tag_suffixes.length > 0
          ? row.tag_suffixes.join(', ')
          : '—'
      ),
    },
  ];

  function renderForm() {
    return (
      <>
        {error && <div className="form-error" style={{ marginBottom: 12 }}>{error}</div>}
        <div className="form-row">
          <div className="form-group">
            <label>{t('bins.table.colBinCode')}</label>
            <input className="form-input" value={form.bin_code || ''} onChange={(e) => setForm({ ...form, bin_code: e.target.value })} />
          </div>
          <div className="form-group">
            <label>{t('bins.table.colBarcode')}</label>
            <input className="form-input" value={form.bin_barcode || ''} onChange={(e) => setForm({ ...form, bin_barcode: e.target.value })} />
          </div>
        </div>
        <div className="form-row">
          <div className="form-group">
            <label>{t('bins.table.colType')}</label>
            <select className="form-select" value={form.bin_type || ''} onChange={(e) => setForm({ ...form, bin_type: e.target.value })}>
              <option value="">{t('bins.form.selectType')}</option>
              {BIN_TYPES.map((bt) => <option key={bt.value} value={bt.value}>{t(bt.labelKey)}</option>)}
            </select>
          </div>
          <div className="form-group">
            <label>{t('bins.table.colZone')}</label>
            <select className="form-select" value={form.zone_id || ''} onChange={(e) => setForm({ ...form, zone_id: Number(e.target.value) })}>
              <option value="">{t('bins.form.selectZone')}</option>
              {zones.map((z) => <option key={z.zone_id} value={z.zone_id}>{z.zone_code} - {z.zone_name}</option>)}
            </select>
          </div>
        </div>
        <div className="form-row">
          <div className="form-group">
            <label>{t('bins.table.colAisle')}</label>
            <input className="form-input" value={form.aisle || ''} onChange={(e) => setForm({ ...form, aisle: e.target.value })} />
          </div>
          <div className="form-group">
            <label>{t('bins.form.pickSequence')}</label>
            <input className="form-input" type="number" value={form.pick_sequence ?? ''} onChange={(e) => setForm({ ...form, pick_sequence: e.target.value })} />
          </div>
        </div>
      </>
    );
  }

  const detailBin = detailState?.data?.bin
    ? { ...selected, ...detailState.data.bin }
    : selected;

  return (
    <div>
      <PageHeader title={t('bins.title')} hideTitle>
        <input
          className="form-input"
          style={{ maxWidth: 320, marginRight: 8 }}
          placeholder={t('bins.searchPlaceholder')}
          value={search}
          onChange={(e) => { setSearch(e.target.value); setPage(1); }}
        />
        <button
          className="btn"
          onClick={exportCsv}
          disabled={exporting || !pagination?.total}
          style={{ marginRight: 8 }}
          title={t('bins.exportTitle')}
        >
          {exporting ? t('bins.exporting') : t('common.exportCsv')}
        </button>
        <button className="btn btn-primary" onClick={() => { setForm({ is_active: true }); setShowCreate(true); setError(''); }}>{t('bins.newBin')}</button>
      </PageHeader>

      {occupancyError && (
        <div className="bins-occupancy-alert" role="alert">
          <span>{occupancyError}</span>
          <button type="button" className="btn btn-sm" onClick={() => setOccupancyNonce((value) => value + 1)}>
            {t('bins.occupancy.retry')}
          </button>
        </div>
      )}
      {!occupancyError && occupancyLoading && (
        <div className="bins-occupancy-loading" role="status">
          {t('bins.occupancy.loading')}
        </div>
      )}

      <DataTable rowKey="bin_id" columns={columns} data={bins} pagination={pagination} onPageChange={setPage} onRowClick={viewBin} />

      {selected && detailState && !editing && (
        <Modal title={t('bins.detail.title', { code: selected.bin_code })} onClose={closeDetail} size="lg"
          footer={
            <button className="btn" onClick={() => { setEditing(true); setForm({ ...detailBin }); setError(''); }}>{t('common.edit')}</button>
          }
        >
          {detailState.loading && (
            <div role="status">{t('bins.detail.loading')}</div>
          )}
          {!detailState.loading && detailState.error && (
            <div role="alert" className="form-error bins-detail-error">
              <span>{detailState.error}</span>
              <button type="button" className="btn btn-sm" onClick={() => loadDetail(selected)}>
                {t('bins.occupancy.retry')}
              </button>
            </div>
          )}
          {!detailState.loading && !detailState.error && detailState.data && (
            <>
              <div className="detail-grid">
                <span className="detail-label">{t('bins.detail.code')}</span><span className="mono">{detailBin.bin_code}</span>
                <span className="detail-label">{t('bins.table.colBarcode')}</span><span className="mono">{detailBin.bin_barcode || '—'}</span>
                <span className="detail-label">{t('bins.table.colType')}</span><span>{detailBin.bin_type || '—'}</span>
                <span className="detail-label">{t('bins.table.colZone')}</span><span>{detailBin.zone_name || '—'}</span>
                <span className="detail-label">{t('bins.detail.locationPath')}</span><span>{detailBin.location_path || '—'}</span>
                <span className="detail-label">{t('bins.detail.mappedShips')}</span>
                <span>
                  {Array.isArray(detailBin.mapped_ship_nos) && detailBin.mapped_ship_nos.length > 0
                    ? detailBin.mapped_ship_nos.join(', ')
                    : t('bins.detail.noMappedShips')}
                </span>
                <span className="detail-label">{t('bins.table.colAisle')}</span><span>{detailBin.aisle || '—'}</span>
                <span className="detail-label">{t('bins.table.colPickSeq')}</span><span>{detailBin.pick_sequence ?? '—'}</span>
                <span className="detail-label">{t('bins.table.colActive')}</span><span>{detailBin.is_active ? t('bins.yes') : t('bins.no')}</span>
              </div>
              <div className="section-title">{t('bins.detail.occupancyTitle')}</div>
              <DataTable
                rowKey="ticket_id"
                columns={detailTicketColumns}
                data={detailState.data.tickets || []}
                emptyMessage={t('bins.detail.emptyTickets')}
              />
              {error && <div className="form-error" style={{ marginTop: 12 }}>{error}</div>}
            </>
          )}
        </Modal>
      )}

      {deleteTarget && (
        <Modal
          title={t('bins.delete.title', { code: deleteTarget.bin_code })}
          onClose={() => setDeleteTarget(null)}
          footer={
            <>
              <button className="btn" onClick={() => setDeleteTarget(null)}>{t('common.cancel')}</button>
              <button className="btn btn-danger" onClick={deleteBin}>{t('common.delete')}</button>
            </>
          }
        >
          <p style={{ fontSize: 13 }}>
            {t('bins.delete.bodyPrefix')} <span className="mono">{deleteTarget.bin_code}</span>
            {t('bins.delete.bodySuffix')}
          </p>
          {error && <div className="form-error" style={{ marginTop: 12 }}>{error}</div>}
        </Modal>
      )}

      {(editing || showCreate) && (
        <Modal
          title={editing ? t('bins.editTitle', { code: form.bin_code }) : t('bins.newBin')}
          onClose={() => { setEditing(false); setShowCreate(false); setSelected(null); setDetailState(null); }}
          footer={
            <>
              <button className="btn" onClick={() => { setEditing(false); setShowCreate(false); setSelected(null); setDetailState(null); }}>{t('common.cancel')}</button>
              <button className="btn btn-primary" onClick={saveBin}>{t('common.save')}</button>
            </>
          }
        >
          {renderForm()}
        </Modal>
      )}
    </div>
  );
}

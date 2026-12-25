import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../api.js';
import DataTable from '../components/DataTable.jsx';
import Modal from '../components/Modal.jsx';
import PageHeader from '../components/PageHeader.jsx';
import { formatQuantity } from '../utils/shipyardDisplay.js';
import { useWarehouse } from '../warehouse.jsx';

const LIST_PAGE_SIZE = 50;

function parsePoolSearch(searchParams) {
  return { q: (searchParams.get('q') || '').trim() };
}

function filtersToSearchParams(filters) {
  const params = new URLSearchParams();
  if (filters.q) params.set('q', filters.q);
  return params;
}

function poolsQuery(warehouseId, q, offset) {
  const params = new URLSearchParams({
    warehouse_id: String(warehouseId),
    limit: String(LIST_PAGE_SIZE),
    offset: String(offset),
  });
  if (q) params.set('q', q);
  return `/shipyard/prewarehouse/pools?${params.toString()}`;
}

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

function specificationText(value, t) {
  if (value === null || value === undefined || String(value).trim() === '') {
    return t('shipyardPrewarehouse.pools.list.unfilledSpecification');
  }
  return String(value);
}

function purchaseOrderText(line) {
  const poNo = textOrDash(line.po_no);
  const poLine = textOrDash(line.po_line_no);
  if (poNo === '—' && poLine === '—') return '—';
  return `${poNo} / ${poLine}`;
}

function DetailField({ label, value, mono = false }) {
  return (
    <div className="prewarehouse-detail-field">
      <span className="detail-label">{label}</span>
      <span className={`prewarehouse-detail-value${mono ? ' mono' : ''}`}>{value}</span>
    </div>
  );
}

function PoolsContent({ warehouseId, q }) {
  const { t } = useTranslation();
  const [, setSearchParams] = useSearchParams();
  const [offset, setOffset] = useState(0);
  const [queryInput, setQueryInput] = useState(q);
  const listEndpoint = poolsQuery(warehouseId, q, offset);
  const [listState, setListState] = useState({
    loading: true, error: '', pools: [], total: 0,
  });
  const [reloadTick, setReloadTick] = useState(0);
  const [detailState, setDetailState] = useState(null);
  const detailRequestRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    Promise.resolve().then(async () => {
      if (cancelled) return;
      setListState({ loading: true, error: '', pools: [], total: 0 });
      try {
        const response = await api.get(listEndpoint);
        const data = await response.json().catch(() => null);
        if (cancelled) return;
        if (!response.ok || !data) {
          setListState({
            loading: false,
            error: t('shipyardPrewarehouse.pools.list.loadError'),
            pools: [],
            total: 0,
          });
          return;
        }
        const parsedTotal = Number(data.total);
        setListState({
          loading: false,
          error: '',
          pools: Array.isArray(data.pools) ? data.pools : [],
          total: Number.isSafeInteger(parsedTotal) && parsedTotal >= 0 ? parsedTotal : 0,
        });
      } catch {
        if (!cancelled) {
          setListState({
            loading: false,
            error: t('shipyardPrewarehouse.pools.list.loadError'),
            pools: [],
            total: 0,
          });
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [listEndpoint, reloadTick, t]);

  function commitFilters(nextFilters) {
    const nextQ = nextFilters.q;
    const params = filtersToSearchParams(nextFilters);
    setQueryInput(nextQ);
    if (nextQ === q) {
      detailRequestRef.current += 1;
      setDetailState(null);
      setOffset(0);
    }
    setSearchParams(params);
  }

  function applyKeyword(event) {
    event.preventDefault();
    commitFilters({ q: queryInput.trim() });
  }

  function clearFilters() {
    setQueryInput('');
    detailRequestRef.current += 1;
    setDetailState(null);
    if (q) {
      setSearchParams(new URLSearchParams());
    } else {
      setOffset(0);
    }
  }

  function changePage(page) {
    detailRequestRef.current += 1;
    setDetailState(null);
    setOffset(Math.max(0, page - 1) * LIST_PAGE_SIZE);
  }

  function refreshAll() {
    detailRequestRef.current += 1;
    setDetailState(null);
    setOffset(0);
    setReloadTick((value) => value + 1);
  }

  async function openDetail(poolId) {
    const requestId = detailRequestRef.current + 1;
    detailRequestRef.current = requestId;
    setDetailState({
      poolId, endpoint: listEndpoint, loading: true, data: null, error: '',
    });
    try {
      const response = await api.get(
        `/shipyard/prewarehouse/pools/${encodeURIComponent(poolId)}`,
      );
      const data = await response.json().catch(() => null);
      if (detailRequestRef.current !== requestId) return;
      if (!response.ok || !data || !data.pool) {
        setDetailState({
          poolId,
          endpoint: listEndpoint,
          loading: false,
          data: null,
          error: t('shipyardPrewarehouse.pools.detail.loadError'),
        });
        return;
      }
      setDetailState({
        poolId, endpoint: listEndpoint, loading: false, data, error: '',
      });
    } catch {
      if (detailRequestRef.current === requestId) {
        setDetailState({
          poolId,
          endpoint: listEndpoint,
          loading: false,
          data: null,
          error: t('shipyardPrewarehouse.pools.detail.loadError'),
        });
      }
    }
  }

  function closeDetail() {
    detailRequestRef.current += 1;
    setDetailState(null);
  }

  const columns = [
    {
      key: 'ship_no',
      label: t('shipyardPrewarehouse.pools.list.columns.shipNo'),
      render: (row) => (
        <div className="prewarehouse-pool-primary-cell">
          <span className="mono">{textOrDash(row.ship_no)}</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={(event) => {
              event.stopPropagation();
              openDetail(row.pool_id);
            }}
          >
            {t('shipyardPrewarehouse.actions.viewDetail')}
          </button>
        </div>
      ),
    },
    {
      key: 'item_name',
      label: t('shipyardPrewarehouse.pools.list.columns.itemName'),
      render: (row) => textOrDash(row.item_name),
    },
    {
      key: 'specification',
      label: t('shipyardPrewarehouse.pools.list.columns.specification'),
      render: (row) => (
        <span className={String(row.specification ?? '').trim() === '' ? 'prewarehouse-muted' : ''}>
          {specificationText(row.specification, t)}
        </span>
      ),
    },
    {
      key: 'line_count',
      label: t('shipyardPrewarehouse.pools.list.columns.lineCount'),
      mono: true,
      render: (row) => row.line_count ?? '—',
    },
    {
      key: 'import_count',
      label: t('shipyardPrewarehouse.pools.list.columns.importCount'),
      mono: true,
      render: (row) => row.import_count ?? '—',
    },
    {
      key: 'listed_quantity_total',
      label: t('shipyardPrewarehouse.pools.list.columns.listedTotal'),
      mono: true,
      render: (row) => formatQuantity(row.listed_quantity_total),
    },
  ];

  const page = Math.floor(offset / LIST_PAGE_SIZE) + 1;
  const pages = Math.max(1, Math.ceil(listState.total / LIST_PAGE_SIZE));
  const visibleDetailState = detailState?.endpoint === listEndpoint ? detailState : null;
  const detailPool = visibleDetailState?.data?.pool;
  const detailLines = Array.isArray(visibleDetailState?.data?.lines)
    ? visibleDetailState.data.lines
    : [];

  let listEmptyMessage = t('shipyardPrewarehouse.pools.list.emptyFiltered');
  if (listState.loading) {
    listEmptyMessage = t('shipyardPrewarehouse.pools.list.loading');
  } else if (!q && listState.total === 0) {
    listEmptyMessage = (
      <div className="prewarehouse-instock-empty" data-testid="prewarehouse-pool-empty">
        <p>{t('shipyardPrewarehouse.pools.list.empty')}</p>
        <Link className="btn btn-primary" to="/shipyard-prewarehouse">
          {t('shipyardPrewarehouse.pools.list.emptyAction')}
        </Link>
      </div>
    );
  } else if (!listState.loading) {
    listEmptyMessage = (
      <div className="prewarehouse-instock-empty" data-testid="prewarehouse-pool-no-match">
        <p>{t('shipyardPrewarehouse.pools.list.emptyFiltered')}</p>
        <button type="button" className="btn btn-sm" onClick={clearFilters}>
          {t('shipyardPrewarehouse.pools.filters.clear')}
        </button>
      </div>
    );
  }

  return (
    <div
      className="shipyard-page prewarehouse-page prewarehouse-pools-page"
      data-testid="prewarehouse-pools-page"
    >
      <PageHeader title={t('shipyardPrewarehouse.pools.title')}>
        <button
          type="button"
          className="btn"
          onClick={refreshAll}
          disabled={listState.loading}
        >
          {listState.loading ? t('common.loading') : t('shipyardPrewarehouse.refresh')}
        </button>
      </PageHeader>

      <div
        className="shipyard-notice prewarehouse-pool-disclaimer"
        role="note"
        data-testid="prewarehouse-pool-disclaimer"
      >
        <span>{t('shipyardPrewarehouse.pools.disclaimer')}</span>
      </div>

      <section className="settings-section prewarehouse-pool-filter-panel">
        <div className="shipyard-section-heading">
          <div>
            <h3>{t('shipyardPrewarehouse.pools.filters.title')}</h3>
            <p className="settings-note">{t('shipyardPrewarehouse.pools.filters.note')}</p>
          </div>
        </div>

        <form className="prewarehouse-instock-search" role="search" onSubmit={applyKeyword}>
          <label htmlFor="prewarehouse-pool-keyword">
            <span>{t('shipyardPrewarehouse.pools.filters.q')}</span>
            <input
              id="prewarehouse-pool-keyword"
              className="form-input"
              value={queryInput}
              onChange={(event) => setQueryInput(event.target.value)}
              placeholder={t('shipyardPrewarehouse.pools.filters.qPlaceholder')}
            />
          </label>
          <button type="submit" className="btn btn-primary">
            {t('shipyardPrewarehouse.pools.filters.apply')}
          </button>
          <button
            type="button"
            className="btn"
            onClick={clearFilters}
            disabled={!q}
          >
            {t('shipyardPrewarehouse.pools.filters.clear')}
          </button>
        </form>
      </section>

      <section className="settings-section prewarehouse-pool-list">
        <div className="shipyard-section-heading">
          <div>
            <h3>{t('shipyardPrewarehouse.pools.list.title')}</h3>
            <p className="settings-note">{t('shipyardPrewarehouse.pools.list.note')}</p>
          </div>
        </div>

        {listState.error && (
          <div className="shipyard-notice shipyard-notice-error" role="alert">
            <span>{listState.error}</span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setReloadTick((value) => value + 1)}
            >
              {t('common.retry')}
            </button>
          </div>
        )}

        {!listState.error && (
          <DataTable
            columns={columns}
            data={listState.pools}
            rowKey="pool_id"
            onRowClick={(row) => openDetail(row.pool_id)}
            emptyMessage={listEmptyMessage}
            pagination={listState.total > 0
              ? { page, pages, total: listState.total }
              : null}
            onPageChange={changePage}
            exportable={false}
          />
        )}
      </section>

      {visibleDetailState && (
        <Modal
          title={t('shipyardPrewarehouse.pools.detail.title')}
          onClose={closeDetail}
          size="wide"
          footer={(
            <button type="button" className="btn" onClick={closeDetail}>
              {t('common.close')}
            </button>
          )}
        >
          <div data-testid="prewarehouse-pool-detail">
            {visibleDetailState.loading && (
              <div className="prewarehouse-empty" role="status">
                {t('shipyardPrewarehouse.pools.detail.loading')}
              </div>
            )}
            {visibleDetailState.error && (
              <div className="prewarehouse-empty prewarehouse-detail-error" role="alert">
                <span>{visibleDetailState.error}</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => openDetail(visibleDetailState.poolId)}
                >
                  {t('common.retry')}
                </button>
              </div>
            )}
            {detailPool && (
              <>
                <section className="prewarehouse-detail-section">
                  <h3>{t('shipyardPrewarehouse.pools.detail.summaryTitle')}</h3>
                  <div className="prewarehouse-detail-grid">
                    <DetailField
                      label={t('shipyardPrewarehouse.pools.detail.fields.shipNo')}
                      value={textOrDash(detailPool.ship_no)}
                      mono
                    />
                    <DetailField
                      label={t('shipyardPrewarehouse.pools.detail.fields.itemName')}
                      value={textOrDash(detailPool.item_name)}
                    />
                    <DetailField
                      label={t('shipyardPrewarehouse.pools.detail.fields.specification')}
                      value={specificationText(detailPool.specification, t)}
                    />
                    <DetailField
                      label={t('shipyardPrewarehouse.pools.detail.fields.lineCount')}
                      value={detailPool.line_count ?? '—'}
                      mono
                    />
                    <DetailField
                      label={t('shipyardPrewarehouse.pools.detail.fields.importCount')}
                      value={detailPool.import_count ?? '—'}
                      mono
                    />
                    <DetailField
                      label={t('shipyardPrewarehouse.pools.detail.fields.listedTotal')}
                      value={formatQuantity(detailPool.listed_quantity_total)}
                      mono
                    />
                    <DetailField
                      label={t('shipyardPrewarehouse.pools.detail.fields.createdAt')}
                      value={formatDateTime(detailPool.created_at)}
                    />
                    <DetailField
                      label={t('shipyardPrewarehouse.pools.detail.fields.updatedAt')}
                      value={formatDateTime(detailPool.updated_at)}
                    />
                  </div>
                </section>

                <section className="prewarehouse-detail-section">
                  <h3>{t('shipyardPrewarehouse.pools.detail.linesTitle')}</h3>
                  {detailLines.length === 0 ? (
                    <div className="prewarehouse-muted">
                      {t('shipyardPrewarehouse.pools.detail.linesEmpty')}
                    </div>
                  ) : (
                    <div className="shipyard-table-wrap">
                      <table
                        className="prewarehouse-pool-lines-table"
                        data-testid="prewarehouse-pool-lines-table"
                      >
                        <thead>
                          <tr>
                            <th>{t('shipyardPrewarehouse.pools.detail.columns.sourceRowNo')}</th>
                            <th>{t('shipyardPrewarehouse.pools.detail.columns.drawingNo')}</th>
                            <th>{t('shipyardPrewarehouse.pools.detail.columns.itemName')}</th>
                            <th>{t('shipyardPrewarehouse.pools.detail.columns.unit')}</th>
                            <th className="prewarehouse-num">
                              {t('shipyardPrewarehouse.pools.detail.columns.weight')}
                            </th>
                            <th className="prewarehouse-num">
                              {t('shipyardPrewarehouse.pools.detail.columns.listedQuantity')}
                            </th>
                            <th>{t('shipyardPrewarehouse.pools.detail.columns.deliveryNote')}</th>
                            <th>{t('shipyardPrewarehouse.pools.detail.columns.po')}</th>
                            <th>{t('shipyardPrewarehouse.pools.detail.columns.changeOrder')}</th>
                            <th>{t('shipyardPrewarehouse.pools.detail.columns.supplier')}</th>
                            <th>{t('shipyardPrewarehouse.pools.detail.columns.receiptDate')}</th>
                            <th>
                              {t('shipyardPrewarehouse.pools.detail.columns.sourceLocation')}
                            </th>
                            <th>{t('shipyardPrewarehouse.pools.detail.columns.remark')}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {detailLines.map((line) => (
                            <tr key={line.line_id}>
                              <td className="mono prewarehouse-num">
                                {textOrDash(line.source_row_no)}
                              </td>
                              <td className="mono">{textOrDash(line.drawing_no)}</td>
                              <td>{textOrDash(line.item_name)}</td>
                              <td>{textOrDash(line.unit)}</td>
                              <td className="mono prewarehouse-num">
                                {formatQuantity(line.weight_kg)}
                              </td>
                              <td className="mono prewarehouse-num">
                                {formatQuantity(line.listed_quantity)}
                              </td>
                              <td>{textOrDash(line.delivery_note_no)}</td>
                              <td>{purchaseOrderText(line)}</td>
                              <td>{textOrDash(line.change_order_no)}</td>
                              <td>{textOrDash(line.supplier)}</td>
                              <td>{textOrDash(line.receipt_date)}</td>
                              <td>{textOrDash(line.storage_location)}</td>
                              <td className="prewarehouse-pool-remark">
                                {textOrDash(line.remark)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>
              </>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}

export default function ShipyardPrewarehousePools() {
  const { t } = useTranslation();
  const { warehouseId } = useWarehouse();
  const [searchParams] = useSearchParams();
  const { q } = parsePoolSearch(searchParams);
  const filterSignature = filtersToSearchParams({ q }).toString();

  if (!warehouseId) {
    return (
      <div
        className="shipyard-page prewarehouse-page prewarehouse-pools-page"
        data-testid="prewarehouse-pools-page"
      >
        <PageHeader title={t('shipyardPrewarehouse.pools.title')} />
        <div className="shipyard-notice shipyard-notice-warning" role="status">
          <span>{t('shipyardPrewarehouse.warehouseRequired')}</span>
        </div>
      </div>
    );
  }

  return (
    <PoolsContent
      key={`${warehouseId}:${filterSignature}`}
      warehouseId={warehouseId}
      q={q}
    />
  );
}

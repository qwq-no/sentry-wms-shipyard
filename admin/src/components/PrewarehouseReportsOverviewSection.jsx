import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import DataTable from './DataTable.jsx';
import { formatDateTime, formatQuantity } from '../utils/shipyardDisplay.js';
import {
  PREWAREHOUSE_REPORT_EXCEPTION_TYPES,
  loadPrewarehouseReportOverview,
  parsePrewarehouseReportDate,
} from '../utils/prewarehouseReports.js';

function ReportMetric({ label, value, testId, quantity = false }) {
  return (
    <div className="prewarehouse-home-metric" data-testid={testId}>
      <span className="prewarehouse-home-metric-label">{label}</span>
      <strong
        className={`prewarehouse-home-metric-value${quantity ? ' is-quantity' : ''}`}
        data-testid={`${testId}-value`}
      >
        {quantity ? formatQuantity(value) : value}
      </strong>
    </div>
  );
}

function nameText(value) {
  return value === null || value === undefined ? '—' : String(value);
}

export default function PrewarehouseReportsOverviewSection({
  enabled,
  warehouseId,
  refreshTick = 0,
}) {
  const { t } = useTranslation();
  const [dateDraft, setDateDraft] = useState('');
  const [appliedDate, setAppliedDate] = useState('');
  const [dateError, setDateError] = useState(false);
  const [retryTick, setRetryTick] = useState(0);
  const [state, setState] = useState({
    status: 'idle',
    data: null,
    warehouseId: null,
    date: null,
  });
  const busyRef = useRef(false);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    if (!enabled || warehouseId == null) return undefined;
    const controller = new AbortController();
    requestSeqRef.current += 1;
    const seq = requestSeqRef.current;
    busyRef.current = true;
    const requestWarehouseId = warehouseId;
    const requestDate = appliedDate;

    Promise.resolve().then(async () => {
      if (controller.signal.aborted || requestSeqRef.current !== seq) return;
      setState({
        status: 'loading',
        data: null,
        warehouseId: requestWarehouseId,
        date: requestDate,
      });
      try {
        const data = await loadPrewarehouseReportOverview({
          warehouseId: requestWarehouseId,
          date: requestDate,
          signal: controller.signal,
        });
        if (controller.signal.aborted || requestSeqRef.current !== seq) return;
        busyRef.current = false;
        setState({
          status: 'success',
          data,
          warehouseId: requestWarehouseId,
          date: requestDate,
        });
      } catch (error) {
        if (controller.signal.aborted || requestSeqRef.current !== seq) return;
        if (error?.name === 'AbortError') return;
        busyRef.current = false;
        setState({
          status: 'error',
          data: null,
          warehouseId: requestWarehouseId,
          date: requestDate,
        });
      }
    });

    return () => {
      controller.abort();
      if (requestSeqRef.current === seq) busyRef.current = false;
    };
  }, [enabled, warehouseId, refreshTick, retryTick, appliedDate]);

  if (!enabled) return null;

  // A late state for another warehouse or report date is never rendered under
  // the currently requested one: it reads as loading until the new request
  // settles.
  const matchesRequest = state.warehouseId === warehouseId && state.date === appliedDate;
  const effectiveStatus = matchesRequest
    && (state.status === 'success' || state.status === 'error')
    ? state.status
    : 'loading';
  const data = effectiveStatus === 'success' ? state.data : null;

  const requestAgain = () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setRetryTick((value) => value + 1);
  };

  const applyDate = (event) => {
    event.preventDefault();
    const value = dateDraft.trim();
    setDateError(false);
    if (value === '') {
      if (appliedDate === '') setRetryTick((tick) => tick + 1);
      else setAppliedDate('');
      return;
    }
    if (!parsePrewarehouseReportDate(value)) {
      setDateError(true);
      return;
    }
    if (value === appliedDate) {
      setRetryTick((tick) => tick + 1);
      return;
    }
    setAppliedDate(value);
  };

  const clearDate = () => {
    setDateDraft('');
    setDateError(false);
    if (appliedDate === '') setRetryTick((tick) => tick + 1);
    else setAppliedDate('');
  };

  const stockColumns = [
    {
      key: 'ship_no',
      label: t('shipyardPrewarehouse.home.reports.stockByShip.columns.shipNo'),
      render: (row) => nameText(row.ship_no),
    },
    {
      key: 'object_count',
      label: t('shipyardPrewarehouse.home.reports.stockByShip.columns.objectCount'),
    },
    {
      key: 'actual_quantity_total',
      label: t('shipyardPrewarehouse.home.reports.stockByShip.columns.actualQuantityTotal'),
      mono: true,
      render: (row) => formatQuantity(row.actual_quantity_total),
    },
    {
      key: 'outbound_quantity_total',
      label: t('shipyardPrewarehouse.home.reports.stockByShip.columns.outboundQuantityTotal'),
      mono: true,
      render: (row) => formatQuantity(row.outbound_quantity_total),
    },
    {
      key: 'withdrawn_quantity_total',
      label: t('shipyardPrewarehouse.home.reports.stockByShip.columns.withdrawnQuantityTotal'),
      mono: true,
      render: (row) => formatQuantity(row.withdrawn_quantity_total),
    },
    {
      key: 'remaining_quantity_total',
      label: t('shipyardPrewarehouse.home.reports.stockByShip.columns.remainingQuantityTotal'),
      mono: true,
      render: (row) => formatQuantity(row.remaining_quantity_total),
    },
  ];

  const locationColumns = [
    {
      key: 'actual_storage_location',
      label: t('shipyardPrewarehouse.home.reports.locations.columns.location'),
      render: (row) => nameText(row.actual_storage_location),
    },
    {
      key: 'object_count',
      label: t('shipyardPrewarehouse.home.reports.locations.columns.objectCount'),
    },
    {
      key: 'item_count',
      label: t('shipyardPrewarehouse.home.reports.locations.columns.itemCount'),
    },
    {
      key: 'actual_quantity_total',
      label: t('shipyardPrewarehouse.home.reports.locations.columns.actualQuantityTotal'),
      mono: true,
      render: (row) => formatQuantity(row.actual_quantity_total),
    },
  ];

  const exceptionColumns = [
    {
      key: 'type',
      label: t('shipyardPrewarehouse.home.reports.exceptions.columns.type'),
      render: (row) => t(`shipyardPrewarehouse.home.exceptions.types.${row.type}`),
    },
    {
      key: 'total',
      label: t('shipyardPrewarehouse.home.reports.exceptions.columns.total'),
    },
    {
      key: 'open_count',
      label: t('shipyardPrewarehouse.home.reports.exceptions.columns.open'),
    },
    {
      key: 'processed_count',
      label: t('shipyardPrewarehouse.home.reports.exceptions.columns.processed'),
    },
  ];

  const exceptionRows = data
    ? PREWAREHOUSE_REPORT_EXCEPTION_TYPES.map((type) => ({
      type,
      ...data.inbound_exceptions.by_type[type],
    }))
    : [];

  return (
    <section
      className="prewarehouse-home-panel prewarehouse-home-reports"
      aria-labelledby="prewarehouse-home-reports-title"
      data-testid="home-reports-overview-section"
    >
      <div className="prewarehouse-home-panel-head prewarehouse-home-reports-head">
        <div>
          <h2 id="prewarehouse-home-reports-title">
            {t('shipyardPrewarehouse.home.reports.title')}
          </h2>
          <p className="prewarehouse-home-reports-note">
            {t('shipyardPrewarehouse.home.reports.note')}
          </p>
        </div>
        <form className="prewarehouse-home-reports-controls" onSubmit={applyDate}>
          <label
            className="prewarehouse-home-reports-date-label"
            htmlFor="home-reports-date-input"
          >
            {t('shipyardPrewarehouse.home.reports.dateLabel')}
          </label>
          <input
            id="home-reports-date-input"
            data-testid="home-reports-date-input"
            className="form-input prewarehouse-home-reports-date"
            type="text"
            inputMode="numeric"
            autoComplete="off"
            value={dateDraft}
            placeholder={t('shipyardPrewarehouse.home.reports.datePlaceholder')}
            onChange={(event) => {
              setDateDraft(event.target.value);
              setDateError(false);
            }}
          />
          <button
            type="submit"
            className="btn btn-sm"
            data-testid="home-reports-date-apply"
          >
            {t('shipyardPrewarehouse.home.reports.applyDate')}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            data-testid="home-reports-date-clear"
            onClick={clearDate}
          >
            {t('shipyardPrewarehouse.home.reports.clearDate')}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            data-testid="home-reports-refresh"
            disabled={effectiveStatus === 'loading'}
            onClick={requestAgain}
          >
            {t('shipyardPrewarehouse.home.reports.refresh')}
          </button>
        </form>
      </div>

      {dateError && (
        <p
          className="shipyard-notice shipyard-notice-warning prewarehouse-home-reports-date-error"
          role="status"
          data-testid="home-reports-date-error"
        >
          {t('shipyardPrewarehouse.home.reports.invalidDate')}
        </p>
      )}

      {effectiveStatus === 'loading' && (
        <div
          className="shipyard-notice prewarehouse-home-loading"
          role="status"
          data-testid="home-reports-loading"
        >
          {t('shipyardPrewarehouse.home.reports.loading')}
        </div>
      )}

      {effectiveStatus === 'error' && (
        <div
          className="shipyard-notice shipyard-notice-error prewarehouse-home-error"
          role="alert"
          data-testid="home-reports-error"
        >
          <span>
            <strong className="prewarehouse-home-error-value">—</strong>
            {' '}
            {t('shipyardPrewarehouse.home.reports.loadError')}
          </span>
          <button
            type="button"
            className="btn btn-sm"
            data-testid="home-reports-retry"
            onClick={requestAgain}
          >
            {t('shipyardPrewarehouse.home.retry')}
          </button>
        </div>
      )}

      {effectiveStatus === 'success' && data && (
        <>
          <p className="prewarehouse-home-reports-meta">
            <span>
              {t('shipyardPrewarehouse.home.reports.reportDate')}
              {t('shipyardPrewarehouse.home.reports.colon')}
              <strong data-testid="home-reports-response-date">{data.date}</strong>
            </span>
            <span>
              {t('shipyardPrewarehouse.home.reports.generatedAt')}
              {t('shipyardPrewarehouse.home.reports.colon')}
              <strong data-testid="home-reports-generated-at">
                {formatDateTime(data.generated_at)}
              </strong>
            </span>
          </p>

          <div className="prewarehouse-home-reports-today">
            <section
              aria-labelledby="home-reports-today-inbound-title"
              data-testid="home-reports-today-inbound"
            >
              <h3 id="home-reports-today-inbound-title">
                {t('shipyardPrewarehouse.home.reports.today.inbound.title')}
              </h3>
              <div className="prewarehouse-home-metrics">
                <ReportMetric
                  label={t('shipyardPrewarehouse.home.reports.today.inbound.receiptCount')}
                  value={data.today.inbound.receipt_count}
                  testId="home-reports-inbound-receipt-count"
                />
                <ReportMetric
                  label={t('shipyardPrewarehouse.home.reports.today.inbound.objectCount')}
                  value={data.today.inbound.object_count}
                  testId="home-reports-inbound-object-count"
                />
                <ReportMetric
                  label={t('shipyardPrewarehouse.home.reports.today.inbound.actualQuantityTotal')}
                  value={data.today.inbound.actual_quantity_total}
                  testId="home-reports-inbound-actual-quantity-total"
                  quantity
                />
              </div>
            </section>

            <section
              aria-labelledby="home-reports-today-counting-title"
              data-testid="home-reports-today-counting"
            >
              <h3 id="home-reports-today-counting-title">
                {t('shipyardPrewarehouse.home.reports.today.counting.title')}
              </h3>
              <div className="prewarehouse-home-metrics">
                <ReportMetric
                  label={t('shipyardPrewarehouse.home.reports.today.counting.closedSessionCount')}
                  value={data.today.counting.closed_session_count}
                  testId="home-reports-counting-closed-session-count"
                />
                <ReportMetric
                  label={t('shipyardPrewarehouse.home.reports.today.counting.eventCount')}
                  value={data.today.counting.event_count}
                  testId="home-reports-counting-event-count"
                />
              </div>
            </section>

            <section
              aria-labelledby="home-reports-today-outbound-title"
              data-testid="home-reports-today-outbound"
            >
              <h3 id="home-reports-today-outbound-title">
                {t('shipyardPrewarehouse.home.reports.today.outbound.title')}
              </h3>
              <div className="prewarehouse-home-metrics">
                <ReportMetric
                  label={t('shipyardPrewarehouse.home.reports.today.outbound.confirmedOrderCount')}
                  value={data.today.outbound.confirmed_order_count}
                  testId="home-reports-outbound-confirmed-order-count"
                />
                <ReportMetric
                  label={t(
                    'shipyardPrewarehouse.home.reports.today.outbound.confirmedQuantityTotal',
                  )}
                  value={data.today.outbound.confirmed_quantity_total}
                  testId="home-reports-outbound-confirmed-quantity-total"
                  quantity
                />
                <ReportMetric
                  label={t(
                    'shipyardPrewarehouse.home.reports.today.outbound.withdrawnQuantityTotal',
                  )}
                  value={data.today.outbound.withdrawn_quantity_total}
                  testId="home-reports-outbound-withdrawn-quantity-total"
                  quantity
                />
                <ReportMetric
                  label={t('shipyardPrewarehouse.home.reports.today.outbound.netQuantityTotal')}
                  value={data.today.outbound.net_quantity_total}
                  testId="home-reports-outbound-net-quantity-total"
                  quantity
                />
              </div>
            </section>

            <section
              aria-labelledby="home-reports-today-signed-title"
              data-testid="home-reports-today-signed"
            >
              <h3 id="home-reports-today-signed-title">
                {t('shipyardPrewarehouse.home.reports.today.signed.title')}
              </h3>
              <div className="prewarehouse-home-metrics">
                <ReportMetric
                  label={t('shipyardPrewarehouse.home.reports.today.signed.signedOrderCount')}
                  value={data.today.signed.signed_order_count}
                  testId="home-reports-signed-signed-order-count"
                />
              </div>
            </section>
          </div>

          <h3 className="prewarehouse-home-reports-section-title">
            {t('shipyardPrewarehouse.home.reports.stockByShip.title')}
          </h3>
          <div data-testid="home-reports-stock-by-ship">
            <DataTable
              columns={stockColumns}
              data={data.stock_by_ship}
              rowKey={(row) => `ship:${row.ship_no ?? ''}`}
              emptyMessage={t('shipyardPrewarehouse.home.reports.stockByShip.empty')}
              exportable={false}
            />
          </div>

          <h3 className="prewarehouse-home-reports-section-title">
            {t('shipyardPrewarehouse.home.reports.locations.title')}
          </h3>
          <div data-testid="home-reports-locations">
            <DataTable
              columns={locationColumns}
              data={data.locations}
              rowKey={(row) => `location:${row.actual_storage_location ?? ''}`}
              emptyMessage={t('shipyardPrewarehouse.home.reports.locations.empty')}
              exportable={false}
            />
          </div>

          <h3 className="prewarehouse-home-reports-section-title">
            {t('shipyardPrewarehouse.home.reports.exceptions.title')}
          </h3>
          <div
            className="prewarehouse-home-metrics prewarehouse-home-reports-exception-totals"
            data-testid="home-reports-exceptions"
          >
            <ReportMetric
              label={t('shipyardPrewarehouse.home.reports.exceptions.total')}
              value={data.inbound_exceptions.total}
              testId="home-reports-exception-total"
            />
            <ReportMetric
              label={t('shipyardPrewarehouse.home.reports.exceptions.open')}
              value={data.inbound_exceptions.open_count}
              testId="home-reports-exception-open"
            />
            <ReportMetric
              label={t('shipyardPrewarehouse.home.reports.exceptions.processed')}
              value={data.inbound_exceptions.processed_count}
              testId="home-reports-exception-processed"
            />
          </div>
          <div data-testid="home-reports-exceptions-by-type">
            <DataTable
              columns={exceptionColumns}
              data={exceptionRows}
              rowKey="type"
              emptyMessage={t('shipyardPrewarehouse.home.reports.exceptions.empty')}
              exportable={false}
            />
          </div>
        </>
      )}
    </section>
  );
}

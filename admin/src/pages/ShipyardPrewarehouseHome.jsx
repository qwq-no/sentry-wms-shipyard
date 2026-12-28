import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../auth.jsx';
import { useWarehouse } from '../warehouse.jsx';
import PageHeader from '../components/PageHeader.jsx';
import PrewarehouseReportsOverviewSection from '../components/PrewarehouseReportsOverviewSection.jsx';
import { formatQuantity } from '../utils/shipyardDisplay.js';
import {
  HOME_DAILY_NEED_APPLICATION_STATUSES,
  HOME_DAILY_NEED_PROGRESS_STATUSES,
  HOME_EXCEPTION_LOADERS,
  HOME_EXCEPTION_TYPES,
  HOME_OUTBOUND_LOGISTICS_STATUSES,
  loadDailyNeedsSummary,
  loadInboundWaiting,
  loadOutboundSummary,
  loadStockSummary,
} from '../utils/shipyardHome.js';

const ARRIVALS_PATH = '/shipyard-prewarehouse';
const LOCATIONS_PATH = '/shipyard-prewarehouse/locations';
const COUNTING_PATH = '/shipyard-prewarehouse/counting';
const EXCEPTIONS_PATH = '/shipyard-prewarehouse/inbound-exceptions';
const OUTBOUND_PATH = '/shipyard-prewarehouse/outbound';
const DAILY_NEEDS_PATH = '/shipyard-prewarehouse/daily-needs';

const EMPTY_RESOURCE = {
  status: 'idle',
  data: null,
  updatedAt: null,
};

function noopRetry() {}

function useHomeResource({ enabled, warehouseId, refreshTick, load }) {
  const [retryTick, setRetryTick] = useState(0);
  const [state, setState] = useState({
    warehouseId: null,
    ...EMPTY_RESOURCE,
  });

  useEffect(() => {
    if (!enabled || warehouseId == null) return undefined;
    const controller = new AbortController();
    let active = true;
    const requestWarehouseId = warehouseId;

    Promise.resolve().then(async () => {
      if (!active || controller.signal.aborted) return;
      setState((previous) => ({
        warehouseId: requestWarehouseId,
        status: 'loading',
        data: previous.warehouseId === requestWarehouseId ? previous.data : null,
        updatedAt: previous.warehouseId === requestWarehouseId ? previous.updatedAt : null,
      }));
      try {
        const data = await load({
          warehouseId: requestWarehouseId,
          signal: controller.signal,
        });
        if (!active || controller.signal.aborted) return;
        setState({
          warehouseId: requestWarehouseId,
          status: 'success',
          data,
          updatedAt: Date.now(),
        });
      } catch (error) {
        if (!active || controller.signal.aborted || error?.name === 'AbortError') return;
        setState({
          warehouseId: requestWarehouseId,
          status: 'error',
          data: null,
          updatedAt: null,
        });
      }
    });

    return () => {
      active = false;
      controller.abort();
    };
  }, [enabled, warehouseId, refreshTick, retryTick, load]);

  const retry = () => setRetryTick((value) => value + 1);
  if (!enabled || warehouseId == null) {
    return { ...EMPTY_RESOURCE, retry: noopRetry };
  }
  if (state.warehouseId !== warehouseId) {
    return { status: 'loading', data: null, updatedAt: null, retry };
  }
  return { ...state, retry };
}

function formatUpdatedAt(timestamp) {
  if (!timestamp) return '—';
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '—';
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function LoadingNotice({ t }) {
  return (
    <div className="shipyard-notice prewarehouse-home-loading" role="status">
      {t('shipyardPrewarehouse.home.loading')}
    </div>
  );
}

function ModuleError({ t, onRetry }) {
  return (
    <div className="shipyard-notice shipyard-notice-error prewarehouse-home-error" role="alert">
      <span>
        <strong className="prewarehouse-home-error-value">—</strong>
        {' '}
        {t('shipyardPrewarehouse.home.loadError')}
      </span>
      <button type="button" className="btn btn-sm" onClick={onRetry}>
        {t('shipyardPrewarehouse.home.retry')}
      </button>
    </div>
  );
}

function PanelHeader({ titleId, title, linkTo, linkLabel }) {
  return (
    <div className="prewarehouse-home-panel-head">
      <h2 id={titleId}>{title}</h2>
      {linkTo && (
        <Link className="prewarehouse-home-panel-link" to={linkTo}>
          {linkLabel}
        </Link>
      )}
    </div>
  );
}

function MetricLink({ to, label, value, testId, quantity = false }) {
  return (
    <Link className="prewarehouse-home-metric" to={to} data-testid={testId}>
      <span className="prewarehouse-home-metric-label">{label}</span>
      <strong
        className={`prewarehouse-home-metric-value${quantity ? ' is-quantity' : ''}`}
        data-testid={`${testId}-value`}
      >
        {value}
      </strong>
    </Link>
  );
}

function ExceptionMetric({ t, type, state }) {
  const label = t(`shipyardPrewarehouse.home.exceptions.types.${type}`);
  const testId = `home-exception-${type}`;
  if (state.status === 'success') {
    return (
      <MetricLink
        to={EXCEPTIONS_PATH}
        label={label}
        value={state.data}
        testId={testId}
      />
    );
  }
  return (
    <div
      className={`prewarehouse-home-metric${state.status === 'error' ? ' is-error' : ' is-loading'}`}
      data-testid={testId}
      aria-busy={state.status === 'loading'}
      role={state.status === 'error' ? 'alert' : undefined}
    >
      <span className="prewarehouse-home-metric-label">{label}</span>
      <strong className="prewarehouse-home-metric-value">
        {state.status === 'error' ? '—' : '…'}
      </strong>
      {state.status === 'error' && (
        <button type="button" className="btn btn-sm prewarehouse-home-inline-retry" onClick={state.retry}>
          {t('shipyardPrewarehouse.home.retry')}
        </button>
      )}
    </div>
  );
}

function QuickLinks({ t, canInbound, canOutbound }) {
  return (
    <section className="prewarehouse-home-quick" aria-labelledby="prewarehouse-home-quick-title">
      <h2 id="prewarehouse-home-quick-title">{t('shipyardPrewarehouse.home.quick.title')}</h2>
      <div className="prewarehouse-home-quick-grid">
        {canInbound && (
          <>
            <Link className="prewarehouse-home-quick-link" to={ARRIVALS_PATH}>
              {t('shipyardPrewarehouse.home.quick.arrivals')}
            </Link>
            <Link className="prewarehouse-home-quick-link" to={LOCATIONS_PATH}>
              {t('shipyardPrewarehouse.home.quick.locations')}
            </Link>
            <Link className="prewarehouse-home-quick-link" to={COUNTING_PATH}>
              {t('shipyardPrewarehouse.home.quick.counting')}
            </Link>
            <Link className="prewarehouse-home-quick-link" to={EXCEPTIONS_PATH}>
              {t('shipyardPrewarehouse.home.quick.inboundExceptions')}
            </Link>
          </>
        )}
        {canOutbound && (
          <>
            <Link className="prewarehouse-home-quick-link" to={OUTBOUND_PATH}>
              {t('shipyardPrewarehouse.home.quick.outbound')}
            </Link>
            <Link className="prewarehouse-home-quick-link" to={DAILY_NEEDS_PATH}>
              {t('shipyardPrewarehouse.home.quick.dailyNeeds')}
            </Link>
          </>
        )}
      </div>
    </section>
  );
}

function isolatedWarehouseAvailable(warehouses, warehouseId) {
  if (warehouseId == null) return false;
  if (!Array.isArray(warehouses)) return true;
  return warehouses.some((item) => (item?.warehouse_id ?? item?.id) === warehouseId);
}

export default function ShipyardPrewarehouseHome() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const { warehouses, warehouseId, warehouse } = useWarehouse();
  const [refreshTick, setRefreshTick] = useState(0);

  const allowedPages = Array.isArray(user?.allowed_pages) ? user.allowed_pages : [];
  const isAdmin = user?.role === 'ADMIN';
  const canInbound = isAdmin || allowedPages.includes('inbound');
  const canOutbound = isAdmin || allowedPages.includes('shipyard-outbound');
  const hasAccess = canInbound || canOutbound;
  const hasWarehouse = isolatedWarehouseAvailable(warehouses, warehouseId);
  const requestsEnabled = hasAccess && hasWarehouse;

  const stock = useHomeResource({
    enabled: requestsEnabled && canInbound,
    warehouseId,
    refreshTick,
    load: loadStockSummary,
  });
  const waiting = useHomeResource({
    enabled: requestsEnabled && canInbound,
    warehouseId,
    refreshTick,
    load: loadInboundWaiting,
  });
  const exceptionNotArrived = useHomeResource({
    enabled: requestsEnabled && canInbound,
    warehouseId,
    refreshTick,
    load: HOME_EXCEPTION_LOADERS.NOT_ARRIVED,
  });
  const exceptionShort = useHomeResource({
    enabled: requestsEnabled && canInbound,
    warehouseId,
    refreshTick,
    load: HOME_EXCEPTION_LOADERS.SHORT,
  });
  const exceptionOver = useHomeResource({
    enabled: requestsEnabled && canInbound,
    warehouseId,
    refreshTick,
    load: HOME_EXCEPTION_LOADERS.OVER,
  });
  const exceptionUnexpected = useHomeResource({
    enabled: requestsEnabled && canInbound,
    warehouseId,
    refreshTick,
    load: HOME_EXCEPTION_LOADERS.UNEXPECTED,
  });
  const outbound = useHomeResource({
    enabled: requestsEnabled && canOutbound,
    warehouseId,
    refreshTick,
    load: loadOutboundSummary,
  });
  const dailyNeeds = useHomeResource({
    enabled: requestsEnabled && canOutbound,
    warehouseId,
    refreshTick,
    load: loadDailyNeedsSummary,
  });

  const exceptionStates = {
    NOT_ARRIVED: exceptionNotArrived,
    SHORT: exceptionShort,
    OVER: exceptionOver,
    UNEXPECTED: exceptionUnexpected,
  };
  const resources = [
    stock,
    waiting,
    exceptionNotArrived,
    exceptionShort,
    exceptionOver,
    exceptionUnexpected,
    outbound,
    dailyNeeds,
  ];
  const lastUpdatedAt = resources.reduce(
    (latest, resource) => Math.max(latest, resource.updatedAt || 0),
    0,
  );

  const currentWarehouse = warehouse
    || (Array.isArray(warehouses)
      ? warehouses.find((item) => (item?.warehouse_id ?? item?.id) === warehouseId)
      : null);
  const warehouseName = currentWarehouse?.warehouse_name
    || currentWarehouse?.name
    || currentWarehouse?.warehouse_code
    || currentWarehouse?.code
    || '—';

  const exceptionSuccessCount = HOME_EXCEPTION_TYPES
    .filter((type) => exceptionStates[type].status === 'success').length;
  const exceptionsAllLoaded = exceptionSuccessCount === HOME_EXCEPTION_TYPES.length;
  const exceptionsAllZero = exceptionsAllLoaded
    && HOME_EXCEPTION_TYPES.every((type) => exceptionStates[type].data === 0);
  const exceptionsAnyLoading = HOME_EXCEPTION_TYPES
    .some((type) => exceptionStates[type].status === 'loading');
  const outboundAllZero = outbound.data
    && outbound.data.pending === 0
    && outbound.data.partial === 0
    && HOME_OUTBOUND_LOGISTICS_STATUSES
      .every((status) => outbound.data.logistics?.[status] === 0);

  return (
    <div className="shipyard-page prewarehouse-home" data-testid="prewarehouse-home">
      <PageHeader title={t('shipyardPrewarehouse.home.title')}>
        {hasAccess && (
          <button
            type="button"
            className="btn btn-primary"
            data-testid="home-refresh"
            disabled={!hasWarehouse}
            onClick={() => setRefreshTick((value) => value + 1)}
          >
            {t('shipyardPrewarehouse.home.refresh')}
          </button>
        )}
      </PageHeader>

      <section className="prewarehouse-home-hero" aria-labelledby="prewarehouse-home-warehouse">
        <div className="prewarehouse-home-hero-copy">
          <span className="prewarehouse-home-eyebrow">
            {t('shipyardPrewarehouse.home.warehouseLabel')}
          </span>
          <h2 id="prewarehouse-home-warehouse" data-testid="home-warehouse-name">
            {hasAccess ? warehouseName : '—'}
          </h2>
          <p>{t('shipyardPrewarehouse.home.subtitle')}</p>
        </div>
        <div className="prewarehouse-home-updated">
          <span>{t('shipyardPrewarehouse.home.lastUpdated')}</span>
          <strong data-testid="home-last-updated">{formatUpdatedAt(lastUpdatedAt)}</strong>
        </div>
      </section>

      {!hasAccess && (
        <div
          className="shipyard-notice shipyard-notice-warning prewarehouse-home-empty-state"
          role="status"
          data-testid="home-no-access"
        >
          {t('shipyardPrewarehouse.home.noAccess')}
        </div>
      )}

      {hasAccess && !hasWarehouse && (
        <div
          className="shipyard-notice shipyard-notice-warning prewarehouse-home-empty-state"
          role="status"
          data-testid="home-no-warehouse"
        >
          {t('shipyardPrewarehouse.home.noWarehouse')}
        </div>
      )}

      {requestsEnabled && (
        <>
          <div className="prewarehouse-home-grid">
            {canInbound && (
              <>
                <section
                  className="prewarehouse-home-panel prewarehouse-home-stock"
                  aria-labelledby="prewarehouse-home-stock-title"
                  data-testid="home-stock-section"
                >
                  <PanelHeader
                    titleId="prewarehouse-home-stock-title"
                    title={t('shipyardPrewarehouse.home.stock.title')}
                    linkTo={stock.data ? LOCATIONS_PATH : null}
                    linkLabel={t('shipyardPrewarehouse.home.stock.open')}
                  />
                  {stock.status === 'error' ? (
                    <ModuleError t={t} onRetry={stock.retry} />
                  ) : stock.data ? (
                    <>
                      <div className="prewarehouse-home-metrics prewarehouse-home-metrics-stock">
                        <MetricLink
                          to={LOCATIONS_PATH}
                          label={t('shipyardPrewarehouse.home.stock.objectCount')}
                          value={stock.data.objectCount}
                          testId="home-stock-objects"
                        />
                        <MetricLink
                          to={LOCATIONS_PATH}
                          label={t('shipyardPrewarehouse.home.stock.bucketCount')}
                          value={stock.data.bucketCount}
                          testId="home-stock-buckets"
                        />
                        <MetricLink
                          to={LOCATIONS_PATH}
                          label={t('shipyardPrewarehouse.home.stock.remainingTotal')}
                          value={formatQuantity(stock.data.remainingTotal)}
                          testId="home-stock-remaining"
                          quantity
                        />
                        <MetricLink
                          to={LOCATIONS_PATH}
                          label={t('shipyardPrewarehouse.home.stock.actualTotal')}
                          value={formatQuantity(stock.data.actualTotal)}
                          testId="home-stock-actual"
                          quantity
                        />
                      </div>
                      {stock.data.objectCount === 0 && (
                        <p className="prewarehouse-home-empty-note">
                          {t('shipyardPrewarehouse.home.stock.empty')}
                        </p>
                      )}
                    </>
                  ) : (
                    <LoadingNotice t={t} />
                  )}
                </section>

                <section
                  className="prewarehouse-home-panel prewarehouse-home-waiting"
                  aria-labelledby="prewarehouse-home-waiting-title"
                  data-testid="home-inbound-waiting-section"
                >
                  <PanelHeader
                    titleId="prewarehouse-home-waiting-title"
                    title={t('shipyardPrewarehouse.home.inboundWaiting.title')}
                    linkTo={waiting.data ? COUNTING_PATH : null}
                    linkLabel={t('shipyardPrewarehouse.home.inboundWaiting.open')}
                  />
                  {waiting.status === 'error' ? (
                    <ModuleError t={t} onRetry={waiting.retry} />
                  ) : waiting.data ? (
                    <>
                      <Link
                        className="prewarehouse-home-metric prewarehouse-home-waiting-card"
                        to={COUNTING_PATH}
                        data-testid="home-inbound-pending"
                      >
                        <span className="prewarehouse-home-metric-label">
                          {t('shipyardPrewarehouse.home.inboundWaiting.pending')}
                        </span>
                        <strong
                          className="prewarehouse-home-metric-value"
                          data-testid="home-inbound-pending-value"
                        >
                          {waiting.data.pending}
                        </strong>
                        <span className="prewarehouse-home-metric-note">
                          {t('shipyardPrewarehouse.home.inboundWaiting.breakdown', {
                            notStarted: waiting.data.notStarted,
                            open: waiting.data.open,
                          })}
                        </span>
                      </Link>
                      {waiting.data.pending === 0 && (
                        <p className="prewarehouse-home-empty-note">
                          {t('shipyardPrewarehouse.home.inboundWaiting.empty')}
                        </p>
                      )}
                    </>
                  ) : (
                    <LoadingNotice t={t} />
                  )}
                </section>
              </>
            )}

            {canInbound && (
              <section
                className="prewarehouse-home-panel prewarehouse-home-exceptions"
                aria-labelledby="prewarehouse-home-exceptions-title"
                data-testid="home-exceptions-section"
              >
                <PanelHeader
                  titleId="prewarehouse-home-exceptions-title"
                  title={t('shipyardPrewarehouse.home.exceptions.title')}
                  linkTo={exceptionSuccessCount > 0 ? EXCEPTIONS_PATH : null}
                  linkLabel={t('shipyardPrewarehouse.home.exceptions.open')}
                />
                <div className="prewarehouse-home-metrics prewarehouse-home-metrics-2">
                  {HOME_EXCEPTION_TYPES.map((type) => (
                    <ExceptionMetric
                      key={type}
                      t={t}
                      type={type}
                      state={exceptionStates[type]}
                    />
                  ))}
                </div>
                {exceptionsAnyLoading && (
                  <span className="sr-only" role="status">
                    {t('shipyardPrewarehouse.home.loading')}
                  </span>
                )}
                {exceptionsAllZero && (
                  <p className="prewarehouse-home-empty-note">
                    {t('shipyardPrewarehouse.home.exceptions.empty')}
                  </p>
                )}
              </section>
            )}

            {canOutbound && (
              <section
                className="prewarehouse-home-panel prewarehouse-home-outbound"
                aria-labelledby="prewarehouse-home-outbound-title"
                data-testid="home-outbound-section"
              >
                <PanelHeader
                  titleId="prewarehouse-home-outbound-title"
                  title={t('shipyardPrewarehouse.home.outbound.title')}
                  linkTo={outbound.data ? OUTBOUND_PATH : null}
                  linkLabel={t('shipyardPrewarehouse.home.outbound.open')}
                />
                {outbound.status === 'error' ? (
                  <ModuleError t={t} onRetry={outbound.retry} />
                ) : outbound.data ? (
                  <>
                    <div className="prewarehouse-home-metrics prewarehouse-home-metrics-outbound">
                      <MetricLink
                        to={OUTBOUND_PATH}
                        label={t('shipyardPrewarehouse.home.outbound.pending')}
                        value={outbound.data.pending}
                        testId="home-outbound-PENDING"
                      />
                      <MetricLink
                        to={OUTBOUND_PATH}
                        label={t('shipyardPrewarehouse.home.outbound.partial')}
                        value={outbound.data.partial}
                        testId="home-outbound-PARTIAL"
                      />
                      {HOME_OUTBOUND_LOGISTICS_STATUSES.map((status) => (
                        <MetricLink
                          key={status}
                          to={OUTBOUND_PATH}
                          label={t(`shipyardPrewarehouse.home.outbound.logistics.${status}`)}
                          value={outbound.data.logistics?.[status] ?? 0}
                          testId={`home-outbound-logistics-${status}`}
                        />
                      ))}
                    </div>
                    {outboundAllZero && (
                      <p className="prewarehouse-home-empty-note">
                        {t('shipyardPrewarehouse.home.outbound.empty')}
                      </p>
                    )}
                  </>
                ) : (
                  <LoadingNotice t={t} />
                )}
              </section>
            )}

            {canOutbound && (
              <section
                className="prewarehouse-home-panel prewarehouse-home-daily-needs"
                aria-labelledby="prewarehouse-home-daily-needs-title"
                data-testid="home-daily-needs-section"
              >
                <PanelHeader
                  titleId="prewarehouse-home-daily-needs-title"
                  title={t('shipyardPrewarehouse.home.dailyNeeds.title')}
                  linkTo={dailyNeeds.data ? DAILY_NEEDS_PATH : null}
                  linkLabel={t('shipyardPrewarehouse.home.dailyNeeds.open')}
                />
                {dailyNeeds.status === 'error' ? (
                  <ModuleError t={t} onRetry={dailyNeeds.retry} />
                ) : dailyNeeds.data ? (
                  <>
                    <p
                      className="prewarehouse-home-daily-total"
                      data-testid="home-daily-needs-total"
                    >
                      {t('shipyardPrewarehouse.home.dailyNeeds.total', {
                        total: dailyNeeds.data.total,
                      })}
                    </p>
                    <h3
                      className="prewarehouse-home-daily-group-title"
                      id="prewarehouse-home-daily-application-title"
                    >
                      {t('shipyardPrewarehouse.home.dailyNeeds.applicationTitle')}
                    </h3>
                    <div
                      className="prewarehouse-home-metrics prewarehouse-home-metrics-daily-application"
                      role="group"
                      aria-labelledby="prewarehouse-home-daily-application-title"
                    >
                      {HOME_DAILY_NEED_APPLICATION_STATUSES.map((status) => (
                        <MetricLink
                          key={status}
                          to={DAILY_NEEDS_PATH}
                          label={t(`shipyardPrewarehouse.home.dailyNeeds.application.${status}`)}
                          value={dailyNeeds.data.applicationStatus[status]}
                          testId={`home-daily-application-${status}`}
                        />
                      ))}
                    </div>
                    <h3
                      className="prewarehouse-home-daily-group-title"
                      id="prewarehouse-home-daily-progress-title"
                    >
                      {t('shipyardPrewarehouse.home.dailyNeeds.progressTitle')}
                    </h3>
                    <div
                      className="prewarehouse-home-metrics prewarehouse-home-metrics-daily-progress"
                      role="group"
                      aria-labelledby="prewarehouse-home-daily-progress-title"
                    >
                      {HOME_DAILY_NEED_PROGRESS_STATUSES.map((status) => (
                        <MetricLink
                          key={status}
                          to={DAILY_NEEDS_PATH}
                          label={t(`shipyardPrewarehouse.home.dailyNeeds.progress.${status}`)}
                          value={dailyNeeds.data.approvedOutboundProgress[status]}
                          testId={`home-daily-progress-${status}`}
                        />
                      ))}
                    </div>
                    {dailyNeeds.data.total === 0 && (
                      <p className="prewarehouse-home-empty-note">
                        {t('shipyardPrewarehouse.home.dailyNeeds.empty')}
                      </p>
                    )}
                  </>
                ) : (
                  <LoadingNotice t={t} />
                )}
              </section>
            )}
          </div>

          <PrewarehouseReportsOverviewSection
            enabled={requestsEnabled}
            warehouseId={warehouseId}
            refreshTick={refreshTick}
          />

          <QuickLinks t={t} canInbound={canInbound} canOutbound={canOutbound} />

          <section
            className="prewarehouse-home-future"
            aria-labelledby="prewarehouse-home-future-title"
            data-testid="home-future-note"
          >
            <span className="prewarehouse-home-future-label" id="prewarehouse-home-future-title">
              {t('shipyardPrewarehouse.home.future.title')}
            </span>
            <p>{t('shipyardPrewarehouse.home.future.description')}</p>
          </section>
        </>
      )}
    </div>
  );
}

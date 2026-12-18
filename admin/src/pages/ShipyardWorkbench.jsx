import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import { useWarehouse } from '../warehouse.jsx';
import { friendlyError } from '../utils/friendlyError.js';
import { NAV, canSeeItem } from '../navigation.js';
import PageHeader from '../components/PageHeader.jsx';

// B99: one read-only endpoint supplies every number on the page, scoped to the
// selected warehouse. The workbench never calls the old multi-endpoint WMS
// dashboard APIs.
const SUMMARY_PATH = '/shipyard/workbench/summary';

// F100 quick links. Visibility is decided by the NAV item for the same route,
// so the workbench can never expose an entry the sidebar would hide.
const QUICK_LINKS = [
  { to: '/shipyard-inbound', labelKey: 'shipyardWorkbench.quick.inbound' },
  { to: '/shipyard-acceptance', labelKey: 'shipyardWorkbench.quick.acceptance' },
  { to: '/shipyard-outbound', labelKey: 'shipyardWorkbench.quick.outbound' },
  { to: '/shipyard-inventory', labelKey: 'shipyardWorkbench.quick.inventory' },
  { to: '/shipyard-reports', labelKey: 'shipyardWorkbench.quick.reports' },
];

const NAV_ITEMS = NAV.flatMap((group) => group.items);

function countOf(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

/**
 * Single summary fetch. The effect is keyed on the warehouse + retry nonce; a
 * late answer for a previous warehouse is discarded (same shape as F85's
 * report sections), and a caller that switches warehouse remounts this page.
 */
function useWorkbenchSummary(warehouseId, fallback) {
  const [state, setState] = useState({ key: '', data: null, error: '' });
  const [nonce, setNonce] = useState(0);
  const key = `${warehouseId}|${nonce}`;

  useEffect(() => {
    if (!warehouseId) return undefined;
    let cancelled = false;
    const requestKey = `${warehouseId}|${nonce}`;
    const url = `${SUMMARY_PATH}?warehouse_id=${warehouseId}`;
    // Deferred one microtask so the fetch and its setState do not run inside
    // the effect body itself.
    Promise.resolve().then(() => {
      if (cancelled) return;
      api.get(url)
        .then(async (response) => {
          if (cancelled) return;
          if (!response?.ok) {
            let body = null;
            try {
              body = await response.json();
            } catch {
              body = null;
            }
            if (cancelled) return;
            setState({ key: requestKey, data: null, error: friendlyError(body, fallback) });
            return;
          }
          let data = null;
          try {
            data = await response.json();
          } catch {
            data = null;
          }
          if (cancelled) return;
          setState({ key: requestKey, data: data || {}, error: '' });
        })
        .catch(() => {
          if (cancelled) return;
          setState({ key: requestKey, data: null, error: fallback });
        });
    });
    return () => {
      cancelled = true;
    };
  }, [warehouseId, nonce, fallback]);

  return {
    data: state.key === key && !state.error ? state.data : null,
    error: state.key === key ? state.error : '',
    loading: state.key !== key,
    retry: () => setNonce((value) => value + 1),
  };
}

function NumberCard({ testId, label, value }) {
  return (
    <div className="workbench-card" data-testid={testId}>
      <div className="workbench-card-label">{label}</div>
      <div className="workbench-card-value">{value}</div>
    </div>
  );
}

export default function ShipyardWorkbench() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const { warehouseId } = useWarehouse();
  const fallback = t('shipyardWorkbench.errors.generic');
  const summary = useWorkbenchSummary(warehouseId, fallback);
  const [showExceptionDetail, setShowExceptionDetail] = useState(false);

  const payload = summary.data || {};
  const pendingReceiving = countOf(payload.pending_receiving_tickets);
  const pendingOutbound = countOf(payload.pending_outbound_tickets);
  const shortageTickets = countOf(payload.shortage_tickets);
  const openReceiptExceptions = countOf(payload.open_receipt_exceptions);
  const quarantinedTickets = countOf(payload.quarantined_tickets);
  const activeReversals = countOf(payload.active_reversals);
  const openExceptionTotal = countOf(payload.open_exception_total);
  const overdueReceiving = countOf(payload.overdue_receiving_tickets);

  const quickLinks = QUICK_LINKS.filter(({ to }) => {
    const item = NAV_ITEMS.find((candidate) => candidate.to === to);
    return !!item && canSeeItem(item, user);
  });

  return (
    <div className="workbench-page">
      <PageHeader title={t('shipyardWorkbench.title')} hideTitle />

      {!warehouseId ? (
        <div className="workbench-empty" data-testid="workbench-warehouse-required">
          {t('shipyardWorkbench.warehouseRequired')}
        </div>
      ) : (
        <section className="settings-section" data-testid="workbench-overview">
          <h2 className="workbench-section-title">{t('shipyardWorkbench.sections.overview')}</h2>
          {summary.loading ? (
            <div className="workbench-muted" data-testid="workbench-loading">
              {t('common.loading')}
            </div>
          ) : summary.error ? (
            <div role="alert" className="form-error workbench-alert">
              <div>{summary.error}</div>
              <button type="button" className="btn btn-sm" onClick={summary.retry}>
                {t('common.retry')}
              </button>
            </div>
          ) : (
            <>
              {overdueReceiving > 0 && (
                <div className="workbench-overdue" data-testid="workbench-overdue">
                  <span>{t('shipyardWorkbench.overdue')}</span>
                  <strong>{overdueReceiving}</strong>
                </div>
              )}
              <div className="workbench-cards">
                <NumberCard
                  testId="workbench-card-pending-receiving"
                  label={t('shipyardWorkbench.cards.pendingReceiving')}
                  value={pendingReceiving}
                />
                <NumberCard
                  testId="workbench-card-pending-outbound"
                  label={t('shipyardWorkbench.cards.pendingOutbound')}
                  value={pendingOutbound}
                />
                <NumberCard
                  testId="workbench-card-shortage"
                  label={t('shipyardWorkbench.cards.shortage')}
                  value={shortageTickets}
                />
                <div className="workbench-card" data-testid="workbench-card-open-exceptions">
                  <div className="workbench-card-label">
                    {t('shipyardWorkbench.cards.openExceptions')}
                  </div>
                  <div className="workbench-card-value">{openExceptionTotal}</div>
                  <button
                    type="button"
                    className="btn btn-sm workbench-card-toggle"
                    aria-expanded={showExceptionDetail}
                    onClick={() => setShowExceptionDetail((value) => !value)}
                  >
                    {showExceptionDetail
                      ? t('shipyardWorkbench.exceptions.collapse')
                      : t('shipyardWorkbench.exceptions.expand')}
                  </button>
                  {showExceptionDetail && (
                    <div
                      className="workbench-exception-detail"
                      data-testid="workbench-exception-detail"
                    >
                      <div className="workbench-exception-row">
                        <span>{t('shipyardWorkbench.exceptions.receiptExceptions')}</span>
                        <span>{openReceiptExceptions}</span>
                      </div>
                      <div className="workbench-exception-row">
                        <span>{t('shipyardWorkbench.exceptions.quarantinedTickets')}</span>
                        <span>{quarantinedTickets}</span>
                      </div>
                      <div className="workbench-exception-row">
                        <span>{t('shipyardWorkbench.exceptions.activeReversals')}</span>
                        <span>{activeReversals}</span>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </>
          )}
        </section>
      )}

      <section className="settings-section" data-testid="workbench-shortcuts">
        <h2 className="workbench-section-title">{t('shipyardWorkbench.sections.shortcuts')}</h2>
        {quickLinks.length === 0 ? (
          <div className="workbench-muted">{t('shipyardWorkbench.shortcutsEmpty')}</div>
        ) : (
          <div className="workbench-quick-links">
            {quickLinks.map(({ to, labelKey }) => (
              <Link key={to} to={to} className="btn btn-sm workbench-quick-link">
                {t(labelKey)}
              </Link>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

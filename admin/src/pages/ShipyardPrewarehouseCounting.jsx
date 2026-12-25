import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../api.js';
import DataTable from '../components/DataTable.jsx';
import Modal from '../components/Modal.jsx';
import PageHeader from '../components/PageHeader.jsx';
import { formatQuantity } from '../utils/shipyardDisplay.js';
import { useWarehouse } from '../warehouse.jsx';

const POLL_INTERVAL_MS = 5000;
const LIST_PAGE_SIZE = 50;
const DELIVERY_NOTES_PATH = '/shipyard/prewarehouse/counting/delivery-notes';
const SESSIONS_PATH = '/shipyard/prewarehouse/counting/sessions';
const CHECKLISTS_PATH = '/shipyard/prewarehouse/counting/checklists';

function isDocumentVisible() {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

function isActiveStatus(status) {
  return status === 'NOT_STARTED' || status === 'OPEN';
}

function hasActiveNotes(notes) {
  return Array.isArray(notes) && notes.some((note) => isActiveStatus(note?.status));
}

function deliveryNotesQuery(warehouseId) {
  return `${DELIVERY_NOTES_PATH}?warehouse_id=${encodeURIComponent(warehouseId)}`;
}

function checklistsQuery(warehouseId, offset) {
  const params = new URLSearchParams({
    warehouse_id: String(warehouseId),
    limit: String(LIST_PAGE_SIZE),
    offset: String(offset),
  });
  return `${CHECKLISTS_PATH}?${params.toString()}`;
}

function formatDateTime(value, withSeconds = false) {
  if (value === null || value === undefined || value === '') return '—';
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) return String(value);
  const pad = (number) => String(number).padStart(2, '0');
  const base = `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} `
    + `${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
  return withSeconds ? `${base}:${pad(parsed.getSeconds())}` : base;
}

function textOrDash(value) {
  if (value === null || value === undefined || value === '') return '—';
  return String(value);
}

function countOrDash(value) {
  if (value === null || value === undefined || value === '') return '—';
  return String(value);
}

function countSummary(registered, unregistered, total) {
  return `${countOrDash(registered)} / ${countOrDash(unregistered)} / ${countOrDash(total)}`;
}

function shipNosText(value) {
  if (!Array.isArray(value) || value.length === 0) return '—';
  return value.map((shipNo) => textOrDash(shipNo)).join('、');
}

function statusLabel(status, t) {
  if (!status) return '—';
  return t(`shipyardPrewarehouse.counting.progress.status.${status}`, {
    defaultValue: String(status),
  });
}

function outcomeLabel(outcome, t) {
  if (!outcome) return '—';
  return t(`shipyardPrewarehouse.counting.checklists.outcomes.${outcome}`, {
    defaultValue: String(outcome),
  });
}

function StatusBadge({ status, t }) {
  return (
    <span className={`prewarehouse-counting-status is-${String(status || 'unknown').toLowerCase()}`}>
      {statusLabel(status, t)}
    </span>
  );
}

function OutcomeBadge({ outcome, t }) {
  const code = String(outcome || 'unknown').toLowerCase();
  return (
    <span className={`prewarehouse-counting-outcome is-${code}`}>
      {outcomeLabel(outcome, t)}
    </span>
  );
}

function DetailField({ label, value, mono = false }) {
  return (
    <div className="prewarehouse-detail-field">
      <span className="detail-label">{label}</span>
      <span className={`prewarehouse-detail-value${mono ? ' mono' : ''}`}>{value}</span>
    </div>
  );
}

function SessionSummary({ session, t }) {
  return (
    <section className="prewarehouse-detail-section">
      <h3>{t('shipyardPrewarehouse.counting.progress.detail.summaryTitle')}</h3>
      <div className="prewarehouse-detail-grid prewarehouse-counting-summary-grid">
        <DetailField
          label={t('shipyardPrewarehouse.counting.progress.detail.fields.deliveryNoteNo')}
          value={textOrDash(session?.delivery_note_no)}
          mono
        />
        <DetailField
          label={t('shipyardPrewarehouse.counting.progress.detail.fields.status')}
          value={<StatusBadge status={session?.status} t={t} />}
        />
        <DetailField
          label={t('shipyardPrewarehouse.counting.progress.detail.fields.shipNos')}
          value={shipNosText(session?.ship_nos)}
        />
        <DetailField
          label={t('shipyardPrewarehouse.counting.progress.detail.fields.pallet')}
          value={countSummary(
            session?.pallet_registered,
            session?.pallet_unregistered,
            session?.pallet_total,
          )}
          mono
        />
        <DetailField
          label={t('shipyardPrewarehouse.counting.progress.detail.fields.pool')}
          value={countSummary(
            session?.pool_registered,
            session?.pool_unregistered,
            session?.pool_total,
          )}
          mono
        />
        <DetailField
          label={t('shipyardPrewarehouse.counting.progress.detail.fields.lines')}
          value={countSummary(
            session?.line_registered,
            session?.line_unregistered,
            session?.line_total,
          )}
          mono
        />
        <DetailField
          label={t('shipyardPrewarehouse.counting.progress.detail.fields.openedBy')}
          value={textOrDash(session?.opened_by)}
        />
        <DetailField
          label={t('shipyardPrewarehouse.counting.progress.detail.fields.openedAt')}
          value={formatDateTime(session?.opened_at)}
        />
        <DetailField
          label={t('shipyardPrewarehouse.counting.progress.detail.fields.closedBy')}
          value={textOrDash(session?.closed_by)}
        />
        <DetailField
          label={t('shipyardPrewarehouse.counting.progress.detail.fields.closedAt')}
          value={formatDateTime(session?.closed_at)}
        />
      </div>
    </section>
  );
}

function objectTitle(object, t) {
  if (object?.object_type === 'PALLET_GROUP') {
    return t('shipyardPrewarehouse.counting.progress.detail.palletObjectTitle', {
      palletNo: textOrDash(object.pallet_no),
    });
  }
  if (object?.object_type === 'POOL') {
    return t('shipyardPrewarehouse.counting.progress.detail.poolObjectTitle', {
      itemName: textOrDash(object?.item_name),
      specification: textOrDash(object?.specification),
    });
  }
  return t('shipyardPrewarehouse.counting.progress.detail.objectTypes.OTHER', {
    defaultValue: textOrDash(object?.object_id),
  });
}

function ObjectCard({ object, t }) {
  const objectType = object?.object_type === 'PALLET_GROUP'
    ? t('shipyardPrewarehouse.counting.progress.detail.objectTypes.PALLET_GROUP')
    : object?.object_type === 'POOL'
      ? t('shipyardPrewarehouse.counting.progress.detail.objectTypes.POOL')
      : textOrDash(object?.object_type);
  const registration = object?.registration || null;
  const actualByLine = new Map(
    (Array.isArray(registration?.lines) ? registration.lines : [])
      .map((line) => [line.line_id, line.actual_quantity]),
  );
  const lines = Array.isArray(object?.lines) ? object.lines : [];
  return (
    <article
      className="prewarehouse-counting-object"
      data-testid="prewarehouse-counting-object"
      data-object-id={object?.object_id || ''}
      data-registered={object?.registered ? 'true' : 'false'}
    >
      <div className="prewarehouse-counting-object-head">
        <div className="prewarehouse-counting-object-title">
          <span className="prewarehouse-counting-object-kind">{objectType}</span>
          <strong>{objectTitle(object, t)}</strong>
        </div>
        <span className="prewarehouse-counting-object-total">
          {t('shipyardPrewarehouse.counting.progress.detail.objectFields.lineCount')}
          {' '}
          {countOrDash(object?.item_count)}
          {' · '}
          {t('shipyardPrewarehouse.counting.progress.detail.objectFields.listedTotal')}
          {' '}
          {formatQuantity(object?.listed_quantity_total)}
        </span>
      </div>

      <div className="prewarehouse-counting-object-meta">
        <span>
          {t('shipyardPrewarehouse.counting.progress.detail.objectFields.shipNo')}
          {'：'}
          {textOrDash(object?.ship_no)}
        </span>
        {object?.object_type === 'PALLET_GROUP' && (
          <span>
            {t('shipyardPrewarehouse.counting.progress.detail.objectFields.palletDescription')}
            {'：'}
            {textOrDash(object?.pallet_description)}
          </span>
        )}
        {(object?.object_type === 'POOL'
          || (object?.item_name !== null && object?.item_name !== undefined && object?.item_name !== '')) && (
          <span>
            {t('shipyardPrewarehouse.counting.progress.detail.objectFields.itemName')}
            {'：'}
            {textOrDash(object?.item_name)}
          </span>
        )}
        {(object?.object_type === 'POOL'
          || (object?.specification !== null
            && object?.specification !== undefined
            && object?.specification !== '')) && (
          <span>
            {t('shipyardPrewarehouse.counting.progress.detail.objectFields.specification')}
            {'：'}
            {textOrDash(object?.specification)}
          </span>
        )}
      </div>

      {registration && (
        <div className="prewarehouse-counting-registration" data-testid="prewarehouse-counting-registration">
          <h4>{t('shipyardPrewarehouse.counting.progress.detail.registrationTitle')}</h4>
          <div className="prewarehouse-counting-registration-grid">
            <DetailField
              label={t('shipyardPrewarehouse.counting.progress.detail.registrationFields.actualLocation')}
              value={textOrDash(registration.actual_storage_location)}
            />
            <DetailField
              label={t('shipyardPrewarehouse.counting.progress.detail.registrationFields.recordedBy')}
              value={textOrDash(registration.recorded_by)}
            />
            <DetailField
              label={t('shipyardPrewarehouse.counting.progress.detail.registrationFields.recordedAt')}
              value={formatDateTime(registration.recorded_at, true)}
            />
          </div>
        </div>
      )}

      <div className="prewarehouse-counting-object-lines">
        <h4>{t('shipyardPrewarehouse.counting.progress.detail.expectedLinesTitle')}</h4>
        {lines.length === 0 ? (
          <div className="prewarehouse-muted">
            {t('shipyardPrewarehouse.counting.progress.detail.linesEmpty')}
          </div>
        ) : (
          <div className="shipyard-table-wrap">
            <table
              className="prewarehouse-counting-lines-table"
              data-testid="prewarehouse-counting-object-lines"
            >
              <thead>
                <tr>
                  <th>{t('shipyardPrewarehouse.counting.progress.detail.columns.drawingNo')}</th>
                  <th>{t('shipyardPrewarehouse.counting.progress.detail.columns.itemName')}</th>
                  <th>{t('shipyardPrewarehouse.counting.progress.detail.columns.unit')}</th>
                  <th className="prewarehouse-num">
                    {t('shipyardPrewarehouse.counting.progress.detail.columns.listedQuantity')}
                  </th>
                  <th className="prewarehouse-num">
                    {t('shipyardPrewarehouse.counting.progress.detail.columns.actualQuantity')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {lines.map((line) => (
                  <tr key={line.line_id}>
                    <td className="mono">{textOrDash(line.drawing_no)}</td>
                    <td>{textOrDash(line.item_name)}</td>
                    <td>{textOrDash(line.unit)}</td>
                    <td className="mono prewarehouse-num">
                      {formatQuantity(line.listed_quantity)}
                    </td>
                    <td className="mono prewarehouse-num">
                      {object?.registered ? formatQuantity(actualByLine.get(line.line_id)) : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </article>
  );
}

function ObjectSection({ title, emptyText, objects, testId, t }) {
  return (
    <section className="prewarehouse-detail-section" data-testid={testId}>
      <h3>{title}</h3>
      {objects.length === 0 ? (
        <div className="prewarehouse-muted">{emptyText}</div>
      ) : objects.map((object) => (
        <ObjectCard
          key={`${object?.object_type || 'object'}:${object?.object_id || 'unknown'}`}
          object={object}
          t={t}
        />
      ))}
    </section>
  );
}

function SessionDetailContent({ data, t }) {
  const session = data?.session || {};
  const objects = Array.isArray(data?.objects) ? data.objects : [];
  const unregistered = objects.filter((object) => !object?.registered);
  const registered = objects.filter((object) => object?.registered);
  return (
    <div data-testid="prewarehouse-counting-session-detail">
      <SessionSummary session={session} t={t} />
      <ObjectSection
        title={t('shipyardPrewarehouse.counting.progress.detail.unregisteredTitle', {
          count: unregistered.length,
        })}
        emptyText={t('shipyardPrewarehouse.counting.progress.detail.unregisteredEmpty')}
        objects={unregistered}
        testId="prewarehouse-counting-unregistered-objects"
        t={t}
      />
      <ObjectSection
        title={t('shipyardPrewarehouse.counting.progress.detail.registeredTitle', {
          count: registered.length,
        })}
        emptyText={t('shipyardPrewarehouse.counting.progress.detail.registeredEmpty')}
        objects={registered}
        testId="prewarehouse-counting-registered-objects"
        t={t}
      />
    </div>
  );
}

function SessionDetail({ detail, onClose, onRetry, t }) {
  return (
    <Modal
      title={t('shipyardPrewarehouse.counting.progress.detail.title', {
        deliveryNoteNo: detail.deliveryNoteNo,
      })}
      onClose={onClose}
      size="wide"
      footer={(
        <button type="button" className="btn" onClick={onClose}>
          {t('common.close')}
        </button>
      )}
    >
      <div data-testid="prewarehouse-counting-session-detail-root">
        {detail.loading && (
          <div className="prewarehouse-empty" role="status">
            {t('shipyardPrewarehouse.counting.progress.detail.loading')}
          </div>
        )}
        {detail.error && (
          <div className="prewarehouse-empty prewarehouse-detail-error" role="alert">
            <span>{detail.error}</span>
            <button type="button" className="btn btn-sm" onClick={onRetry}>
              {t('common.retry')}
            </button>
          </div>
        )}
        {detail.refreshError && (
          <div className="shipyard-notice shipyard-notice-error" role="alert">
            <span>{detail.refreshError}</span>
            <button type="button" className="btn btn-sm" onClick={onRetry}>
              {t('common.retry')}
            </button>
          </div>
        )}
        {detail.data && !detail.error && (
          <SessionDetailContent data={detail.data} t={t} />
        )}
      </div>
    </Modal>
  );
}

function ProgressPanel({ warehouseId }) {
  const { t } = useTranslation();
  const [progress, setProgress] = useState({
    loading: true,
    refreshing: false,
    data: null,
    error: '',
    refreshError: '',
    updatedAt: null,
  });
  const progressRef = useRef(progress);
  const [detail, setDetailState] = useState(null);
  const detailRef = useRef(null);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [isVisible, setIsVisible] = useState(isDocumentVisible);
  const detailRequestRef = useRef(0);
  const detailInFlightRef = useRef(false);
  const detailQueuedRef = useRef(null);

  const updateProgress = useCallback((next) => {
    progressRef.current = next;
    setProgress(next);
  }, []);

  const updateDetail = useCallback((next) => {
    detailRef.current = next;
    setDetailState(next);
  }, []);

  const detailErrorText = useCallback((current) => {
    return current?.data
      ? t('shipyardPrewarehouse.counting.progress.detail.refreshError')
      : t('shipyardPrewarehouse.counting.progress.detail.loadError');
  }, [t]);

  const runDetailRequest = useCallback(function run(requestId, sessionId) {
    if (detailRequestRef.current !== requestId) return Promise.resolve();
    if (detailInFlightRef.current) {
      detailQueuedRef.current = { requestId, sessionId };
      return Promise.resolve();
    }
    detailInFlightRef.current = true;
    return Promise.resolve().then(async () => {
      try {
        const response = await api.get(
          `${SESSIONS_PATH}/${encodeURIComponent(sessionId)}`,
        );
        const data = await response.json().catch(() => null);
        if (detailRequestRef.current !== requestId) return;
        const current = detailRef.current;
        if (!current || current.sessionId !== sessionId) return;
        if (!response.ok || !data || !data.session) {
          updateDetail({
            ...current,
            loading: false,
            refreshing: false,
            error: current.data ? '' : detailErrorText(current),
            refreshError: current.data ? detailErrorText(current) : '',
          });
          return;
        }
        updateDetail({
          ...current,
          loading: false,
          refreshing: false,
          data,
          error: '',
          refreshError: '',
          auto: data.session?.status === 'OPEN',
        });
      } catch {
        if (detailRequestRef.current !== requestId) return;
        const current = detailRef.current;
        if (!current || current.sessionId !== sessionId) return;
        updateDetail({
          ...current,
          loading: false,
          refreshing: false,
          error: current.data ? '' : detailErrorText(current),
          refreshError: current.data ? detailErrorText(current) : '',
        });
      } finally {
        detailInFlightRef.current = false;
        const queued = detailQueuedRef.current;
        detailQueuedRef.current = null;
        if (queued && detailRequestRef.current === queued.requestId) {
          void run(queued.requestId, queued.sessionId);
        }
      }
    });
  }, [detailErrorText, updateDetail]);

  useEffect(() => {
    const handleVisibility = () => setIsVisible(isDocumentVisible());
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, []);

  useEffect(() => () => {
    detailRequestRef.current += 1;
    detailQueuedRef.current = null;
  }, []);

  useEffect(() => {
    if (!isVisible) {
      detailRequestRef.current += 1;
      detailQueuedRef.current = null;
      return undefined;
    }
    let active = true;
    let timer = null;
    let inFlight = false;

    function schedule() {
      clearTimeout(timer);
      timer = null;
      if (!active || !hasActiveNotes(progressRef.current.data?.delivery_notes)) return;
      timer = setTimeout(() => {
        if (!active) return;
        void runCycle();
      }, POLL_INTERVAL_MS);
    }

    async function runCycle() {
      if (!active || inFlight) return;
      inFlight = true;
      const before = progressRef.current;
      updateProgress({
        ...before,
        loading: !before.data,
        refreshing: !!before.data,
        error: '',
        refreshError: '',
      });
      try {
        const response = await api.get(deliveryNotesQuery(warehouseId));
        const data = await response.json().catch(() => null);
        if (!active) return;
        const previous = progressRef.current;
        if (!response.ok || !data || !Array.isArray(data.delivery_notes)) {
          if (previous.data) {
            updateProgress({
              ...previous,
              loading: false,
              refreshing: false,
              refreshError: t('shipyardPrewarehouse.counting.progress.refreshError'),
            });
          } else {
            updateProgress({
              ...previous,
              loading: false,
              refreshing: false,
              data: null,
              error: t('shipyardPrewarehouse.counting.progress.loadError'),
            });
          }
        } else {
          updateProgress({
            loading: false,
            refreshing: false,
            data,
            error: '',
            refreshError: '',
            updatedAt: new Date(),
          });
        }
      } catch {
        if (active) {
          const previous = progressRef.current;
          if (previous.data) {
            updateProgress({
              ...previous,
              loading: false,
              refreshing: false,
              refreshError: t('shipyardPrewarehouse.counting.progress.refreshError'),
            });
          } else {
            updateProgress({
              ...previous,
              loading: false,
              refreshing: false,
              data: null,
              error: t('shipyardPrewarehouse.counting.progress.loadError'),
            });
          }
        }
      }

      if (active) {
        const openDetail = detailRef.current;
        if (openDetail?.auto && openDetail.sessionId) {
          await runDetailRequest(detailRequestRef.current, openDetail.sessionId);
        }
      }
      inFlight = false;
      if (active) schedule();
    }

    void runCycle();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [warehouseId, refreshNonce, isVisible, t, runDetailRequest, updateProgress]);

  function refreshAll() {
    if (progressRef.current.loading || progressRef.current.refreshing) return;
    setRefreshNonce((value) => value + 1);
  }

  function canOpenDetail(note) {
    return Boolean(note?.session_id) && note?.status !== 'NOT_STARTED';
  }

  function openDetail(note) {
    if (!canOpenDetail(note)) return;
    detailRequestRef.current += 1;
    detailQueuedRef.current = null;
    const requestId = detailRequestRef.current;
    updateDetail({
      sessionId: note.session_id,
      deliveryNoteNo: note.delivery_note_no,
      loading: true,
      refreshing: false,
      data: null,
      error: '',
      refreshError: '',
      auto: false,
    });
    void runDetailRequest(requestId, note.session_id);
  }

  function retryDetail() {
    const current = detailRef.current;
    if (!current) return;
    detailRequestRef.current += 1;
    detailQueuedRef.current = null;
    const requestId = detailRequestRef.current;
    updateDetail({
      ...current,
      loading: !current.data,
      refreshing: !!current.data,
      error: '',
      refreshError: '',
    });
    void runDetailRequest(requestId, current.sessionId);
  }

  function closeDetail() {
    detailRequestRef.current += 1;
    detailQueuedRef.current = null;
    updateDetail(null);
  }

  const notes = Array.isArray(progress.data?.delivery_notes)
    ? progress.data.delivery_notes
    : [];
  const hasData = Boolean(progress.data);
  let autoText = t('shipyardPrewarehouse.counting.progress.autoUnavailable');
  if (progress.loading && !hasData) {
    autoText = t('shipyardPrewarehouse.counting.progress.autoInitializing');
  } else if (hasData && hasActiveNotes(notes)) {
    autoText = isVisible
      ? t('shipyardPrewarehouse.counting.progress.autoRefreshing', {
        seconds: POLL_INTERVAL_MS / 1000,
      })
      : t('shipyardPrewarehouse.counting.progress.autoPaused');
  } else if (hasData && !hasActiveNotes(notes)) {
    autoText = t('shipyardPrewarehouse.counting.progress.autoStopped');
  }
  const busy = progress.loading || progress.refreshing;

  const columns = [
    {
      key: 'delivery_note_no',
      label: t('shipyardPrewarehouse.counting.progress.columns.deliveryNoteNo'),
      mono: true,
      render: (row) => textOrDash(row.delivery_note_no),
    },
    {
      key: 'ship_nos',
      label: t('shipyardPrewarehouse.counting.progress.columns.shipNos'),
      render: (row) => shipNosText(row.ship_nos),
    },
    {
      key: 'status',
      label: t('shipyardPrewarehouse.counting.progress.columns.status'),
      render: (row) => (
        <div className="prewarehouse-counting-status-cell">
          <StatusBadge status={row.status} t={t} />
          {row.status === 'NOT_STARTED' && (
            <span className="prewarehouse-counting-not-started">
              {t('shipyardPrewarehouse.counting.progress.notStartedHint')}
            </span>
          )}
        </div>
      ),
    },
    {
      key: 'pallet',
      label: t('shipyardPrewarehouse.counting.progress.columns.pallet'),
      mono: true,
      render: (row) => countSummary(
        row.pallet_registered,
        row.pallet_unregistered,
        row.pallet_total,
      ),
    },
    {
      key: 'pool',
      label: t('shipyardPrewarehouse.counting.progress.columns.pool'),
      mono: true,
      render: (row) => countSummary(
        row.pool_registered,
        row.pool_unregistered,
        row.pool_total,
      ),
    },
    {
      key: 'lines',
      label: t('shipyardPrewarehouse.counting.progress.columns.lines'),
      mono: true,
      render: (row) => countSummary(
        row.line_registered,
        row.line_unregistered,
        row.line_total,
      ),
    },
    {
      key: 'action',
      label: t('shipyardPrewarehouse.counting.progress.columns.action'),
      render: (row) => (canOpenDetail(row) ? (
        <button
          type="button"
          className="btn btn-sm"
          onClick={(event) => {
            event.stopPropagation();
            openDetail(row);
          }}
        >
          {t('shipyardPrewarehouse.counting.progress.viewDetail')}
        </button>
      ) : '—'),
    },
  ];

  let emptyMessage = t('shipyardPrewarehouse.counting.progress.empty');
  if (progress.loading) {
    emptyMessage = t('shipyardPrewarehouse.counting.progress.loading');
  } else if (!progress.error) {
    emptyMessage = (
      <div className="prewarehouse-instock-empty" data-testid="prewarehouse-counting-progress-empty">
        <p>{t('shipyardPrewarehouse.counting.progress.empty')}</p>
        <Link className="btn btn-primary" to="/shipyard-prewarehouse">
          {t('shipyardPrewarehouse.counting.progress.emptyAction')}
        </Link>
      </div>
    );
  }

  return (
    <section
      className="settings-section prewarehouse-counting-panel prewarehouse-counting-progress-panel"
      data-testid="prewarehouse-counting-progress"
    >
      <div className="shipyard-section-heading">
        <div>
          <h3>{t('shipyardPrewarehouse.counting.progress.sectionTitle')}</h3>
          <p className="settings-note">
            {t('shipyardPrewarehouse.counting.progress.sectionNote')}
          </p>
        </div>
        <button
          type="button"
          className="btn"
          onClick={refreshAll}
          disabled={busy}
        >
          {busy
            ? t('shipyardPrewarehouse.counting.refreshing')
            : t('shipyardPrewarehouse.counting.refresh')}
        </button>
      </div>

      <div className="prewarehouse-counting-refresh-row">
        <span data-testid="prewarehouse-counting-refresh-status">{autoText}</span>
        <span data-testid="prewarehouse-counting-last-updated">
          {t('shipyardPrewarehouse.counting.progress.lastUpdated', {
            time: formatDateTime(progress.updatedAt, true),
          })}
        </span>
      </div>

      {progress.error && (
        <div className="shipyard-notice shipyard-notice-error" role="alert">
          <span>{progress.error}</span>
          <button type="button" className="btn btn-sm" onClick={refreshAll}>
            {t('common.retry')}
          </button>
        </div>
      )}

      {progress.refreshError && (
        <div className="shipyard-notice shipyard-notice-error" role="alert">
          <span>{progress.refreshError}</span>
          <button type="button" className="btn btn-sm" onClick={refreshAll}>
            {t('common.retry')}
          </button>
        </div>
      )}

      {!progress.error && (
        <div className="prewarehouse-counting-progress-list">
          <DataTable
            columns={columns}
            data={notes}
            rowKey="delivery_note_no"
            onRowClick={canOpenDetail}
            emptyMessage={emptyMessage}
            exportable={false}
          />
        </div>
      )}

      {detail && (
        <SessionDetail
          detail={detail}
          onClose={closeDetail}
          onRetry={retryDetail}
          t={t}
        />
      )}
    </section>
  );
}

function ChecklistSummary({ checklist, t }) {
  return (
    <section className="prewarehouse-detail-section">
      <h3>{t('shipyardPrewarehouse.counting.checklists.detail.summaryTitle')}</h3>
      <div className="prewarehouse-detail-grid">
        <DetailField
          label={t('shipyardPrewarehouse.counting.checklists.detail.fields.sourceFile')}
          value={textOrDash(checklist?.source_file_name)}
        />
        <DetailField
          label={t('shipyardPrewarehouse.counting.checklists.detail.fields.sourceSheet')}
          value={textOrDash(checklist?.source_sheet_name)}
        />
        <DetailField
          label={t('shipyardPrewarehouse.counting.checklists.detail.fields.importedAt')}
          value={formatDateTime(checklist?.imported_at)}
        />
        <DetailField
          label={t('shipyardPrewarehouse.counting.checklists.detail.fields.lineTotal')}
          value={countOrDash(checklist?.line_total)}
          mono
        />
      </div>
    </section>
  );
}

function ChecklistDetailContent({ data, t }) {
  const lines = Array.isArray(data?.lines) ? data.lines : [];
  return (
    <div data-testid="prewarehouse-counting-checklist-detail-content">
      <ChecklistSummary checklist={data?.checklist} t={t} />
      <section className="prewarehouse-detail-section">
        {lines.length === 0 ? (
          <div className="prewarehouse-muted">
            {t('shipyardPrewarehouse.counting.checklists.detail.linesEmpty')}
          </div>
        ) : (
          <div className="shipyard-table-wrap">
            <table
              className="prewarehouse-counting-checklist-lines-table"
              data-testid="prewarehouse-counting-checklist-lines"
            >
              <thead>
                <tr>
                  <th>{t('shipyardPrewarehouse.counting.checklists.detail.columns.deliveryNoteNo')}</th>
                  <th>{t('shipyardPrewarehouse.counting.checklists.detail.columns.shipNo')}</th>
                  <th>{t('shipyardPrewarehouse.counting.checklists.detail.columns.pallet')}</th>
                  <th>{t('shipyardPrewarehouse.counting.checklists.detail.columns.itemName')}</th>
                  <th>{t('shipyardPrewarehouse.counting.checklists.detail.columns.specification')}</th>
                  <th>{t('shipyardPrewarehouse.counting.checklists.detail.columns.drawingNo')}</th>
                  <th className="prewarehouse-num">
                    {t('shipyardPrewarehouse.counting.checklists.detail.columns.listedQuantity')}
                  </th>
                  <th className="prewarehouse-num">
                    {t('shipyardPrewarehouse.counting.checklists.detail.columns.actualQuantity')}
                  </th>
                  <th>{t('shipyardPrewarehouse.counting.checklists.detail.columns.sessionStatus')}</th>
                  <th>{t('shipyardPrewarehouse.counting.checklists.detail.columns.registered')}</th>
                  <th>{t('shipyardPrewarehouse.counting.checklists.detail.columns.outcome')}</th>
                </tr>
              </thead>
              <tbody>
                {lines.map((line) => (
                  <tr key={`${line.line_kind || 'line'}:${line.line_id}`}>
                    <td className="mono">{textOrDash(line.delivery_note_no)}</td>
                    <td className="mono">{textOrDash(line.ship_no)}</td>
                    <td>
                      {line.pallet_no
                        ? line.pallet_no
                        : t('shipyardPrewarehouse.counting.checklists.noPallet', {
                          item: textOrDash(line.item_name),
                        })}
                    </td>
                    <td>{textOrDash(line.item_name)}</td>
                    <td>{textOrDash(line.specification)}</td>
                    <td className="mono">{textOrDash(line.drawing_no)}</td>
                    <td className="mono prewarehouse-num">
                      {formatQuantity(line.listed_quantity)}
                    </td>
                    <td className="mono prewarehouse-num">
                      {line.outcome === 'PENDING' || line.actual_quantity === null
                        || line.actual_quantity === undefined
                        ? '—'
                        : formatQuantity(line.actual_quantity)}
                    </td>
                    <td>
                      {line.session_status
                        ? <StatusBadge status={line.session_status} t={t} />
                        : '—'}
                    </td>
                    <td>
                      {line.registered
                        ? t('shipyardPrewarehouse.counting.checklists.registered.yes')
                        : t('shipyardPrewarehouse.counting.checklists.registered.no')}
                    </td>
                    <td><OutcomeBadge outcome={line.outcome} t={t} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function ChecklistDetail({ detail, onClose, onRetry, t }) {
  return (
    <Modal
      title={t('shipyardPrewarehouse.counting.checklists.detail.title', {
        fileName: detail.fileName,
      })}
      onClose={onClose}
      size="wide"
      footer={(
        <button type="button" className="btn" onClick={onClose}>
          {t('common.close')}
        </button>
      )}
    >
      <div data-testid="prewarehouse-counting-checklist-detail">
        {detail.loading && (
          <div className="prewarehouse-empty" role="status">
            {t('shipyardPrewarehouse.counting.checklists.detail.loading')}
          </div>
        )}
        {detail.error && (
          <div className="prewarehouse-empty prewarehouse-detail-error" role="alert">
            <span>{detail.error}</span>
            <button type="button" className="btn btn-sm" onClick={onRetry}>
              {t('common.retry')}
            </button>
          </div>
        )}
        {detail.data && !detail.error && (
          <ChecklistDetailContent data={detail.data} t={t} />
        )}
      </div>
    </Modal>
  );
}

function ChecklistsPanel({ warehouseId }) {
  const { t } = useTranslation();
  const [offset, setOffset] = useState(0);
  const [reloadTick, setReloadTick] = useState(0);
  const [listState, setListState] = useState({
    loading: true,
    error: '',
    checklists: [],
    total: 0,
  });
  const [detail, setDetailState] = useState(null);
  const [detailTick, setDetailTick] = useState(0);
  const detailRequestRef = useRef(0);
  const endpoint = checklistsQuery(warehouseId, offset);

  useEffect(() => {
    let cancelled = false;
    Promise.resolve().then(async () => {
      if (cancelled) return;
      setListState({ loading: true, error: '', checklists: [], total: 0 });
      try {
        const response = await api.get(endpoint);
        const data = await response.json().catch(() => null);
        if (cancelled) return;
        if (!response.ok || !data || !Array.isArray(data.checklists)) {
          setListState({
            loading: false,
            error: t('shipyardPrewarehouse.counting.checklists.loadError'),
            checklists: [],
            total: 0,
          });
          return;
        }
        const parsedTotal = Number(data.total);
        setListState({
          loading: false,
          error: '',
          checklists: data.checklists,
          total: Number.isSafeInteger(parsedTotal) && parsedTotal >= 0 ? parsedTotal : 0,
        });
      } catch {
        if (!cancelled) {
          setListState({
            loading: false,
            error: t('shipyardPrewarehouse.counting.checklists.loadError'),
            checklists: [],
            total: 0,
          });
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [endpoint, reloadTick, t]);

  useEffect(() => () => {
    detailRequestRef.current += 1;
  }, []);

  function invalidateDetail() {
    detailRequestRef.current += 1;
    setDetailState(null);
  }

  function changePage(page) {
    invalidateDetail();
    setOffset(Math.max(0, page - 1) * LIST_PAGE_SIZE);
  }

  function refreshAll() {
    invalidateDetail();
    if (offset === 0) {
      setReloadTick((value) => value + 1);
    } else {
      setOffset(0);
    }
  }

  function openDetail(row) {
    detailRequestRef.current += 1;
    setDetailState({
      importId: row.import_id,
      fileName: textOrDash(row.source_file_name),
      loading: true,
      data: null,
      error: '',
    });
  }

  const detailImportId = detail?.importId;

  useEffect(() => {
    if (!detailImportId) return undefined;
    let cancelled = false;
    const requestId = detailRequestRef.current;
    Promise.resolve().then(async () => {
      if (cancelled) return;
      try {
        const response = await api.get(
          `${CHECKLISTS_PATH}/${encodeURIComponent(detailImportId)}`,
        );
        const data = await response.json().catch(() => null);
        if (cancelled || detailRequestRef.current !== requestId) return;
        setDetailState((current) => {
          if (!current || current.importId !== detailImportId || current.loading === false) {
            return current;
          }
          if (!response.ok || !data || !data.checklist) {
            return {
              ...current,
              loading: false,
              error: t('shipyardPrewarehouse.counting.checklists.detail.loadError'),
            };
          }
          return {
            ...current,
            loading: false,
            data,
            error: '',
          };
        });
      } catch {
        if (!cancelled) {
          setDetailState((current) => {
            if (!current || current.importId !== detailImportId || current.loading === false) {
              return current;
            }
            return {
              ...current,
              loading: false,
              error: t('shipyardPrewarehouse.counting.checklists.detail.loadError'),
            };
          });
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [detailImportId, detailTick, t]);

  function retryDetail() {
    if (!detail) return;
    const requestId = detailRequestRef.current + 1;
    detailRequestRef.current = requestId;
    setDetailState({
      ...detail,
      loading: true,
      error: '',
    });
    setDetailTick((value) => value + 1);
  }

  const columns = [
    {
      key: 'source',
      label: t('shipyardPrewarehouse.counting.checklists.columns.source'),
      render: (row) => (
        <div className="prewarehouse-counting-source">
          <span>{textOrDash(row.source_file_name)}</span>
          <span className="prewarehouse-counting-source-sheet">
            {t('shipyardPrewarehouse.counting.checklists.sheetLabel', {
              sheet: textOrDash(row.source_sheet_name),
            })}
          </span>
        </div>
      ),
    },
    {
      key: 'imported_at',
      label: t('shipyardPrewarehouse.counting.checklists.columns.importedAt'),
      render: (row) => formatDateTime(row.imported_at),
    },
    {
      key: 'pending_line_count',
      label: t('shipyardPrewarehouse.counting.checklists.columns.pending'),
      render: (row) => <span className="prewarehouse-counting-number">{countOrDash(row.pending_line_count)}</span>,
    },
    {
      key: 'normal_line_count',
      label: t('shipyardPrewarehouse.counting.checklists.columns.normal'),
      render: (row) => <span className="prewarehouse-counting-number">{countOrDash(row.normal_line_count)}</span>,
    },
    {
      key: 'shortage_line_count',
      label: t('shipyardPrewarehouse.counting.checklists.columns.shortage'),
      render: (row) => <span className="prewarehouse-counting-number">{countOrDash(row.shortage_line_count)}</span>,
    },
    {
      key: 'over_line_count',
      label: t('shipyardPrewarehouse.counting.checklists.columns.over'),
      render: (row) => <span className="prewarehouse-counting-number">{countOrDash(row.over_line_count)}</span>,
    },
    {
      key: 'listed_quantity_total',
      label: t('shipyardPrewarehouse.counting.checklists.columns.listedTotal'),
      render: (row) => (
        <span className="prewarehouse-counting-number mono">
          {formatQuantity(row.listed_quantity_total)}
        </span>
      ),
    },
    {
      key: 'actual_quantity_total',
      label: t('shipyardPrewarehouse.counting.checklists.columns.actualTotal'),
      render: (row) => (
        <span className="prewarehouse-counting-number mono">
          {formatQuantity(row.actual_quantity_total)}
        </span>
      ),
    },
    {
      key: 'action',
      label: t('shipyardPrewarehouse.counting.checklists.columns.action'),
      render: (row) => (
        <button
          type="button"
          className="btn btn-sm"
          onClick={(event) => {
            event.stopPropagation();
            openDetail(row);
          }}
        >
          {t('shipyardPrewarehouse.counting.checklists.viewDetail')}
        </button>
      ),
    },
  ];

  const page = Math.floor(offset / LIST_PAGE_SIZE) + 1;
  const pages = Math.max(1, Math.ceil(listState.total / LIST_PAGE_SIZE));
  let emptyMessage = t('shipyardPrewarehouse.counting.checklists.empty');
  if (listState.loading) {
    emptyMessage = t('shipyardPrewarehouse.counting.loading');
  } else if (!listState.error) {
    emptyMessage = (
      <div className="prewarehouse-instock-empty" data-testid="prewarehouse-counting-checklists-empty">
        <p>{t('shipyardPrewarehouse.counting.checklists.empty')}</p>
        <Link className="btn btn-primary" to="/shipyard-prewarehouse">
          {t('shipyardPrewarehouse.counting.checklists.emptyAction')}
        </Link>
      </div>
    );
  }

  return (
    <section
      className="settings-section prewarehouse-counting-panel prewarehouse-counting-checklist-panel"
      data-testid="prewarehouse-counting-checklists"
    >
      <div className="shipyard-section-heading">
        <div>
          <h3>{t('shipyardPrewarehouse.counting.checklists.sectionTitle')}</h3>
          <p className="settings-note">
            {t('shipyardPrewarehouse.counting.checklists.sectionNote')}
          </p>
        </div>
        <button
          type="button"
          className="btn"
          onClick={refreshAll}
          disabled={listState.loading}
        >
          {listState.loading
            ? t('shipyardPrewarehouse.counting.refreshing')
            : t('shipyardPrewarehouse.counting.refresh')}
        </button>
      </div>

      <div
        className="shipyard-notice prewarehouse-counting-checklist-disclaimer"
        role="note"
        data-testid="prewarehouse-counting-checklist-disclaimer"
      >
        <span>{t('shipyardPrewarehouse.counting.checklists.disclaimer')}</span>
      </div>

      {listState.error && (
        <div className="shipyard-notice shipyard-notice-error" role="alert">
          <span>{listState.error}</span>
          <button type="button" className="btn btn-sm" onClick={refreshAll}>
            {t('common.retry')}
          </button>
        </div>
      )}

      {!listState.error && (
        <div className="prewarehouse-counting-checklists-list">
          <DataTable
            columns={columns}
            data={listState.checklists}
            rowKey="import_id"
            onRowClick={openDetail}
            emptyMessage={emptyMessage}
            pagination={listState.total > 0
              ? { page, pages, total: listState.total }
              : null}
            onPageChange={changePage}
            exportable={false}
          />
        </div>
      )}

      {detail && (
        <ChecklistDetail
          detail={detail}
          onClose={invalidateDetail}
          onRetry={retryDetail}
          t={t}
        />
      )}
    </section>
  );
}

export default function ShipyardPrewarehouseCounting() {
  const { t } = useTranslation();
  const { warehouseId } = useWarehouse();
  const [searchParams, setSearchParams] = useSearchParams();
  const rawTab = searchParams.get('tab');
  const activeTab = rawTab === 'checklists' ? 'checklists' : 'progress';

  function selectTab(tab) {
    const params = new URLSearchParams(searchParams);
    params.set('tab', tab);
    setSearchParams(params);
  }

  if (!warehouseId) {
    return (
      <div
        className="shipyard-page prewarehouse-page prewarehouse-counting-page"
        data-testid="prewarehouse-counting-page"
      >
        <PageHeader title={t('shipyardPrewarehouse.counting.title')} />
        <div className="shipyard-notice shipyard-notice-warning" role="status">
          <span>{t('shipyardPrewarehouse.warehouseRequired')}</span>
        </div>
      </div>
    );
  }

  return (
    <div
      className="shipyard-page prewarehouse-page prewarehouse-counting-page"
      data-testid="prewarehouse-counting-page"
    >
      <PageHeader title={t('shipyardPrewarehouse.counting.title')} />
      <div
        className="shipyard-notice prewarehouse-counting-disclaimer"
        role="note"
        data-testid="prewarehouse-counting-disclaimer"
      >
        <span>{t('shipyardPrewarehouse.counting.disclaimer')}</span>
      </div>

      <div
        className="data-tabs prewarehouse-counting-tabs"
        role="tablist"
        aria-label={t('shipyardPrewarehouse.counting.tabs.ariaLabel')}
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'progress'}
          className={`data-tab${activeTab === 'progress' ? ' active' : ''}`}
          onClick={() => selectTab('progress')}
        >
          {t('shipyardPrewarehouse.counting.tabs.progress')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'checklists'}
          className={`data-tab${activeTab === 'checklists' ? ' active' : ''}`}
          onClick={() => selectTab('checklists')}
        >
          {t('shipyardPrewarehouse.counting.tabs.checklists')}
        </button>
      </div>

      <CountingContent
        key={warehouseId}
        warehouseId={warehouseId}
        activeTab={activeTab}
      />
    </div>
  );
}

function CountingContent({ warehouseId, activeTab }) {
  if (activeTab === 'checklists') {
    return <ChecklistsPanel warehouseId={warehouseId} />;
  }
  return <ProgressPanel warehouseId={warehouseId} />;
}

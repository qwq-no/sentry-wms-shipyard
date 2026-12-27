import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../api.js';
import DataTable from '../components/DataTable.jsx';
import Modal from '../components/Modal.jsx';
import PageHeader from '../components/PageHeader.jsx';
import PrewarehouseLabelPhotoViewer from '../components/PrewarehouseLabelPhotoViewer.jsx';
import { formatQuantity } from '../utils/shipyardDisplay.js';
import { useWarehouse } from '../warehouse.jsx';

const POLL_INTERVAL_MS = 5000;
const DRAWING_COUNTING_BASE = '/shipyard/prewarehouse/drawing-counting';
const DELIVERY_NOTES_PATH = `${DRAWING_COUNTING_BASE}/delivery-notes`;
const SESSIONS_PATH = `${DRAWING_COUNTING_BASE}/sessions`;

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

function textList(value) {
  if (!Array.isArray(value) || value.length === 0) return '—';
  const entries = value
    .filter((entry) => entry !== null && entry !== undefined && String(entry).trim() !== '')
    .map(String);
  return entries.length > 0 ? entries.join('、') : '—';
}

function statusLabel(status, t) {
  if (!status) return '—';
  return t(`shipyardPrewarehouse.counting.progress.status.${status}`, {
    defaultValue: String(status),
  });
}

function targetKindLabel(kind, t) {
  if (!kind) return '—';
  return t(`shipyardPrewarehouse.counting.progress.detail.targetKinds.${kind}`, {
    defaultValue: String(kind),
  });
}

function entryModeLabel(mode, t) {
  if (!mode) return '—';
  return t(`shipyardPrewarehouse.counting.progress.detail.entryModes.${mode}`, {
    defaultValue: String(mode),
  });
}

function targetKey(target, index = 0) {
  return [
    target?.target_kind || 'target',
    target?.ship_no || '',
    target?.pallet_no || '',
    target?.drawing_no || '',
    target?.item_name || '',
    index,
  ].join('|');
}

function targetIdentity(target) {
  if (target?.target_kind === 'PALLET') return textOrDash(target?.pallet_no);
  if (target?.target_kind === 'DRAWING') return textOrDash(target?.drawing_no);
  if (target?.target_kind === 'MANUAL') return textOrDash(target?.item_name);
  return '—';
}

function bucketSpecText(value, t) {
  if (value === null || value === undefined || String(value).trim() === '') {
    return t('shipyardPrewarehouse.counting.progress.detail.emptySpec');
  }
  return String(value);
}

function targetBuckets(target) {
  return Array.isArray(target?.buckets) ? target.buckets : [];
}

function StatusBadge({ status, t }) {
  return (
    <span className={`prewarehouse-counting-status is-${String(status || 'unknown').toLowerCase()}`}>
      {statusLabel(status, t)}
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
          label={t('shipyardPrewarehouse.counting.progress.detail.fields.objectSpecs')}
          value={countSummary(
            session?.bucket_registered,
            session?.bucket_unregistered,
            session?.bucket_total,
          )}
          mono
        />
        <DetailField
          label={t('shipyardPrewarehouse.counting.progress.detail.fields.lineTotal')}
          value={countOrDash(session?.line_total)}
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

function BucketTable({ buckets, t }) {
  if (buckets.length === 0) return null;
  return (
    <div className="shipyard-table-wrap">
      <table
        className="prewarehouse-counting-lines-table prewarehouse-counting-buckets-table"
        data-testid="prewarehouse-counting-bucket-table"
      >
        <thead>
          <tr>
            <th>{t('shipyardPrewarehouse.counting.progress.detail.columns.materialSpec')}</th>
            <th className="prewarehouse-num">
              {t('shipyardPrewarehouse.counting.progress.detail.columns.listedQuantity')}
            </th>
            <th>{t('shipyardPrewarehouse.counting.progress.detail.columns.itemNames')}</th>
            <th>{t('shipyardPrewarehouse.counting.progress.detail.columns.drawingNos')}</th>
            <th>{t('shipyardPrewarehouse.counting.progress.detail.columns.registrationState')}</th>
            <th className="prewarehouse-num">
              {t('shipyardPrewarehouse.counting.progress.detail.columns.registeredQuantity')}
            </th>
          </tr>
        </thead>
        <tbody>
          {buckets.map((bucket, index) => {
            const registered = bucket?.registered === true;
            return (
              <tr
                key={`bucket:${bucket?.material_spec ?? '__empty__'}:${index}`}
                data-testid="prewarehouse-counting-bucket"
                data-registered={registered ? 'true' : 'false'}
              >
                <td>{bucketSpecText(bucket?.material_spec, t)}</td>
                <td className="mono prewarehouse-num">
                  {formatQuantity(bucket?.listed_quantity)}
                </td>
                <td>{textList(bucket?.item_names)}</td>
                <td className="mono">{textList(bucket?.drawing_nos)}</td>
                <td>
                  <span
                    className={`prewarehouse-counting-registration-state${registered ? ' is-registered' : ''}`}
                    data-testid="prewarehouse-counting-registration-state"
                  >
                    {registered
                      ? t('shipyardPrewarehouse.counting.progress.detail.registered')
                      : t('shipyardPrewarehouse.counting.progress.detail.unregistered')}
                  </span>
                </td>
                <td className="mono prewarehouse-num">
                  {registered ? formatQuantity(bucket?.registered_quantity) : '—'}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function TargetCard({ target, buckets, variant, t }) {
  return (
    <article
      className="prewarehouse-counting-object prewarehouse-counting-target"
      data-testid="prewarehouse-counting-target"
      data-target-kind={target?.target_kind || ''}
      data-registered={variant}
      data-target-key={targetKey(target)}
    >
      <div className="prewarehouse-counting-object-head">
        <div className="prewarehouse-counting-object-title">
          <span className="prewarehouse-counting-object-kind">
            {targetKindLabel(target?.target_kind, t)}
          </span>
          <strong className="mono">
            {targetIdentity(target)}
          </strong>
        </div>
        <span className="prewarehouse-counting-object-total">
          {t('shipyardPrewarehouse.counting.progress.detail.fullQuantity', {
            quantity: formatQuantity(target?.full_quantity),
          })}
        </span>
      </div>

      <div className="prewarehouse-counting-object-meta">
        <span>
          {t('shipyardPrewarehouse.counting.progress.detail.targetFields.shipNo')}
          {'：'}
          {textOrDash(target?.ship_no)}
        </span>
        <span>
          {t('shipyardPrewarehouse.counting.progress.detail.targetFields.selectionKey')}
          {'：'}
          {targetIdentity(target)}
        </span>
        <span>
          {t('shipyardPrewarehouse.counting.progress.detail.targetFields.bucketCount')}
          {'：'}
          {buckets.length}
        </span>
      </div>

      <BucketTable buckets={buckets} t={t} />
    </article>
  );
}

function eventSelection(registration) {
  const mode = registration?.entry_mode;
  if (mode === 'PALLET') return textOrDash(registration?.pallet_no);
  if (mode === 'DRAWING') return textOrDash(registration?.drawing_no);
  if (mode === 'MANUAL') return textOrDash(registration?.item_name);
  return '—';
}

function allocationIdentity(allocation, t) {
  const kind = allocation?.target_kind;
  let value = '—';
  if (kind === 'PALLET') value = textOrDash(allocation?.pallet_no);
  if (kind === 'DRAWING') value = textOrDash(allocation?.drawing_no);
  if (kind === 'MANUAL') value = textOrDash(allocation?.item_name);
  return `${targetKindLabel(kind, t)} · ${value}`;
}

function RegistrationEventCard({ registration, sessionId, index, t }) {
  const eventId = registration?.event_id || '';
  const allocations = Array.isArray(registration?.allocations) ? registration.allocations : [];
  const photoKey = `counting-event-photos:${sessionId || ''}:${eventId || index}`;
  return (
    <article
      className="prewarehouse-counting-object prewarehouse-counting-event"
      data-testid="prewarehouse-counting-registration-event"
      data-event-id={eventId}
    >
      <div className="prewarehouse-counting-object-head">
        <div className="prewarehouse-counting-object-title">
          <span className="prewarehouse-counting-object-kind">
            {entryModeLabel(registration?.entry_mode, t)}
          </span>
          <strong className="mono">{eventSelection(registration)}</strong>
        </div>
        <span className="prewarehouse-counting-object-total mono">
          {textOrDash(eventId)}
        </span>
      </div>
      <div className="prewarehouse-detail-grid prewarehouse-counting-event-grid">
        <DetailField
          label={t('shipyardPrewarehouse.counting.progress.detail.eventFields.eventId')}
          value={textOrDash(eventId)}
          mono
        />
        <DetailField
          label={t('shipyardPrewarehouse.counting.progress.detail.eventFields.entryMode')}
          value={entryModeLabel(registration?.entry_mode, t)}
        />
        <DetailField
          label={t('shipyardPrewarehouse.counting.progress.detail.eventFields.shipNo')}
          value={textOrDash(registration?.ship_no)}
        />
        <DetailField
          label={t('shipyardPrewarehouse.counting.progress.detail.eventFields.selectionKey')}
          value={eventSelection(registration)}
          mono
        />
        <DetailField
          label={t('shipyardPrewarehouse.counting.progress.detail.eventFields.reportedQuantity')}
          value={formatQuantity(registration?.reported_quantity)}
          mono
        />
        <DetailField
          label={t('shipyardPrewarehouse.counting.progress.detail.eventFields.recordedBy')}
          value={textOrDash(registration?.recorded_by)}
        />
        <DetailField
          label={t('shipyardPrewarehouse.counting.progress.detail.eventFields.recordedAt')}
          value={formatDateTime(registration?.recorded_at, true)}
        />
      </div>

      {allocations.length === 0 ? (
        <div className="prewarehouse-muted">
          {t('shipyardPrewarehouse.counting.progress.detail.allocationsEmpty')}
        </div>
      ) : (
        <div className="shipyard-table-wrap">
          <table
            className="prewarehouse-counting-lines-table prewarehouse-counting-allocations-table"
            data-testid="prewarehouse-counting-allocation-table"
          >
            <thead>
              <tr>
                <th>{t('shipyardPrewarehouse.counting.progress.detail.columns.object')}</th>
                <th>{t('shipyardPrewarehouse.counting.progress.detail.columns.materialSpec')}</th>
                <th className="prewarehouse-num">
                  {t('shipyardPrewarehouse.counting.progress.detail.columns.actualQuantity')}
                </th>
                <th>{t('shipyardPrewarehouse.counting.progress.detail.columns.actualLocation')}</th>
                <th>{t('shipyardPrewarehouse.counting.progress.detail.columns.receiptId')}</th>
              </tr>
            </thead>
            <tbody>
              {allocations.map((allocation, allocationIndex) => (
                <tr
                  key={allocation?.receipt_id || `allocation:${allocationIndex}`}
                  data-testid="prewarehouse-counting-allocation"
                >
                  <td>{allocationIdentity(allocation, t)}</td>
                  <td>{bucketSpecText(allocation?.material_spec, t)}</td>
                  <td className="mono prewarehouse-num">
                    {formatQuantity(allocation?.actual_quantity)}
                  </td>
                  <td>{textOrDash(allocation?.actual_storage_location)}</td>
                  <td className="mono">{textOrDash(allocation?.receipt_id)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <PrewarehouseLabelPhotoViewer
        key={photoKey}
        photos={registration?.label_photos}
        contextKey={photoKey}
      />
    </article>
  );
}

function TargetSection({ title, emptyText, targets, bucketsOf, testId, variant, t }) {
  return (
    <section className="prewarehouse-detail-section" data-testid={testId}>
      <h3>{title}</h3>
      {targets.length === 0 ? (
        <div className="prewarehouse-muted">{emptyText}</div>
      ) : targets.map((target, index) => (
        <TargetCard
          key={`${targetKey(target, index)}:${variant}`}
          target={target}
          buckets={bucketsOf(target)}
          variant={variant}
          t={t}
        />
      ))}
    </section>
  );
}

function SessionDetailContent({ data, t }) {
  const session = data?.session || {};
  const targets = Array.isArray(data?.targets) ? data.targets : [];
  const registrations = Array.isArray(data?.registrations) ? data.registrations : [];
  const pendingBuckets = (target) => targetBuckets(target).filter((bucket) => bucket?.registered !== true);
  const registeredBuckets = (target) => targetBuckets(target).filter((bucket) => bucket?.registered === true);
  const pendingTargets = targets.filter((target) => pendingBuckets(target).length > 0);
  const registeredTargets = targets.filter((target) => registeredBuckets(target).length > 0);
  const pendingCount = pendingTargets.reduce((count, target) => count + pendingBuckets(target).length, 0);
  const registeredBucketCount = registeredTargets.reduce(
    (count, target) => count + registeredBuckets(target).length,
    0,
  );
  return (
    <div data-testid="prewarehouse-counting-session-detail">
      <SessionSummary session={session} t={t} />
      <TargetSection
        title={t('shipyardPrewarehouse.counting.progress.detail.unregisteredTitle', {
          count: pendingCount,
        })}
        emptyText={t('shipyardPrewarehouse.counting.progress.detail.unregisteredEmpty')}
        targets={pendingTargets}
        bucketsOf={pendingBuckets}
        testId="prewarehouse-counting-unregistered-targets"
        variant="false"
        t={t}
      />
      <TargetSection
        title={t('shipyardPrewarehouse.counting.progress.detail.registeredTitle', {
          count: registeredBucketCount,
        })}
        emptyText={t('shipyardPrewarehouse.counting.progress.detail.registeredEmpty')}
        targets={registeredTargets}
        bucketsOf={registeredBuckets}
        testId="prewarehouse-counting-registered-targets"
        variant="true"
        t={t}
      />
      <section
        className="prewarehouse-detail-section"
        data-testid="prewarehouse-counting-registered-events"
      >
        <h3>
          {t('shipyardPrewarehouse.counting.progress.detail.eventsTitle', {
            count: registrations.length,
          })}
        </h3>
        {registrations.length === 0 ? (
          <div className="prewarehouse-muted">
            {t('shipyardPrewarehouse.counting.progress.detail.eventsEmpty')}
          </div>
        ) : registrations.map((registration, index) => (
          <RegistrationEventCard
            key={registration?.event_id || `event:${index}`}
            registration={registration}
            sessionId={session.session_id}
            index={index}
            t={t}
          />
        ))}
      </section>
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
    if (current?.data) {
      return t('shipyardPrewarehouse.counting.progress.detail.refreshError');
    }
    if (current?.operation === 'open') {
      return t('shipyardPrewarehouse.counting.progress.detail.openError');
    }
    return t('shipyardPrewarehouse.counting.progress.detail.loadError');
  }, [t]);

  const runDetailRequest = useCallback(function run(
    requestId,
    operation,
    sessionId,
    deliveryNoteNo,
  ) {
    if (detailRequestRef.current !== requestId) return Promise.resolve();
    if (detailInFlightRef.current) {
      detailQueuedRef.current = { requestId, operation, sessionId, deliveryNoteNo };
      return Promise.resolve();
    }
    detailInFlightRef.current = true;
    return Promise.resolve().then(async () => {
      try {
        const response = operation === 'open'
          ? await api.post(SESSIONS_PATH, {
            warehouse_id: warehouseId,
            delivery_note_no: deliveryNoteNo,
          })
          : await api.get(`${SESSIONS_PATH}/${encodeURIComponent(sessionId)}`);
        const data = await response.json().catch(() => null);
        if (detailRequestRef.current !== requestId) return;
        const current = detailRef.current;
        if (!current || current.deliveryNoteNo !== deliveryNoteNo) return;
        if (!response.ok || !data || !data.session) {
          updateDetail({
            ...current,
            loading: false,
            refreshing: false,
            needsResume: false,
            error: current.data ? '' : detailErrorText(current),
            refreshError: current.data ? detailErrorText(current) : '',
          });
          return;
        }
        updateDetail({
          ...current,
          sessionId: data.session?.session_id || current.sessionId,
          operation: 'get',
          loading: false,
          refreshing: false,
          needsResume: false,
          data,
          error: '',
          refreshError: '',
          auto: data.session?.status === 'OPEN',
        });
        if (operation === 'open') {
          setRefreshNonce((value) => value + 1);
        }
      } catch {
        if (detailRequestRef.current !== requestId) return;
        const current = detailRef.current;
        if (!current || current.deliveryNoteNo !== deliveryNoteNo) return;
        updateDetail({
          ...current,
          loading: false,
          refreshing: false,
          needsResume: false,
          error: current.data ? '' : detailErrorText(current),
          refreshError: current.data ? detailErrorText(current) : '',
        });
      } finally {
        detailInFlightRef.current = false;
        const queued = detailQueuedRef.current;
        detailQueuedRef.current = null;
        if (queued && detailRequestRef.current === queued.requestId) {
          void run(
            queued.requestId,
            queued.operation,
            queued.sessionId,
            queued.deliveryNoteNo,
          );
        }
      }
    });
  }, [detailErrorText, updateDetail, warehouseId]);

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
      const current = detailRef.current;
      if (current && (current.loading || current.refreshing)) {
        updateDetail({
          ...current,
          loading: false,
          refreshing: false,
          needsResume: true,
        });
      }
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
        if (openDetail?.needsResume) {
          updateDetail({
            ...openDetail,
            needsResume: false,
            loading: !openDetail.data,
            refreshing: !!openDetail.data,
            error: '',
            refreshError: '',
          });
          await runDetailRequest(
            detailRequestRef.current,
            openDetail.operation,
            openDetail.sessionId,
            openDetail.deliveryNoteNo,
          );
        } else if (openDetail?.auto && openDetail.sessionId) {
          await runDetailRequest(
            detailRequestRef.current,
            'get',
            openDetail.sessionId,
            openDetail.deliveryNoteNo,
          );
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
  }, [warehouseId, refreshNonce, isVisible, t, runDetailRequest, updateDetail, updateProgress]);

  function refreshAll() {
    if (progressRef.current.loading || progressRef.current.refreshing) return;
    setRefreshNonce((value) => value + 1);
  }

  function canOpenDetail(note) {
    if (!note?.delivery_note_no) return false;
    if (note?.status === 'NOT_STARTED') return true;
    if (note?.status === 'OPEN' || note?.status === 'CLOSED') {
      return Boolean(note?.session_id);
    }
    return false;
  }

  function openDetail(note) {
    if (!canOpenDetail(note)) return;
    const current = detailRef.current;
    if (current?.loading && current.deliveryNoteNo === note.delivery_note_no) return;
    detailRequestRef.current += 1;
    detailQueuedRef.current = null;
    const requestId = detailRequestRef.current;
    const operation = note.status === 'NOT_STARTED' ? 'open' : 'get';
    updateDetail({
      sessionId: note.session_id || null,
      deliveryNoteNo: note.delivery_note_no,
      operation,
      loading: true,
      refreshing: false,
      needsResume: false,
      data: null,
      error: '',
      refreshError: '',
      auto: note.status === 'OPEN',
    });
    void runDetailRequest(requestId, operation, note.session_id, note.delivery_note_no);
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
      needsResume: false,
      error: '',
      refreshError: '',
    });
    void runDetailRequest(
      requestId,
      current.data ? 'get' : current.operation,
      current.sessionId,
      current.deliveryNoteNo,
    );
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
      render: (row) => <StatusBadge status={row.status} t={t} />,
    },
    {
      key: 'object_specs',
      label: t('shipyardPrewarehouse.counting.progress.columns.objectSpecs'),
      mono: true,
      render: (row) => countSummary(
        row.bucket_registered,
        row.bucket_unregistered,
        row.bucket_total,
      ),
    },
    {
      key: 'line_total',
      label: t('shipyardPrewarehouse.counting.progress.columns.lineTotal'),
      mono: true,
      render: (row) => countOrDash(row.line_total),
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
          {row.status === 'NOT_STARTED'
            ? t('shipyardPrewarehouse.counting.progress.startCounting')
            : t('shipyardPrewarehouse.counting.progress.viewDetail')}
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

export default function ShipyardPrewarehouseCounting() {
  const { t } = useTranslation();
  const { warehouseId } = useWarehouse();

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
      <ProgressPanel key={warehouseId} warehouseId={warehouseId} />
    </div>
  );
}

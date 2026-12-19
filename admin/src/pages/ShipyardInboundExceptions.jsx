import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.js';
import Modal from '../components/Modal.jsx';
import PageHeader from '../components/PageHeader.jsx';
import { useAuth } from '../auth.jsx';
import { useWarehouse } from '../warehouse.jsx';
import { formatQuantity } from '../utils/shipyardDisplay.js';

// F111: read and process the new-flow inbound exceptions created by B103/B110.
// The page only records exception dispositions; it never changes tickets,
// pallets, inventory or the legacy receipt-exception objects.
const EXCEPTIONS_PATH = '/shipyard/inbound/exceptions';
const PAGE_LIMIT = 200;
const READ_ROLES = ['ADMIN', 'SHIPYARD_MANAGER', 'VIEWER'];
const WRITE_ROLES = ['ADMIN', 'SHIPYARD_MANAGER'];
const STATUS_FILTERS = ['OPEN', 'PROCESSED', 'ALL'];
const EXCEPTION_TYPES = ['SHORTAGE', 'OVER', 'UNQUALIFIED', 'NO_TICKET'];
const FEATURE_FIELDS = [
  ['manufacturer_name', 'features.manufacturer'],
  ['ship_no', 'features.shipNo'],
  ['engineering_no', 'features.engineeringNo'],
  ['production_drawing_no', 'features.drawingNo'],
  ['material_code', 'features.materialCode'],
  ['item_name', 'features.itemName'],
  ['item_spec', 'features.itemSpec'],
];
const ALLOWED_METHODS_BY_TYPE = {
  UNQUALIFIED: ['QUARANTINE', 'RETURN', 'SCRAP', 'RECHECK_QUALIFIED'],
  OVER: ['RETURN', 'SCRAP', 'ACCEPT_OVER'],
  NO_TICKET: ['RETURN', 'SCRAP', 'CLAIM_NO_TICKET'],
  SHORTAGE: ['CLOSE'],
};
const STOCK_METHODS = ['RECHECK_QUALIFIED', 'ACCEPT_OVER', 'CLAIM_NO_TICKET'];
const CLAIM_METHOD = 'CLAIM_NO_TICKET';

const ERROR_KEY_BY_CODE = {
  inbound_exception_state_conflict: 'shipyardInboundExceptions.errors.stateConflict',
  inbound_exception_not_found: 'shipyardInboundExceptions.errors.notFound',
  role_forbidden: 'shipyardInboundExceptions.errors.roleForbidden',
  shipyard_validation_error: 'shipyardInboundExceptions.errors.validation',
  invalid_warehouse_id: 'shipyardInboundExceptions.errors.warehouse',
  warehouse_not_found: 'shipyardInboundExceptions.errors.warehouse',
  shipyard_state_conflict: 'shipyardInboundExceptions.errors.conflict',
  shipyard_conflict: 'shipyardInboundExceptions.errors.conflict',
};

function textValue(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function shortId(value) {
  const text = textValue(value);
  return text ? text.slice(0, 8) : '—';
}

function formatDateTime(value) {
  if (!value) return '—';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  const pad = (number) => String(number).padStart(2, '0');
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} `
    + `${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
}

function hasTicketFeatures(exception) {
  if (exception?.ticket_id) return true;
  return FEATURE_FIELDS.some(([key]) => Boolean(textValue(exception?.[key])));
}

function allowedHandlingMethods(exception) {
  if (Array.isArray(exception?.allowed_handling_methods)) {
    return exception.allowed_handling_methods.filter(
      (method) => typeof method === 'string' && method,
    );
  }
  return ALLOWED_METHODS_BY_TYPE[exception?.exception_type] || [];
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function describeError(response, t, fallbackKey = 'errors.generic') {
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  const code = data?.error;
  if (code && ERROR_KEY_BY_CODE[code]) return t(ERROR_KEY_BY_CODE[code]);
  if (response?.status === 403) return t('shipyardInboundExceptions.errors.forbidden');
  if (response?.status === 404) return t('shipyardInboundExceptions.errors.notFound');
  if (response?.status === 409) return t('shipyardInboundExceptions.errors.conflict');
  if (response?.status === 400) return t('shipyardInboundExceptions.errors.validation');
  return t(`shipyardInboundExceptions.${fallbackKey}`);
}

function typeLabel(t, code) {
  if (!code) return '—';
  return t(`shipyardInboundExceptions.types.${code}`, { defaultValue: String(code) });
}

function statusLabel(t, code) {
  if (!code) return '—';
  return t(`shipyardInboundExceptions.status.${code}`, { defaultValue: String(code) });
}

function qualityLabel(t, code) {
  if (!code) return '—';
  return t(`shipyardInboundExceptions.quality.${code}`, { defaultValue: String(code) });
}

function methodLabel(t, code) {
  if (!code) return '—';
  return t(`shipyardInboundExceptions.methods.${code}`, { defaultValue: String(code) });
}

function batchSourceLabel(t, code) {
  if (!code) return '—';
  return t(`shipyardInboundExceptions.batchSources.${code}`, { defaultValue: String(code) });
}

function scanStatusLabel(t, code) {
  if (!code) return '—';
  return t(`shipyardInboundExceptions.scanStatuses.${code}`, { defaultValue: String(code) });
}

function FeatureGrid({ entity, t }) {
  return (
    <div className="inbound-feature-grid inbound-exception-features">
      {FEATURE_FIELDS.map(([key, labelKey]) => (
        <div className="inbound-feature-item" key={key}>
          <div className="inbound-feature-label">
            {t(`shipyardInboundExceptions.${labelKey}`)}
          </div>
          <div className="inbound-feature-value">
            {textValue(entity?.[key]) || '—'}
          </div>
        </div>
      ))}
    </div>
  );
}

function DetailValue({ label, value }) {
  return (
    <div className="inbound-exception-detail-item">
      <span className="inbound-exception-detail-label">{label}</span>
      <span className="inbound-exception-detail-value">{value || '—'}</span>
    </div>
  );
}

function ExceptionCard({ exception, t, onOpen, testId }) {
  const open = exception.status === 'OPEN';
  return (
    <button
      type="button"
      className="inbound-exception-card"
      data-testid={testId}
      onClick={() => onOpen(exception)}
    >
      <div className="inbound-exception-card-head">
        <div className="inbound-exception-card-title">
          <span className={`inbound-exception-type type-${exception.exception_type}`}>
            {typeLabel(t, exception.exception_type)}
          </span>
          <span className="inbound-exception-suffix">
            {t('shipyardInboundExceptions.card.suffix')}
            {' '}
            {textValue(exception.tag_suffix) || '—'}
          </span>
          <span className={`inbound-exception-status ${open ? 'is-open' : 'is-processed'}`}>
            {statusLabel(t, exception.status)}
          </span>
        </div>
        <span className="inbound-exception-created">
          {t('shipyardInboundExceptions.card.createdAt')}
          {' '}
          {formatDateTime(exception.created_at)}
        </span>
      </div>

      {hasTicketFeatures(exception) ? (
        <FeatureGrid entity={exception} t={t} />
      ) : (
        <div className="inbound-exception-no-ticket">
          {t('shipyardInboundExceptions.card.noTicketFeatures')}
        </div>
      )}

      <div className="inbound-exception-card-meta">
        <span>
          {t('shipyardInboundExceptions.card.batch')}
          {' '}
          {shortId(exception.batch_id)}
        </span>
        <span>
          {t('shipyardInboundExceptions.card.manifest')}
          {' '}
          {textValue(exception.manifest_no) || '—'}
        </span>
        <span>
          {t('shipyardInboundExceptions.card.ticket')}
          {' '}
          {textValue(exception.ticket_no) || '—'}
        </span>
        <span>
          {t('shipyardInboundExceptions.card.group')}
          {' '}
          {textValue(exception.no_ticket_group_id)
            ? shortId(exception.no_ticket_group_id)
            : '—'}
        </span>
      </div>

      <div className="inbound-kv inbound-exception-card-facts">
        <span>
          {t('shipyardInboundExceptions.card.quantity')}
          {' '}
          {formatQuantity(exception.quantity)}
        </span>
        <span>
          {t('shipyardInboundExceptions.card.actualQuantity')}
          {' '}
          {formatQuantity(exception.actual_quantity)}
        </span>
        <span>
          {t('shipyardInboundExceptions.card.quality')}
          {' '}
          {qualityLabel(t, exception.quality_status)}
        </span>
        <span>
          {t('shipyardInboundExceptions.card.location')}
          {' '}
          {textValue(exception.location_path) || '—'}
        </span>
      </div>

      <div className="inbound-exception-card-handling">
        <span>
          {t('shipyardInboundExceptions.card.handling')}
          {' '}
          {methodLabel(t, exception.handling_method)}
        </span>
        <span>
          {t('shipyardInboundExceptions.card.processedAt')}
          {' '}
          {formatDateTime(exception.processed_at)}
        </span>
        {exception.processed_by ? (
          <span>
            {t('shipyardInboundExceptions.card.processedBy')}
            {' '}
            {exception.processed_by}
          </span>
        ) : null}
      </div>
    </button>
  );
}

export default function ShipyardInboundExceptions() {
  const { t } = useTranslation();
  const { warehouseId } = useWarehouse();
  const auth = useAuth();
  const canWrite = WRITE_ROLES.includes(auth?.user?.role);
  const canRead = READ_ROLES.includes(auth?.user?.role);

  const [statusFilter, setStatusFilter] = useState('OPEN');
  const [typeFilter, setTypeFilter] = useState('');
  const [listNonce, setListNonce] = useState(0);
  const [items, setItems] = useState([]);
  const [total, setTotal] = useState(0);
  const [listState, setListState] = useState({ loading: false, error: '' });
  const [notice, setNotice] = useState(null);

  const [selectedId, setSelectedId] = useState('');
  const [selectedWarehouse, setSelectedWarehouse] = useState(null);
  const [detailNonce, setDetailNonce] = useState(0);
  const [detail, setDetail] = useState(null);
  const [detailState, setDetailState] = useState({ loading: false, error: '' });

  const [processOpen, setProcessOpen] = useState(false);
  const [processTarget, setProcessTarget] = useState(null);
  const [processMethod, setProcessMethod] = useState('');
  const [processNote, setProcessNote] = useState('');
  const [processError, setProcessError] = useState('');
  const [processStale, setProcessStale] = useState(false);
  const [saving, setSaving] = useState(false);
  const [claimTargetId, setClaimTargetId] = useState('');
  const [claimTargetNonce, setClaimTargetNonce] = useState(0);
  const [claimTargets, setClaimTargets] = useState({
    loading: false,
    error: '',
    data: null,
  });
  const claimLookupId = processOpen && processMethod === CLAIM_METHOD
    ? (processTarget?.exception_id || '')
    : '';

  useEffect(() => {
    let cancelled = false;
    Promise.resolve().then(() => {
      if (cancelled) return;
      setSelectedId('');
      setSelectedWarehouse(null);
      setDetail(null);
      setDetailState({ loading: false, error: '' });
      setProcessOpen(false);
      setProcessTarget(null);
      setProcessError('');
      setProcessStale(false);
      setClaimTargetId('');
      setClaimTargets({ loading: false, error: '', data: null });
      setNotice(null);
    });
    return () => {
      cancelled = true;
    };
  }, [warehouseId]);

  useEffect(() => {
    let cancelled = false;
    const params = new URLSearchParams({
      warehouse_id: String(warehouseId),
      limit: String(PAGE_LIMIT),
    });
    if (statusFilter !== 'ALL') params.set('status', statusFilter);
    if (typeFilter) params.set('exception_type', typeFilter);

    Promise.resolve().then(() => {
      if (cancelled) return;
      setItems([]);
      setTotal(0);
      setListState(warehouseId
        ? { loading: true, error: '' }
        : { loading: false, error: '' });
    });
    if (!warehouseId) {
      return () => {
        cancelled = true;
      };
    }

    (async () => {
      try {
        const response = await api.get(`${EXCEPTIONS_PATH}?${params.toString()}`);
        if (cancelled) return;
        if (!response?.ok) {
          const message = await describeError(response, t, 'errors.load');
          if (!cancelled) setListState({ loading: false, error: message });
          return;
        }
        const data = await readJson(response);
        if (cancelled) return;
        setItems(Array.isArray(data?.items) ? data.items : []);
        setTotal(Number.isFinite(Number(data?.total))
          ? Number(data.total)
          : (Array.isArray(data?.items) ? data.items.length : 0));
        setListState({ loading: false, error: '' });
      } catch {
        if (!cancelled) {
          setListState({
            loading: false,
            error: t('shipyardInboundExceptions.errors.load'),
          });
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [warehouseId, statusFilter, typeFilter, listNonce, t]);

  useEffect(() => {
    let cancelled = false;
    const shouldLoad = Boolean(
      selectedId
      && warehouseId
      && Number(selectedWarehouse) === Number(warehouseId),
    );
    Promise.resolve().then(() => {
      if (cancelled) return;
      setDetail(null);
      setDetailState(
        shouldLoad
          ? { loading: true, error: '' }
          : { loading: false, error: '' },
      );
    });
    if (!shouldLoad) {
      return () => {
        cancelled = true;
      };
    }

    (async () => {
      try {
        const response = await api.get(`${EXCEPTIONS_PATH}/${selectedId}`);
        if (cancelled) return;
        if (!response?.ok) {
          const message = await describeError(response, t, 'errors.load');
          if (!cancelled) setDetailState({ loading: false, error: message });
          return;
        }
        const data = await readJson(response);
        if (cancelled) return;
        if (!data) {
          setDetailState({
            loading: false,
            error: t('shipyardInboundExceptions.errors.load'),
          });
          return;
        }
        setDetail(data);
        setDetailState({ loading: false, error: '' });
      } catch {
        if (!cancelled) {
          setDetailState({
            loading: false,
            error: t('shipyardInboundExceptions.errors.load'),
          });
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [warehouseId, selectedId, selectedWarehouse, detailNonce, t]);

  useEffect(() => {
    let cancelled = false;
    const shouldLoad = Boolean(claimLookupId);
    Promise.resolve().then(() => {
      if (cancelled) return;
      setClaimTargetId('');
      setClaimTargets({
        loading: shouldLoad,
        error: '',
        data: null,
      });
    });
    if (!shouldLoad) {
      return () => {
        cancelled = true;
      };
    }

    (async () => {
      try {
        const response = await api.get(
          `${EXCEPTIONS_PATH}/${claimLookupId}/claim-targets`,
        );
        if (cancelled) return;
        if (!response?.ok) {
          const message = await describeError(
            response,
            t,
            'claimTargets.loadError',
          );
          if (!cancelled) {
            setClaimTargets({ loading: false, error: message, data: null });
          }
          return;
        }
        const data = await readJson(response);
        if (cancelled) return;
        if (!data) {
          setClaimTargets({
            loading: false,
            error: t('shipyardInboundExceptions.claimTargets.loadError'),
            data: null,
          });
          return;
        }
        setClaimTargets({ loading: false, error: '', data });
      } catch {
        if (!cancelled) {
          setClaimTargets({
            loading: false,
            error: t('shipyardInboundExceptions.claimTargets.loadError'),
            data: null,
          });
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [claimLookupId, claimTargetNonce, t]);

  const detailMatches = Boolean(
    selectedId
    && detail
    && detail.exception_id === selectedId
    && Number(detail.warehouse_id) === Number(warehouseId)
    && Number(selectedWarehouse) === Number(warehouseId),
  );
  const selected = detailMatches ? detail : null;
  const processMatches = Boolean(
    processTarget
    && processTarget.exception_id === selectedId
    && Number(processTarget.warehouse_id) === Number(warehouseId),
  );
  const processView = (processMatches && selected) || processTarget;
  const methods = allowedHandlingMethods(processView);
  const processIsOpen = processView?.status === 'OPEN';
  const canSubmit = Boolean(
    processIsOpen
    && !processStale
    && methods.length > 0
    && processMethod,
  );
  const claimTargetItems = Array.isArray(claimTargets.data?.items)
    ? claimTargets.data.items
    : [];
  const claimTargetValid = claimTargetItems.some(
    (item) => item.ticket_id === claimTargetId,
  );
  const selectedMethodIsStock = STOCK_METHODS.includes(processMethod);

  const openDetail = (exception) => {
    setNotice(null);
    setDetail(null);
    setDetailState({ loading: true, error: '' });
    setSelectedId(exception.exception_id);
    setSelectedWarehouse(warehouseId);
  };

  const closeDetail = () => {
    if (saving) return;
    setSelectedId('');
    setSelectedWarehouse(null);
    setDetail(null);
    setDetailState({ loading: false, error: '' });
    setProcessOpen(false);
    setProcessTarget(null);
    setProcessError('');
    setProcessStale(false);
    setClaimTargetId('');
    setClaimTargets({ loading: false, error: '', data: null });
  };

  const retryDetail = () => {
    setDetail(null);
    setDetailState({ loading: true, error: '' });
    setDetailNonce((value) => value + 1);
  };

  const openProcess = () => {
    if (!selected || selected.status !== 'OPEN' || !canWrite) return;
    const nextMethods = allowedHandlingMethods(selected);
    setProcessTarget(selected);
    setProcessMethod(nextMethods[0] || '');
    setProcessNote('');
    setProcessError('');
    setProcessStale(false);
    setClaimTargetId('');
    setClaimTargets({ loading: false, error: '', data: null });
    setProcessOpen(true);
  };

  const closeProcess = () => {
    if (saving) return;
    setProcessOpen(false);
    setProcessTarget(null);
    setProcessNote('');
    setProcessError('');
    setProcessStale(false);
    setClaimTargetId('');
    setClaimTargets({ loading: false, error: '', data: null });
  };

  const submitProcess = async () => {
    if (!processTarget || !processIsOpen || processStale || saving) return;
    const note = processNote.trim();
    const noteLength = Array.from(note).length;
    if (!processMethod) {
      setProcessError(t('shipyardInboundExceptions.process.methodRequired'));
      return;
    }
    if (processMethod === CLAIM_METHOD && !claimTargetValid) {
      setProcessError(t('shipyardInboundExceptions.claimTargets.required'));
      return;
    }
    if (!note) {
      setProcessError(t('shipyardInboundExceptions.process.noteRequired'));
      return;
    }
    if (noteLength > 500) {
      setProcessError(t('shipyardInboundExceptions.process.noteTooLong'));
      return;
    }

    setSaving(true);
    setProcessError('');
    try {
      const processPayload = { handling_method: processMethod, note };
      if (processMethod === CLAIM_METHOD) {
        processPayload.ticket_id = claimTargetId;
      }
      const response = await api.post(
        `${EXCEPTIONS_PATH}/${processTarget.exception_id}/process`,
        processPayload,
      );
      if (!response?.ok) {
        if (response?.status === 409) {
          setProcessStale(true);
          setProcessError(t('shipyardInboundExceptions.process.stateChanged'));
          setDetailNonce((value) => value + 1);
          setListNonce((value) => value + 1);
          return;
        }
        setProcessError(await describeError(response, t, 'errors.process'));
        return;
      }

      setProcessOpen(false);
      setProcessTarget(null);
      setProcessNote('');
      setProcessError('');
      setProcessStale(false);
      setClaimTargetId('');
      setClaimTargets({ loading: false, error: '', data: null });
      setNotice({
        type: 'success',
        text: t('shipyardInboundExceptions.process.success', {
          method: methodLabel(t, processMethod),
        }),
      });
      setDetailNonce((value) => value + 1);
      setListNonce((value) => value + 1);
    } catch {
      setProcessError(t('shipyardInboundExceptions.errors.process'));
    } finally {
      setSaving(false);
    }
  };

  const listError = listState.error;
  const hasMoreThanShown = total > items.length;

  return (
    <div
      className="shipyard-page inbound-exception-page"
      data-testid="inbound-exceptions-page"
    >
      <PageHeader title={t('shipyardInboundExceptions.title')} />
      <p className="settings-note">{t('shipyardInboundExceptions.subtitle')}</p>
      <p className="settings-note inbound-exception-future-note">
        {t('shipyardInboundExceptions.futureNote')}
      </p>

      {!canRead ? (
        <div className="inbound-empty" data-testid="inbound-exceptions-forbidden">
          {t('shipyardInboundExceptions.errors.forbidden')}
        </div>
      ) : !warehouseId ? (
        <div
          className="inbound-empty"
          data-testid="inbound-exceptions-warehouse-required"
        >
          {t('shipyardInboundExceptions.warehouseRequired')}
        </div>
      ) : (
        <>
          {notice && (
            <div
              className={`shipyard-notice shipyard-notice-${notice.type}`}
              role={notice.type === 'error' ? 'alert' : 'status'}
              data-testid="inbound-exceptions-notice"
            >
              <span>{notice.text}</span>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setNotice(null)}
              >
                {t('common.close')}
              </button>
            </div>
          )}

          <section className="settings-section inbound-exception-panel">
            <div className="inbound-exception-toolbar">
              <div className="filter-bar inbound-exception-filters">
                <select
                  className="form-select"
                  aria-label={t('shipyardInboundExceptions.filters.status')}
                  data-testid="inbound-exceptions-status-filter"
                  value={statusFilter}
                  onChange={(event) => {
                    setNotice(null);
                    setStatusFilter(event.target.value);
                  }}
                >
                  {STATUS_FILTERS.map((code) => (
                    <option key={code} value={code}>
                      {code === 'ALL'
                        ? t('shipyardInboundExceptions.filters.statusOptions.ALL')
                        : statusLabel(t, code)}
                    </option>
                  ))}
                </select>
                <select
                  className="form-select"
                  aria-label={t('shipyardInboundExceptions.filters.type')}
                  data-testid="inbound-exceptions-type-filter"
                  value={typeFilter}
                  onChange={(event) => {
                    setNotice(null);
                    setTypeFilter(event.target.value);
                  }}
                >
                  <option value="">
                    {t('shipyardInboundExceptions.filters.allTypes')}
                  </option>
                  {EXCEPTION_TYPES.map((code) => (
                    <option key={code} value={code}>
                      {typeLabel(t, code)}
                    </option>
                  ))}
                </select>
              </div>
              <div
                className="inbound-exception-count"
                data-testid="inbound-exceptions-count"
              >
                {listState.loading
                  ? t('shipyardInboundExceptions.list.loading')
                  : t('shipyardInboundExceptions.list.count', { total })}
              </div>
            </div>

            {listState.loading && (
              <div
                className="inbound-empty"
                data-testid="inbound-exceptions-loading"
              >
                {t('shipyardInboundExceptions.list.loading')}
              </div>
            )}

            {listError && (
              <div
                className="inbound-empty inbound-exception-error"
                role="alert"
                data-testid="inbound-exceptions-error"
              >
                <span>{listError}</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  data-testid="inbound-exceptions-retry"
                  onClick={() => setListNonce((value) => value + 1)}
                >
                  {t('shipyardInboundExceptions.list.retry')}
                </button>
              </div>
            )}

            {!listState.loading && !listError && items.length === 0 && (
              <div
                className="inbound-empty"
                data-testid="inbound-exceptions-empty"
              >
                {t('shipyardInboundExceptions.list.empty')}
              </div>
            )}

            {!listState.loading && !listError && items.length > 0 && (
              <>
                <div
                  className="inbound-exception-list"
                  data-testid="inbound-exceptions-list"
                >
                  {items.map((exception) => (
                    <ExceptionCard
                      key={exception.exception_id}
                      exception={exception}
                      t={t}
                      onOpen={openDetail}
                      testId={`inbound-exception-row-${exception.exception_id}`}
                    />
                  ))}
                </div>
                {hasMoreThanShown && (
                  <p
                    className="settings-note inbound-exception-limit"
                    data-testid="inbound-exceptions-limit"
                  >
                    {t('shipyardInboundExceptions.list.limitHint', {
                      total,
                      shown: items.length,
                    })}
                  </p>
                )}
              </>
            )}
          </section>

          {selectedId && (
            <Modal
              title={t('shipyardInboundExceptions.detail.title')}
              onClose={closeDetail}
              size="wide"
              footer={(
                <>
                  <button
                    type="button"
                    className="btn"
                    onClick={closeDetail}
                    disabled={saving}
                  >
                    {t('common.close')}
                  </button>
                  {selected
                    && selected.status === 'OPEN'
                    && canWrite
                    && allowedHandlingMethods(selected).length > 0 && (
                      <button
                        type="button"
                        className="btn btn-primary"
                        data-testid="inbound-exception-process-open"
                        onClick={openProcess}
                        disabled={saving}
                      >
                        {t('shipyardInboundExceptions.detail.process')}
                      </button>
                    )}
                </>
              )}
            >
              <div data-testid="inbound-exception-detail">
                {detailState.loading && (
                  <div className="inbound-empty">
                    {t('shipyardInboundExceptions.detail.loading')}
                  </div>
                )}
                {detailState.error && (
                  <div className="inbound-empty inbound-exception-error" role="alert">
                    <span>{detailState.error}</span>
                    <button
                      type="button"
                      className="btn btn-sm"
                      data-testid="inbound-exception-detail-retry"
                      onClick={retryDetail}
                    >
                      {t('shipyardInboundExceptions.detail.retry')}
                    </button>
                  </div>
                )}
                {selected && (
                  <div className="inbound-exception-detail">
                    <div className="inbound-exception-detail-head">
                      <div className="inbound-exception-detail-title">
                        <span className={`inbound-exception-type type-${selected.exception_type}`}>
                          {typeLabel(t, selected.exception_type)}
                        </span>
                        <span className={`inbound-exception-status ${selected.status === 'OPEN' ? 'is-open' : 'is-processed'}`}>
                          {statusLabel(t, selected.status)}
                        </span>
                        <span className="inbound-exception-suffix">
                          {t('shipyardInboundExceptions.card.suffix')}
                          {' '}
                          {textValue(selected.tag_suffix) || '—'}
                        </span>
                      </div>
                      <span className="inbound-exception-detail-id">
                        {t('shipyardInboundExceptions.detail.exceptionId')}
                        {' '}
                        {selected.exception_id}
                      </span>
                    </div>

                    {selected.status === 'PROCESSED' && (
                      <div className="shipyard-notice shipyard-notice-success inbound-exception-readonly">
                        {t('shipyardInboundExceptions.detail.processedReadOnly')}
                      </div>
                    )}
                    {selected.status === 'OPEN' && !canWrite && (
                      <div className="shipyard-notice shipyard-notice-warning inbound-exception-readonly">
                        {t('shipyardInboundExceptions.detail.readOnly')}
                      </div>
                    )}

                    <section className="inbound-exception-detail-section">
                      <h4>{t('shipyardInboundExceptions.detail.ticketFeatures')}</h4>
                      {hasTicketFeatures(selected) ? (
                        <FeatureGrid entity={selected} t={t} />
                      ) : (
                        <div className="inbound-exception-no-ticket">
                          {t('shipyardInboundExceptions.detail.noTicketFeatures')}
                        </div>
                      )}
                    </section>

                    <div className="inbound-exception-detail-columns">
                      <section className="inbound-exception-detail-section">
                        <h4>{t('shipyardInboundExceptions.detail.exceptionInfo')}</h4>
                        <div className="inbound-exception-detail-grid">
                          <DetailValue
                            label={t('shipyardInboundExceptions.card.quantity')}
                            value={formatQuantity(selected.quantity)}
                          />
                          <DetailValue
                            label={t('shipyardInboundExceptions.card.actualQuantity')}
                            value={formatQuantity(selected.actual_quantity)}
                          />
                          <DetailValue
                            label={t('shipyardInboundExceptions.card.quality')}
                            value={qualityLabel(t, selected.quality_status)}
                          />
                          <DetailValue
                            label={t('shipyardInboundExceptions.card.location')}
                            value={textValue(selected.location_path)}
                          />
                          <DetailValue
                            label={t('shipyardInboundExceptions.card.group')}
                            value={textValue(selected.no_ticket_group_id)
                              ? shortId(selected.no_ticket_group_id)
                              : '—'}
                          />
                          <DetailValue
                            label={t('shipyardInboundExceptions.detail.scanStatus')}
                            value={scanStatusLabel(t, selected.scan_status)}
                          />
                        </div>
                      </section>

                      <section className="inbound-exception-detail-section">
                        <h4>{t('shipyardInboundExceptions.detail.processingInfo')}</h4>
                        <div className="inbound-exception-detail-grid">
                          <DetailValue
                            label={t('shipyardInboundExceptions.card.handling')}
                            value={methodLabel(t, selected.handling_method)}
                          />
                          <DetailValue
                            label={t('shipyardInboundExceptions.card.processedBy')}
                            value={textValue(selected.processed_by)}
                          />
                          <DetailValue
                            label={t('shipyardInboundExceptions.card.processedAt')}
                            value={formatDateTime(selected.processed_at)}
                          />
                          <DetailValue
                            label={t('shipyardInboundExceptions.detail.createdBy')}
                            value={textValue(selected.created_by)}
                          />
                          <DetailValue
                            label={t('shipyardInboundExceptions.detail.createdAt')}
                            value={formatDateTime(selected.created_at)}
                          />
                          <DetailValue
                            label={t('shipyardInboundExceptions.detail.updatedAt')}
                            value={formatDateTime(selected.updated_at)}
                          />
                        </div>
                      </section>
                    </div>

                    <section className="inbound-exception-detail-section">
                      <h4>{t('shipyardInboundExceptions.detail.documents')}</h4>
                      <div className="inbound-exception-detail-grid">
                        <DetailValue
                          label={t('shipyardInboundExceptions.card.batch')}
                          value={selected.batch_id}
                        />
                        <DetailValue
                          label={t('shipyardInboundExceptions.detail.batchSource')}
                          value={batchSourceLabel(t, selected.batch_source)}
                        />
                        <DetailValue
                          label={t('shipyardInboundExceptions.detail.deliveryNote')}
                          value={textValue(selected.delivery_note_no)}
                        />
                        <DetailValue
                          label={t('shipyardInboundExceptions.detail.arrivalDate')}
                          value={textValue(selected.arrival_date)}
                        />
                        <DetailValue
                          label={t('shipyardInboundExceptions.card.manifest')}
                          value={textValue(selected.manifest_no)}
                        />
                        <DetailValue
                          label={t('shipyardInboundExceptions.detail.manifestId')}
                          value={textValue(selected.manifest_id)}
                        />
                        <DetailValue
                          label={t('shipyardInboundExceptions.card.ticket')}
                          value={textValue(selected.ticket_no)}
                        />
                        <DetailValue
                          label={t('shipyardInboundExceptions.detail.ticketId')}
                          value={textValue(selected.ticket_id)}
                        />
                      </div>
                    </section>

                    <section className="inbound-exception-detail-section">
                      <h4>{t('shipyardInboundExceptions.detail.scan')}</h4>
                      <div className="inbound-exception-detail-grid">
                        <DetailValue
                          label={t('shipyardInboundExceptions.detail.scanPallet')}
                          value={textValue(selected.scan_pallet_id)}
                        />
                        <DetailValue
                          label={t('shipyardInboundExceptions.card.suffix')}
                          value={textValue(selected.tag_suffix) || '—'}
                        />
                      </div>
                      {selected.photo_url ? (
                        <a
                          className="inbound-exception-photo-link"
                          href={selected.photo_url}
                          target="_blank"
                          rel="noreferrer"
                        >
                          <img
                            className="inbound-exception-photo"
                            src={selected.photo_url}
                            alt={t('shipyardInboundExceptions.detail.photoAlt', {
                              type: typeLabel(t, selected.exception_type),
                            })}
                            data-testid="inbound-exception-photo"
                          />
                          <span>
                            {t('shipyardInboundExceptions.detail.openPhoto')}
                            {selected.photo_file_name
                              ? ` · ${selected.photo_file_name}`
                              : ''}
                          </span>
                        </a>
                      ) : (
                        <p className="settings-note">
                          {t('shipyardInboundExceptions.detail.noPhoto')}
                        </p>
                      )}
                    </section>

                    <section className="inbound-exception-detail-section">
                      <h4>{t('shipyardInboundExceptions.detail.note')}</h4>
                      <p className="inbound-exception-note">
                        {textValue(selected.note)
                          || t('shipyardInboundExceptions.detail.emptyNote')}
                      </p>
                    </section>
                  </div>
                )}
              </div>
            </Modal>
          )}

          {processOpen && processView && (
            <Modal
              title={t('shipyardInboundExceptions.process.title', {
                type: typeLabel(t, processView.exception_type),
              })}
              onClose={closeProcess}
              size="lg"
              footer={(
                <>
                  <button
                    type="button"
                    className="btn"
                    data-testid="inbound-exception-process-cancel"
                    onClick={closeProcess}
                    disabled={saving}
                  >
                    {t('shipyardInboundExceptions.process.cancel')}
                  </button>
                  {canSubmit && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      data-testid="inbound-exception-process-submit"
                      onClick={submitProcess}
                      disabled={saving}
                    >
                      {saving
                        ? t('shipyardInboundExceptions.process.submitting')
                        : t('shipyardInboundExceptions.process.submit')}
                    </button>
                  )}
                </>
              )}
            >
              <div data-testid="inbound-exception-process">
                <div className="inbound-exception-process-summary">
                  <div className="inbound-exception-process-line">
                    {t('shipyardInboundExceptions.process.exceptionLine', {
                      type: typeLabel(t, processView.exception_type),
                      suffix: textValue(processView.tag_suffix) || '—',
                      location: textValue(processView.location_path) || '—',
                    })}
                  </div>
                  <div className="inbound-exception-process-line">
                    {t('shipyardInboundExceptions.process.ticketLine', {
                      ticket: textValue(processView.ticket_no)
                        || t('shipyardInboundExceptions.process.noTicket'),
                    })}
                  </div>
                  <div className="inbound-exception-process-line">
                    {t('shipyardInboundExceptions.process.batchLine', {
                      batch: textValue(processView.batch_id) || '—',
                    })}
                  </div>
                </div>

                <div className="shipyard-notice shipyard-notice-warning inbound-exception-warning">
                  {selectedMethodIsStock
                    ? t(`shipyardInboundExceptions.process.stockWarnings.${processMethod}`)
                    : t('shipyardInboundExceptions.process.warning')}
                </div>

                {methods.length > 0 ? (
                  <>
                    <div className="form-group">
                      <label id="inbound-exception-method-label">
                        {t('shipyardInboundExceptions.process.method')}
                      </label>
                      <div
                        className="inbound-exception-method-options"
                        role="radiogroup"
                        aria-labelledby="inbound-exception-method-label"
                      >
                        {methods.map((method) => (
                          <label
                            key={method}
                            className={`inbound-exception-method-option ${processMethod === method ? 'is-selected' : ''}`}
                          >
                            <input
                              type="radio"
                              name="inbound_exception_method"
                              value={method}
                              checked={processMethod === method}
                              disabled={processStale || !processIsOpen}
                              onChange={(event) => {
                                setProcessMethod(event.target.value);
                                if (processError) setProcessError('');
                              }}
                            />
                            <span>{methodLabel(t, method)}</span>
                          </label>
                        ))}
                      </div>
                    </div>

                    {processMethod === CLAIM_METHOD && (
                      <div
                        className="inbound-exception-claim"
                        data-testid="inbound-exception-claim-targets"
                      >
                        <div className="inbound-exception-claim-head">
                          <h4>{t('shipyardInboundExceptions.claimTargets.title')}</h4>
                          <span className="settings-note">
                            {t('shipyardInboundExceptions.claimTargets.hint')}
                          </span>
                        </div>

                        {claimTargets.loading && (
                          <div
                            className="inbound-empty"
                            data-testid="inbound-exception-claim-loading"
                          >
                            {t('shipyardInboundExceptions.claimTargets.loading')}
                          </div>
                        )}

                        {claimTargets.error && (
                          <div
                            className="inbound-empty inbound-exception-error"
                            role="alert"
                            data-testid="inbound-exception-claim-error"
                          >
                            <span>{claimTargets.error}</span>
                            <button
                              type="button"
                              className="btn btn-sm"
                              data-testid="inbound-exception-claim-retry"
                              onClick={() => {
                                setClaimTargetNonce((value) => value + 1);
                              }}
                            >
                              {t('shipyardInboundExceptions.claimTargets.retry')}
                            </button>
                          </div>
                        )}

                        {!claimTargets.loading
                          && !claimTargets.error
                          && claimTargetItems.length === 0 && (
                            <div
                              className="inbound-empty"
                              data-testid="inbound-exception-claim-empty"
                            >
                              {t(
                                claimTargets.data?.bin_id == null
                                  ? 'shipyardInboundExceptions.claimTargets.noBin'
                                  : 'shipyardInboundExceptions.claimTargets.empty',
                              )}
                            </div>
                          )}

                        {!claimTargets.loading
                          && !claimTargets.error
                          && claimTargetItems.length > 0 && (
                            <div
                              className="inbound-exception-claim-options"
                              role="radiogroup"
                              aria-label={t('shipyardInboundExceptions.claimTargets.title')}
                            >
                              {claimTargetItems.map((item) => (
                                <label
                                  key={item.ticket_id}
                                  className={`inbound-exception-claim-option ${claimTargetId === item.ticket_id ? 'is-selected' : ''}`}
                                  data-testid={`inbound-exception-claim-target-${item.ticket_id}`}
                                >
                                  <div className="inbound-exception-claim-option-head">
                                    <input
                                      type="radio"
                                      name="inbound_exception_claim_target"
                                      value={item.ticket_id}
                                      checked={claimTargetId === item.ticket_id}
                                      disabled={processStale || !processIsOpen}
                                      onChange={(event) => {
                                        setClaimTargetId(event.target.value);
                                        if (processError) setProcessError('');
                                      }}
                                    />
                                    <strong>{textValue(item.ticket_no) || '—'}</strong>
                                    <span className="inbound-exception-claim-status">
                                      {t(`shipyardInboundExceptions.claimTargets.statuses.${item.status}`, {
                                        defaultValue: String(item.status || '—'),
                                      })}
                                    </span>
                                  </div>
                                  <div className="inbound-exception-claim-meta">
                                    <span>
                                      {t('shipyardInboundExceptions.claimTargets.location')}
                                      {'：'}
                                      {textValue(item.location_path) || '—'}
                                    </span>
                                    <span>
                                      {t('shipyardInboundExceptions.claimTargets.quantities', {
                                        declared: formatQuantity(item.declared_quantity),
                                        received: formatQuantity(item.received_quantity),
                                        onHand: formatQuantity(item.on_hand_quantity),
                                        shortage: formatQuantity(item.shortage_quantity),
                                      })}
                                    </span>
                                  </div>
                                  <FeatureGrid entity={item} t={t} />
                                  <div className="inbound-exception-claim-suffix">
                                    {t('shipyardInboundExceptions.claimTargets.suffixLine', {
                                      expected: (item.expected_tag_suffixes || []).join('、') || '—',
                                      existing: (item.existing_tag_suffixes || []).join('、') || '—',
                                    })}
                                  </div>
                                </label>
                              ))}
                            </div>
                          )}
                      </div>
                    )}

                    <div className="form-group">
                      <label htmlFor="inbound-exception-note">
                        {t('shipyardInboundExceptions.process.noteLabel')}
                      </label>
                      <textarea
                        id="inbound-exception-note"
                        className="form-input"
                        rows={4}
                        value={processNote}
                        placeholder={t('shipyardInboundExceptions.process.notePlaceholder')}
                        data-testid="inbound-exception-note"
                        disabled={processStale || !processIsOpen}
                        onChange={(event) => {
                          setProcessNote(event.target.value);
                          if (processError) setProcessError('');
                        }}
                      />
                      <div
                        className={`inbound-exception-note-count ${Array.from(processNote.trim()).length > 500 ? 'is-over' : ''}`}
                      >
                        {t('shipyardInboundExceptions.process.noteCount', {
                          count: Array.from(processNote.trim()).length,
                        })}
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="inbound-empty">
                    {t('shipyardInboundExceptions.process.noActions')}
                  </div>
                )}

                {(processStale || !processIsOpen) && (
                  <div className="shipyard-notice shipyard-notice-warning">
                    {t('shipyardInboundExceptions.process.stale')}
                  </div>
                )}

                {processError && (
                  <div
                    className="inbound-exception-process-error"
                    role="alert"
                    data-testid="inbound-exception-process-error"
                  >
                    {processError}
                  </div>
                )}
              </div>
            </Modal>
          )}
        </>
      )}
    </div>
  );
}

import { useState, useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.js';
import DataTable from '../components/DataTable.jsx';
import PageHeader from '../components/PageHeader.jsx';
import Modal from '../components/Modal.jsx';
import {
  LEGACY_ACTION_VALUES,
  SHIPYARD_ACTION_VALUES,
  auditActionTagClass,
  extractAuditBusinessId,
  parseAuditDetails,
} from '../audit.js';

const FILTER_LABEL_STYLE = {
  display: 'block', fontSize: 10, fontWeight: 600,
  color: 'var(--text-secondary)', marginBottom: 4,
  textTransform: 'uppercase', letterSpacing: 0.5,
};

function fmtTimestamp(iso) {
  if (!iso) return '-';
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

function formatValue(v) {
  if (v === null || v === undefined) return '-';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

function ActionBadge({ action }) {
  const { t } = useTranslation();
  const label = t(`audit.actions.${action}`, { defaultValue: action });
  return (
    <span
      className={`tag ${auditActionTagClass(action)}`}
      title={action}
      style={{ fontFamily: 'var(--mono)', fontSize: 10, letterSpacing: 0.4 }}
    >
      {label}
    </span>
  );
}

function EntityCell({ row }) {
  const { t } = useTranslation();
  const identifier = extractAuditBusinessId(row.details)
    || (typeof row.entity_name === 'string' && row.entity_name.trim()
      ? row.entity_name.trim()
      : null);
  const entityLabel = row.entity_type
    ? t(`audit.entities.${row.entity_type}`, { defaultValue: row.entity_type })
    : null;
  const entityId = Number(row.entity_id) > 0 ? String(row.entity_id) : null;
  if (!entityLabel && !identifier) {
    return <span style={{ color: 'var(--text-tertiary)' }}>-</span>;
  }
  return (
    <div style={{ display: 'inline-flex', alignItems: 'baseline', gap: 6 }}>
      {entityLabel && (
        <span
          title={row.entity_type || undefined}
          style={{
            fontSize: 10, fontWeight: 600, color: 'var(--text-tertiary)',
            textTransform: 'uppercase', letterSpacing: 0.4,
          }}
        >
          {entityLabel}
        </span>
      )}
      {identifier ? (
        <span className="mono" style={{ fontSize: 12 }}>{identifier}</span>
      ) : entityId ? (
        <span className="mono" style={{ fontSize: 12 }}>#{entityId}</span>
      ) : null}
    </div>
  );
}

function DetailsChips({ row }) {
  const { t } = useTranslation();
  const parsed = useMemo(() => parseAuditDetails(row.details), [row.details]);
  if (!parsed || Object.keys(parsed).length === 0) {
    return <span style={{ color: 'var(--text-tertiary)' }}>-</span>;
  }
  const entries = Object.entries(parsed);
  const visible = entries.slice(0, 3);
  const overflow = entries.length - visible.length;
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
      {visible.map(([k, v]) => (
        <span key={k} style={{
          display: 'inline-flex', alignItems: 'center', gap: 4,
          background: 'var(--surface)', border: '1px solid var(--border)',
          borderRadius: 4, padding: '1px 6px', fontSize: 11,
          maxWidth: 240, whiteSpace: 'nowrap',
          overflow: 'hidden', textOverflow: 'ellipsis',
        }}>
          <span style={{ color: 'var(--text-secondary)' }}>{k}</span>
          <span className="mono" style={{
            overflow: 'hidden', textOverflow: 'ellipsis',
          }}>
            {formatValue(v)}
          </span>
        </span>
      ))}
      {overflow > 0 && (
        <span style={{
          fontSize: 11, color: 'var(--text-tertiary)',
          alignSelf: 'center', fontStyle: 'italic',
        }}>
          {t('common.more', { count: overflow })}
        </span>
      )}
    </div>
  );
}

// The shipyard admin logs every business action through the full audit feed.
// The legacy SKU-based item-history view is intentionally not linked here
// because shipyard tickets are not catalog items.
export default function AuditLog() {
  const { t } = useTranslation();
  return (
    <div>
      <PageHeader title={t('audit.title')} />
      <FullAuditLogView />
    </div>
  );
}
function FullAuditLogView() {
  const { t } = useTranslation();
  const [logs, setLogs] = useState([]);
  const [pagination, setPagination] = useState(null);
  const [page, setPage] = useState(1);
  const [filters, setFilters] = useState({
    action_type: '', user_id: '', start_date: '', end_date: '',
  });
  const [selected, setSelected] = useState(null);
  const [sortKey, setSortKey] = useState('created_at');
  const [sortDir, setSortDir] = useState('desc');

  async function loadLogs() {
    const params = new URLSearchParams({ page, per_page: 50 });
    if (filters.action_type) params.set('action_type', filters.action_type);
    if (filters.user_id) params.set('user_id', filters.user_id);
    if (filters.start_date) params.set('start_date', filters.start_date);
    if (filters.end_date) params.set('end_date', filters.end_date);
    params.set('sort_by', sortKey);
    params.set('sort_direction', sortDir);
    const res = await api.get(`/admin/audit-log?${params}`);
    if (res?.ok) {
      const data = await res.json();
      setLogs(data.entries || []);
      setPagination({
        page: data.page, pages: data.pages,
        total: data.total, per_page: data.per_page,
      });
    }
  }

  // loadLogs only writes state after the API promise resolves, which the
  // compiler's synchronous-effect check cannot see through the async call.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { loadLogs(); }, [page, filters, sortKey, sortDir]); // eslint-disable-line react-hooks/exhaustive-deps

  function updateFilter(key, value) {
    setFilters((prev) => ({ ...prev, [key]: value }));
    setPage(1);
  }

  function clearFilters() {
    setFilters({ action_type: '', user_id: '', start_date: '', end_date: '' });
    setPage(1);
  }

  function handleSort(key) {
    if (sortKey === key) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir('asc');
    }
    setPage(1);
  }

  const hasFilters = !!(
    filters.action_type || filters.user_id ||
    filters.start_date || filters.end_date
  );

  const actionLabel = (action) => t(`audit.actions.${action}`, {
    defaultValue: action,
  });

  return (
    <div>
      <div style={{
        display: 'flex', alignItems: 'flex-end', gap: 12, flexWrap: 'wrap',
        padding: 12, background: 'var(--surface)',
        border: '1px solid var(--border)', borderRadius: 6,
        marginBottom: 16,
      }}>
        <div style={{ minWidth: 200 }}>
          <label style={FILTER_LABEL_STYLE}>{t('audit.action')}</label>
          <select
            className="form-select"
            value={filters.action_type}
            onChange={(e) => updateFilter('action_type', e.target.value)}
          >
            <option value="">{t('audit.allActions')}</option>
            <optgroup label={t('audit.actionGroups.shipyard')}>
              {SHIPYARD_ACTION_VALUES.map((action) => (
                <option key={action} value={action}>{actionLabel(action)}</option>
              ))}
            </optgroup>
            <optgroup label={t('audit.actionGroups.legacy')}>
              {LEGACY_ACTION_VALUES.map((action) => (
                <option key={action} value={action}>{actionLabel(action)}</option>
              ))}
            </optgroup>
          </select>
        </div>
        <div style={{ minWidth: 140 }}>
          <label style={FILTER_LABEL_STYLE}>{t('audit.user')}</label>
          <input
            className="form-input"
            placeholder={t('audit.usernamePlaceholder')}
            value={filters.user_id}
            onChange={(e) => updateFilter('user_id', e.target.value)}
          />
        </div>
        <div>
          <label style={FILTER_LABEL_STYLE}>{t('audit.from')}</label>
          <input
            className="form-input"
            type="date"
            value={filters.start_date}
            onChange={(e) => updateFilter('start_date', e.target.value)}
          />
        </div>
        <div>
          <label style={FILTER_LABEL_STYLE}>{t('audit.to')}</label>
          <input
            className="form-input"
            type="date"
            value={filters.end_date}
            onChange={(e) => updateFilter('end_date', e.target.value)}
          />
        </div>
        {hasFilters && (
          <button className="btn btn-sm" onClick={clearFilters}>{t('common.clear')}</button>
        )}
      </div>

      <AuditTable
        logs={logs}
        pagination={pagination}
        onPageChange={setPage}
        onRowClick={setSelected}
        sortKey={sortKey}
        sortDir={sortDir}
        onSort={handleSort}
        emptyMessage={
          hasFilters
            ? t('audit.noMatch')
            : t('audit.empty')
        }
      />

      {selected && (
        <AuditDetailModal entry={selected} onClose={() => setSelected(null)} />
      )}
    </div>
  );
}

function auditColumns(t) {
  return [
  {
    key: 'created_at',
    label: t('audit.when'),
    sortable: true,
    render: (r) => (
      <span className="mono" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
        {fmtTimestamp(r.created_at)}
      </span>
    ),
  },
  {
    key: 'action_type',
    label: t('audit.action'),
    sortable: true,
    render: (r) => <ActionBadge action={r.action_type} />,
  },
  {
    key: 'entity_type',
    label: t('audit.entity'),
    sortable: true,
    render: (r) => <EntityCell row={r} />,
  },
  {
    key: 'user_id',
    label: t('audit.user'),
    sortable: true,
    render: (r) => (
      <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: 6 }}>
        <span className="mono" style={{ fontSize: 12 }}>
          {r.username || r.user_id || '-'}
        </span>
        {r.warehouse_code && (
          <span style={{
            fontSize: 10, color: 'var(--text-tertiary)',
            fontFamily: 'var(--mono)',
          }}>
            @{r.warehouse_code}
          </span>
        )}
      </span>
    ),
  },
  {
    key: 'details',
    label: t('audit.details'),
    render: (r) => <DetailsChips row={r} />,
  },
  ];
}

function AuditTable({
  logs, pagination, onPageChange, onRowClick,
  sortKey, sortDir, onSort, emptyMessage,
}) {
  const { t } = useTranslation();
  return (
    <DataTable
      rowKey="log_id"
      columns={auditColumns(t)}
      data={logs}
      pagination={pagination}
      onPageChange={onPageChange}
      onRowClick={onRowClick}
      sortKey={sortKey}
      sortDir={sortDir}
      onSort={onSort}
      emptyMessage={emptyMessage}
    />
  );
}

function AuditDetailModal({ entry, onClose }) {
  const { t } = useTranslation();
  const details = parseAuditDetails(entry.details);
  const hasDetails = details && Object.keys(details).length > 0;

  function copyJson() {
    if (!hasDetails) return;
    navigator.clipboard?.writeText(JSON.stringify(details, null, 2));
  }

  return (
    <Modal
      title={t('audit.modalTitle')}
      onClose={onClose}
      footer={<button className="btn" onClick={onClose}>{t('common.close')}</button>}
    >
      <div style={{
        display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
        marginBottom: 14, paddingBottom: 12,
        borderBottom: '1px solid var(--border)',
      }}>
        <ActionBadge action={entry.action_type} />
        <span className="mono" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
          {fmtTimestamp(entry.created_at)}
        </span>
      </div>

      <div style={{
        display: 'grid', gridTemplateColumns: '110px 1fr',
        gap: '8px 14px', fontSize: 13, marginBottom: 16,
      }}>
        <KV label={t('audit.entity')}>
          <EntityCell row={entry} />
          {entry.entity_id ? (
            <span className="mono" style={{
              fontSize: 11, color: 'var(--text-tertiary)', marginLeft: 6,
            }}>
              id {entry.entity_id}
            </span>
          ) : null}
        </KV>
        <KV label={t('audit.user')}>
          <span className="mono">{entry.username || entry.user_id || '-'}</span>
        </KV>
        {entry.device_id && (
          <KV label={t('audit.device')}>
            <span className="mono" style={{ fontSize: 12 }}>{entry.device_id}</span>
          </KV>
        )}
        {entry.warehouse_code && (
          <KV label={t('audit.warehouse')}>
            <span className="mono" style={{ fontSize: 12 }}>{entry.warehouse_code}</span>
          </KV>
        )}
        <KV label={t('audit.logId')}>
          <span className="mono" style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
            #{entry.log_id}
          </span>
        </KV>
      </div>

      {hasDetails && (
        <div>
          <div style={{
            display: 'flex', alignItems: 'center',
            justifyContent: 'space-between', marginBottom: 8,
          }}>
            <h4 style={{
              fontSize: 11, color: 'var(--text-secondary)',
              textTransform: 'uppercase', letterSpacing: 0.5, fontWeight: 600,
            }}>
              {t('common.eventDetails')}
            </h4>
            <button className="btn btn-sm" onClick={copyJson} title={t('common.copyJsonTitle')}>
              {t('common.copyJson')}
            </button>
          </div>
          <div style={{
            display: 'grid', gridTemplateColumns: 'minmax(120px, 200px) 1fr',
            gap: '4px 14px', fontSize: 12,
            background: 'var(--surface)', border: '1px solid var(--border)',
            borderRadius: 6, padding: 10,
          }}>
            {Object.entries(details).map(([k, v]) => (
              <DetailRow key={k} label={k} value={v} />
            ))}
          </div>
        </div>
      )}
    </Modal>
  );
}

function KV({ label, children }) {
  return (
    <>
      <span style={{ color: 'var(--text-secondary)', fontWeight: 500 }}>{label}</span>
      <span style={{
        display: 'inline-flex', alignItems: 'baseline', flexWrap: 'wrap', gap: 4,
      }}>
        {children}
      </span>
    </>
  );
}

function DetailRow({ label, value }) {
  const isObj = value !== null && typeof value === 'object';
  return (
    <>
      <span style={{ color: 'var(--text-secondary)' }}>{label}</span>
      <span className="mono" style={{
        wordBreak: 'break-word',
        whiteSpace: isObj ? 'pre-wrap' : 'normal',
      }}>
        {isObj ? JSON.stringify(value, null, 2) : formatValue(value)}
      </span>
    </>
  );
}

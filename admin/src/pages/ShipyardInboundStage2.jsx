import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.js';
import Modal from '../components/Modal.jsx';
import PageHeader from '../components/PageHeader.jsx';
import { useAuth } from '../auth.jsx';
import { useWarehouse } from '../warehouse.jsx';
import { friendlyError } from '../utils/friendlyError.js';
import { formatQuantity, ticketStatusLabel } from '../utils/shipyardDisplay.js';

// F104: inbound stage 2. All reads/writes go through the stage 1/2 endpoints
// from B101/B103; this page never changes quantities or exceptions locally.
const BATCHES_PATH = '/shipyard/inbound/receipt-batches';
const MANIFESTS_PATH = '/shipyard/inbound/manifests';
const RECEIVING_BINS_PATH = '/shipyard/inbound/receiving-bins';
const MANIFEST_LIMIT = 200;
const EMPTY_BATCH_TOOLBAR = {
  quality: '',
  allocation: '',
  ticketId: '',
  changeReason: '',
};

const WRITE_ROLES = ['ADMIN', 'SHIPYARD_MANAGER'];
const ALLOCATION_TYPES = ['NORMAL', 'OVER', 'NO_TICKET'];
const QUALITY_TYPES = ['QUALIFIED', 'UNQUALIFIED'];
const FEATURE_FIELDS = [
  ['manufacturer_name', 'feature.manufacturer'],
  ['ship_no', 'feature.shipNo'],
  ['engineering_no', 'feature.engineeringNo'],
  ['production_drawing_no', 'feature.drawingNo'],
  ['material_code', 'feature.materialCode'],
  ['item_name', 'feature.itemName'],
  ['item_spec', 'feature.itemSpec'],
  ['batch_no', 'feature.batchNo'],
  ['factory_pallet_no', 'feature.factoryPalletNo'],
  ['installation_pallet_no', 'feature.installationPalletNo'],
  ['destination', 'feature.destination'],
  ['label_quantity', 'feature.labelQuantity'],
];

const ERROR_KEY_BY_CODE = {
  inbound_batch_finalized: 'shipyardInboundStage2.errors.finalized',
  inbound_scan_state_conflict: 'shipyardInboundStage2.errors.scanState',
  inbound_scan_not_found: 'shipyardInboundStage2.errors.notFound',
  receipt_batch_not_found: 'shipyardInboundStage2.errors.notFound',
  ticket_state_conflict: 'shipyardInboundStage2.errors.ticketState',
  ticket_not_found: 'shipyardInboundStage2.errors.notFound',
  role_forbidden: 'shipyardInboundStage2.errors.roleForbidden',
  shipyard_validation_error: 'shipyardInboundStage2.errors.validation',
  shipyard_state_conflict: 'shipyardInboundStage2.errors.conflict',
  shipyard_conflict: 'shipyardInboundStage2.errors.conflict',
  warehouse_not_found: 'shipyardInboundStage2.errors.warehouse',
};

function textValue(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function listText(value) {
  if (Array.isArray(value)) {
    return value.map(textValue).filter(Boolean).join('、');
  }
  return textValue(value);
}

function shortId(value) {
  const text = textValue(value);
  return text ? text.slice(0, 8) : '—';
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function numberOrZero(value) {
  const number = numberOrNull(value);
  return number === null ? 0 : number;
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
  if (response?.status === 403) return t('shipyardInboundStage2.errors.forbidden');
  if (response?.status === 404) return t('shipyardInboundStage2.errors.notFound');
  if (response?.status === 409) return t('shipyardInboundStage2.errors.conflict');
  return friendlyError(data, t(`shipyardInboundStage2.${fallbackKey}`));
}

function formatDateTime(value) {
  if (!value) return '—';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  const pad = (number) => String(number).padStart(2, '0');
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} `
    + `${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
}

function featureHeading(entity, fallback, t) {
  const item = [textValue(entity?.item_name), textValue(entity?.item_spec)]
    .filter(Boolean)
    .join(' / ');
  if (item) return item;
  const ship = [textValue(entity?.ship_no), textValue(entity?.production_drawing_no)]
    .filter(Boolean)
    .join(' / ');
  if (ship) return ship;
  return textValue(entity?.manufacturer_name)
    || textValue(entity?.material_code)
    || textValue(fallback)
    || t('shipyardInboundStage2.feature.fallback');
}

function manifestHeading(manifest, t) {
  const parts = [
    listText(manifest?.ship_nos),
    listText(manifest?.manufacturer_names),
  ].filter(Boolean);
  if (parts.length > 0) return parts.join(' · ');
  return textValue(manifest?.source_file_name)
    || textValue(manifest?.manifest_no)
    || t('shipyardInboundStage2.batches.noManifest');
}

function binLabel(bin) {
  const zone = [textValue(bin?.zone_code), textValue(bin?.zone_name)]
    .filter(Boolean)
    .join(' / ');
  const code = textValue(bin?.bin_code);
  return [zone, code].filter(Boolean).join(' · ') || String(bin?.bin_id ?? '');
}

function outcomeFor(allocation, qualityStatus) {
  if (!ALLOCATION_TYPES.includes(allocation)) return 'UNASSIGNED';
  if (allocation === 'NO_TICKET') return 'NO_TICKET';
  if (qualityStatus === 'UNQUALIFIED') return 'UNQUALIFIED';
  if (allocation === 'OVER') return 'OVER';
  return 'NORMAL';
}

function scanOutcome(scan) {
  return outcomeFor(scan?.allocation_type, scan?.quality_status);
}

function candidateSignature(candidate) {
  return [
    'ship_no',
    'engineering_no',
    'production_drawing_no',
    'manufacturer_name',
    'material_code',
    'item_name',
    'item_spec',
  ]
    .map((key) => textValue(candidate?.[key]).toLowerCase())
    .join('|');
}

// Same-feature tickets are common in one manifest. Keep them as separate
// candidates and give each a deterministic ordinal alias for display only.
function buildCandidateAliases(candidates) {
  const groups = new Map();
  candidates.forEach((candidate) => {
    const signature = candidateSignature(candidate);
    if (!groups.has(signature)) groups.set(signature, []);
    groups.get(signature).push(candidate);
  });
  const aliases = new Map();
  groups.forEach((group) => {
    if (group.length < 2) return;
    [...group]
      .sort((left, right) => (
        textValue(left.ticket_no).localeCompare(textValue(right.ticket_no))
        || textValue(left.ticket_id).localeCompare(textValue(right.ticket_id))
      ))
      .forEach((candidate, index) => {
        aliases.set(candidate.ticket_id, index + 1);
      });
  });
  return aliases;
}

function buildPreview(scans, candidateById) {
  const active = scans.filter((scan) => scan.status !== 'VOID');
  const groups = new Map();
  const preview = {
    activeCount: active.length,
    unassigned: [],
    missingTicket: [],
    qualified: [],
    unqualified: [],
    over: [],
    noTicket: [],
    tickets: [],
    shortages: [],
  };
  active.forEach((scan) => {
    const outcome = scanOutcome(scan);
    if (outcome === 'UNASSIGNED') preview.unassigned.push(scan);
    if (outcome === 'NORMAL') preview.qualified.push(scan);
    if (outcome === 'UNQUALIFIED') preview.unqualified.push(scan);
    if (outcome === 'OVER') preview.over.push(scan);
    if (outcome === 'NO_TICKET') preview.noTicket.push(scan);
    if (outcome !== 'NO_TICKET' && outcome !== 'UNASSIGNED' && !scan.ticket_id) {
      preview.missingTicket.push(scan);
    }
    if (outcome === 'NO_TICKET' || outcome === 'UNASSIGNED' || !scan.ticket_id) return;
    const candidate = candidateById.get(scan.ticket_id) || null;
    let group = groups.get(scan.ticket_id);
    if (!group) {
      group = {
        ticketId: scan.ticket_id,
        ticketNo: candidate?.ticket_no || shortId(scan.ticket_id),
        candidate,
        qualifiedQuantity: 0,
        palletCount: 0,
        exceptionCount: 0,
        declared: numberOrNull(candidate?.declared_quantity),
        received: numberOrNull(candidate?.received_quantity),
        projectedShortage: null,
      };
      groups.set(scan.ticket_id, group);
    }
    group.palletCount += 1;
    if (outcome === 'NORMAL') {
      group.qualifiedQuantity += numberOrZero(scan.actual_quantity);
    } else {
      group.exceptionCount += 1;
    }
  });
  preview.tickets = [...groups.values()].sort((left, right) => (
    textValue(left.ticketNo).localeCompare(textValue(right.ticketNo))
    || textValue(left.ticketId).localeCompare(textValue(right.ticketId))
  ));
  preview.tickets.forEach((group) => {
    if (group.declared === null) {
      group.projectedShortage = null;
      return;
    }
    const received = group.received === null ? 0 : group.received;
    group.projectedShortage = Math.max(
      group.declared - received - group.qualifiedQuantity,
      0,
    );
    if (group.projectedShortage > 0) preview.shortages.push(group);
  });
  return preview;
}

function FeatureFields({ entity, t }) {
  const fields = FEATURE_FIELDS.map(([key, labelKey]) => ({
    key,
    label: t(`shipyardInboundStage2.${labelKey}`),
    value: textValue(entity?.[key]),
  })).filter((field) => field.value);
  if (fields.length === 0) return null;
  return (
    <span className="inbound-feature-grid">
      {fields.map((field) => (
        <span key={field.key} className="inbound-feature-item">
          <span className="inbound-feature-label">{field.label}</span>
          <span className="inbound-feature-value">{field.value}</span>
        </span>
      ))}
    </span>
  );
}

function StatusPill({ status, t }) {
  if (!status) return <span>—</span>;
  const label = t(`shipyardInboundStage2.statusOptions.${status}`, {
    defaultValue: status,
  });
  return (
    <span className={`shipyard-status shipyard-status-${String(status).toLowerCase()}`}>
      {label}
    </span>
  );
}

function BatchCard({ batch, manifest, selected, onSelect, t }) {
  const heading = manifest
    ? manifestHeading(manifest, t)
    : textValue(batch.manifest_no)
      || textValue(batch.delivery_note_no)
      || t('shipyardInboundStage2.batches.fallbackTitle', {
        id: shortId(batch.batch_id),
      });
  const source = t(`shipyardInboundStage2.sourceOptions.${batch.source}`, {
    defaultValue: batch.source || '—',
  });
  const manifestLine = batch.manifest_no
    ? `${t('shipyardInboundStage2.batches.manifest')} ${batch.manifest_no}`
    : batch.delivery_note_no
      ? t('shipyardInboundStage2.batches.deliveryNote', {
        no: batch.delivery_note_no,
      })
      : t('shipyardInboundStage2.batches.noManifest');
  return (
    <button
      type="button"
      className={`inbound-batch-card${selected ? ' is-selected' : ''}`}
      aria-pressed={selected}
      onClick={() => onSelect(batch.batch_id)}
      data-testid={`inbound-stage2-batch-${batch.batch_id}`}
    >
      <span className="inbound-batch-title">{heading}</span>
      <span className="inbound-batch-meta">
        <span>{t('shipyardInboundStage2.batches.source')}：{source}</span>
        <span>{manifestLine}</span>
      </span>
      <span className="inbound-batch-meta">
        <span>
          {t('shipyardInboundStage2.batches.arrival')}：{batch.arrival_date || '—'}
        </span>
        <span>
          {t('shipyardInboundStage2.batches.scanCount', {
            count: batch.scan_pallet_count ?? 0,
          })}
        </span>
        <StatusPill status={batch.status} t={t} />
      </span>
    </button>
  );
}

function CandidatePicker({
  hasManifest,
  scanId,
  candidates,
  candidatesError,
  loading,
  aliases,
  value,
  onChange,
  disabled,
  t,
}) {
  if (loading) {
    return (
      <div className="inbound-empty">
        {t('shipyardInboundStage2.scan.candidatesLoading')}
      </div>
    );
  }
  if (candidatesError) {
    return (
      <div className="inbound-scan-error" role="alert">
        {t('shipyardInboundStage2.scan.candidatesError')}
      </div>
    );
  }
  if (candidates.length === 0) {
    return (
      <div className="inbound-empty">
        {hasManifest
          ? t('shipyardInboundStage2.scan.noCandidates')
          : t('shipyardInboundStage2.scan.noCandidatesNoManifest')}
      </div>
    );
  }
  return (
    <div
      className="inbound-candidate-list"
      data-testid={`inbound-stage2-candidates-${scanId}`}
    >
      {candidates.map((candidate) => {
        const checked = value === candidate.ticket_id;
        const alias = aliases.get(candidate.ticket_id);
        return (
          <label
            key={candidate.ticket_id}
            className={`inbound-candidate-option${checked ? ' is-selected' : ''}`}
          >
            <input
              type="radio"
              name={`ticket-${scanId}`}
              value={candidate.ticket_id}
              checked={checked}
              disabled={disabled}
              onChange={() => onChange(candidate.ticket_id)}
            />
            <span className="inbound-candidate-body">
              <span className="inbound-candidate-title">
                {featureHeading(candidate, candidate.ticket_no, t)}
              </span>
              <span className="inbound-candidate-meta">
                {alias && (
                  <span className="inbound-tag inbound-tag-alias">
                    {t('shipyardInboundStage2.scan.alias', { index: alias })}
                  </span>
                )}
                <span>
                  {t('shipyardInboundStage2.feature.ticketNo')} {candidate.ticket_no}
                </span>
                <span>
                  {t('shipyardInboundStage2.scan.declared', {
                    quantity: formatQuantity(candidate.declared_quantity),
                  })}
                </span>
                <span>
                  {t('shipyardInboundStage2.scan.received', {
                    quantity: formatQuantity(candidate.received_quantity),
                  })}
                </span>
                <span>
                  {t('shipyardInboundStage2.scan.shortage', {
                    quantity: formatQuantity(candidate.shortage_quantity),
                  })}
                </span>
                {numberOrZero(candidate.match_score) > 0 ? (
                  <span className="inbound-tag inbound-tag-match">
                    {t('shipyardInboundStage2.scan.matchBadge', {
                      count: candidate.match_score,
                    })}
                  </span>
                ) : (
                  <span className="inbound-tag">
                    {t('shipyardInboundStage2.scan.matchNone')}
                  </span>
                )}
              </span>
              <FeatureFields entity={candidate} t={t} />
            </span>
          </label>
        );
      })}
    </div>
  );
}

function scanDraft(scan) {
  return {
    allocationType: scan.allocation_type || '',
    ticketId: scan.ticket_id || '',
    qualityStatus: scan.quality_status || 'QUALIFIED',
    qualityReason: scan.quality_reason || '',
    actualQuantity: scan.actual_quantity === null || scan.actual_quantity === undefined
      ? ''
      : String(scan.actual_quantity),
    physicalBinId: scan.physical_bin_id === null || scan.physical_bin_id === undefined
      ? ''
      : String(scan.physical_bin_id),
    note: scan.note || '',
    changeReason: '',
  };
}

function draftOutcome(draft) {
  return outcomeFor(draft?.allocationType, draft?.qualityStatus);
}

function numberText(value) {
  return value === null || value === undefined ? '' : String(value).trim();
}

function draftNeedsReason(scan, draft) {
  return draft.qualityStatus !== (scan.quality_status || 'QUALIFIED')
    || String(draft.qualityReason || '').trim() !== String(scan.quality_reason || '').trim()
    || String(draft.actualQuantity ?? '').trim() !== numberText(scan.actual_quantity);
}

function isDraftDirty(scan, draft) {
  if (!draft) return false;
  return draft.allocationType !== (scan.allocation_type || '')
    || draft.ticketId !== (scan.ticket_id || '')
    || draft.qualityStatus !== (scan.quality_status || 'QUALIFIED')
    || String(draft.qualityReason || '').trim() !== String(scan.quality_reason || '').trim()
    || String(draft.actualQuantity ?? '').trim() !== numberText(scan.actual_quantity)
    || String(draft.physicalBinId ?? '').trim() !== numberText(scan.physical_bin_id)
    || String(draft.note || '').trim() !== String(scan.note || '').trim();
}

function validateDraft(scan, draft, t) {
  if (!draft.allocationType) {
    return { error: t('shipyardInboundStage2.scan.allocationRequired') };
  }
  if (draft.allocationType !== 'NO_TICKET' && !draft.ticketId) {
    return { error: t('shipyardInboundStage2.scan.ticketRequired') };
  }
  if (!/^[1-9]\d*$/.test(String(draft.actualQuantity).trim())) {
    return { error: t('shipyardInboundStage2.scan.quantityInvalid') };
  }
  if (draftNeedsReason(scan, draft) && !String(draft.changeReason || '').trim()) {
    return { error: t('shipyardInboundStage2.scan.reasonRequired') };
  }
  return {
    error: '',
    changes: {
      allocation_type: draft.allocationType,
      ticket_id: draft.allocationType === 'NO_TICKET' ? null : draft.ticketId,
      quality_status: draft.qualityStatus,
      quality_reason: String(draft.qualityReason || '').trim() || null,
      actual_quantity: Number(draft.actualQuantity),
      physical_bin_id: draft.physicalBinId ? Number(draft.physicalBinId) : null,
      note: String(draft.note || '').trim() || null,
      change_reason: String(draft.changeReason || '').trim() || null,
    },
  };
}

function ScanPalletRow({
  scan,
  draft,
  batchId,
  candidates,
  candidatesError,
  scanCandidateEntry,
  aliases,
  hasManifest,
  bins,
  binsError,
  canWrite,
  batchOpen,
  finalized,
  selected,
  expanded,
  saving,
  error,
  suggestion,
  onToggleExpand,
  onToggleSelect,
  onChange,
  onSave,
  onAdoptSuggestion,
  t,
}) {
  const editable = canWrite && batchOpen && !finalized && scan.status !== 'VOID';
  const featureSource = scan.recognition_fields || {};
  const suffix = textValue(scan.tag_suffix);
  const heading = featureHeading(
    featureSource,
    suffix
      ? t('shipyardInboundStage2.scan.headingFallback', { suffix })
      : t('shipyardInboundStage2.scan.headingFallbackId', {
        id: shortId(scan.scan_id),
      }),
    t,
  );
  const dirty = isDraftDirty(scan, draft);
  const savedQualityLabel = t(
    `shipyardInboundStage2.scan.qualityOptions.${scan.quality_status || 'QUALIFIED'}`,
    { defaultValue: scan.quality_status || '—' },
  );
  const draftQualityLabel = t(
    `shipyardInboundStage2.scan.qualityOptions.${draft.qualityStatus}`,
    { defaultValue: draft.qualityStatus || '—' },
  );
  const outcome = draftOutcome(draft);
  const outcomeLabel = t(`shipyardInboundStage2.scan.outcomeOptions.${outcome}`, {
    defaultValue: outcome,
  });
  const stateKey = saving ? 'saving' : error ? 'failed' : dirty ? 'dirty' : 'saved';
  const stateLabel = t(`shipyardInboundStage2.scan.rowState.${stateKey}`);
  const qualityChanged = draft.qualityStatus !== (scan.quality_status || 'QUALIFIED');
  const quantityChanged = String(draft.actualQuantity ?? '').trim()
    !== numberText(scan.actual_quantity);
  const binChanged = String(draft.physicalBinId ?? '').trim()
    !== numberText(scan.physical_bin_id);
  const ticketChanged = draft.ticketId !== (scan.ticket_id || '');
  const selectedCandidate = draft.ticketId
    ? candidates.find((candidate) => candidate.ticket_id === draft.ticketId)
    : null;
  const draftBin = draft.physicalBinId
    ? bins.find((bin) => String(bin.bin_id) === String(draft.physicalBinId))
    : null;
  const draftBinText = draft.physicalBinId
    ? (draftBin ? binLabel(draftBin) : `#${draft.physicalBinId}`)
    : t('shipyardInboundStage2.scan.binDefault');
  const pickerEntry = scanCandidateEntry || null;
  const pickerCandidates = pickerEntry?.candidates || candidates;
  const pickerError = pickerEntry?.error || candidatesError;
  const pickerLoading = Boolean(pickerEntry?.loading);
  const showSuggestion = draft.allocationType !== 'NO_TICKET';
  let suggestionText = '';
  let showAdopt = false;
  let adopted = false;
  if (!hasManifest) {
    suggestionText = t('shipyardInboundStage2.suggestion.noManifest');
  } else if (!suggestion) {
    suggestionText = t('shipyardInboundStage2.suggestion.notGenerated');
  } else if (suggestion.status === 'unique') {
    suggestionText = t('shipyardInboundStage2.suggestion.unique', {
      ticketNo: suggestion.ticket?.ticket_no || '—',
    });
    adopted = draft.ticketId === suggestion.ticket?.ticket_id;
    showAdopt = !adopted;
  } else if (suggestion.status === 'multiple') {
    suggestionText = t('shipyardInboundStage2.suggestion.multiple', {
      count: suggestion.count || 0,
    });
  } else if (suggestion.status === 'error') {
    suggestionText = t('shipyardInboundStage2.suggestion.error');
  } else {
    suggestionText = t('shipyardInboundStage2.suggestion.none');
  }
  const valueOrDash = (value) => (value === null || value === undefined || value === ''
    ? '—'
    : value);

  return (
    <div
      className={`inbound-pallet-item${expanded ? ' is-expanded' : ''}${dirty ? ' is-dirty' : ''}`}
      data-testid={`inbound-stage2-scan-${scan.scan_id}`}
    >
      <div className="inbound-pallet-row">
        <div className="inbound-pallet-cell inbound-pallet-check">
          {editable && (
            <input
              type="checkbox"
              checked={selected}
              disabled={saving}
              aria-label={t('shipyardInboundStage2.scan.selectRow', {
                suffix: suffix || shortId(scan.scan_id),
              })}
              onChange={() => onToggleSelect(scan.scan_id)}
              data-testid={`inbound-stage2-select-${scan.scan_id}`}
            />
          )}
        </div>
        <div className="inbound-pallet-cell inbound-pallet-identity">
          {scan.photo_url ? (
            <a
              className="inbound-pallet-thumb-link"
              href={scan.photo_url}
              target="_blank"
              rel="noreferrer"
            >
              <img
                className="inbound-pallet-thumb"
                src={scan.photo_url}
                alt={t('shipyardInboundStage2.scan.photoAlt', {
                  suffix: suffix || shortId(scan.scan_id),
                })}
              />
            </a>
          ) : (
            <span className="inbound-pallet-thumb-placeholder" aria-hidden="true">—</span>
          )}
          <span className="inbound-pallet-identity-text">
            <span className="inbound-pallet-suffix">
              {suffix || shortId(scan.scan_id)}
            </span>
            <span className="inbound-scan-sub">{heading}</span>
            {scan.status === 'VOID' && (
              <span className="tag tag-warning">
                {t('shipyardInboundStage2.scan.voidTag')}
              </span>
            )}
          </span>
        </div>
        <div className="inbound-pallet-cell">
          <strong>{formatQuantity(draft.actualQuantity)}</strong>
          {quantityChanged && (
            <span className="inbound-pallet-change">
              {t('shipyardInboundStage2.scan.quantitySaved', {
                quantity: formatQuantity(scan.actual_quantity),
              })}
            </span>
          )}
        </div>
        <div className="inbound-pallet-cell">
          <span
            className={`inbound-quality inbound-quality-${String(scan.quality_status || 'QUALIFIED').toLowerCase()}`}
          >
            {savedQualityLabel}
          </span>
          {scan.quality_reason && (
            <span className="inbound-scan-sub">{scan.quality_reason}</span>
          )}
          {qualityChanged && (
            <span className="inbound-tag inbound-tag-warning">
              {t('shipyardInboundStage2.scan.qualityUnsaved', {
                quality: draftQualityLabel,
              })}
            </span>
          )}
        </div>
        <div className="inbound-pallet-cell">
          {binChanged ? (
            <>
              <span>{draftBinText}</span>
              <span className="inbound-tag inbound-tag-warning">
                {t('shipyardInboundStage2.scan.binUnsaved')}
              </span>
            </>
          ) : (
            <span>{valueOrDash(scan.physical_location_path)}</span>
          )}
        </div>
        <div className="inbound-pallet-cell">
          {selectedCandidate ? (
            <>
              <strong>{selectedCandidate.ticket_no}</strong>
              <span className="inbound-scan-sub">
                {featureHeading(selectedCandidate, selectedCandidate.ticket_no, t)}
              </span>
            </>
          ) : draft.ticketId ? (
            <span>{shortId(draft.ticketId)}</span>
          ) : (
            <span>{t('shipyardInboundStage2.scan.missingTicket')}</span>
          )}
          {ticketChanged && (
            <span className="inbound-tag inbound-tag-warning">
              {t('shipyardInboundStage2.scan.ticketUnsaved')}
            </span>
          )}
          {suggestion?.status === 'unique' && !adopted && (
            <span className="inbound-tag inbound-tag-match">
              {t('shipyardInboundStage2.suggestion.tag')}
            </span>
          )}
        </div>
        <div className="inbound-pallet-cell">
          <span className={`inbound-outcome inbound-outcome-${outcome.toLowerCase()}`}>
            {outcomeLabel}
          </span>
          <span className={`inbound-row-state is-${stateKey}`}>{stateLabel}</span>
        </div>
        <div className="inbound-pallet-cell inbound-pallet-expand">
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => onToggleExpand(scan.scan_id)}
            aria-expanded={expanded}
            data-testid={`inbound-stage2-expand-${scan.scan_id}`}
          >
            {expanded
              ? t('shipyardInboundStage2.scan.collapse')
              : t('shipyardInboundStage2.scan.expand')}
          </button>
        </div>
      </div>

      {expanded && (
        <div
          className="inbound-pallet-detail"
          data-testid={`inbound-stage2-detail-row-${scan.scan_id}`}
        >
          <div className="inbound-pallet-detail-head">
            <div className="inbound-pallet-detail-meta">
              <FeatureFields entity={featureSource} t={t} />
              <div className="inbound-kv">
                <span>
                  {suffix
                    ? `${t('shipyardInboundStage2.scan.ocrSuffix')} ${suffix}`
                    : t('shipyardInboundStage2.scan.noSuffix')}
                </span>
                {scan.recognition_status && (
                  <span>
                    {t(`shipyardInboundStage2.scan.recognitionOptions.${scan.recognition_status}`, {
                      defaultValue: scan.recognition_status,
                    })}
                  </span>
                )}
                <span>
                  {t('shipyardInboundStage2.scan.location')}：
                  {valueOrDash(scan.physical_location_path)}
                </span>
                <span>
                  {t('shipyardInboundStage2.scan.actualQuantity')}：
                  <strong>{formatQuantity(scan.actual_quantity)}</strong>
                </span>
                <span>
                  {t('shipyardInboundStage2.scan.quality')}：<strong>{savedQualityLabel}</strong>
                </span>
                {scan.quality_reason && (
                  <span>
                    {t('shipyardInboundStage2.scan.qualityReason')}：{scan.quality_reason}
                  </span>
                )}
                {scan.note && (
                  <span>
                    {t('shipyardInboundStage2.scan.note')}：{scan.note}
                  </span>
                )}
              </div>
            </div>
            {scan.photo_url ? (
              <a
                className="inbound-scan-photo-link"
                href={scan.photo_url}
                target="_blank"
                rel="noreferrer"
              >
                <img
                  className="inbound-scan-photo"
                  src={scan.photo_url}
                  alt={t('shipyardInboundStage2.scan.photoAlt', {
                    suffix: suffix || shortId(scan.scan_id),
                  })}
                />
                <span>{t('shipyardInboundStage2.scan.photo')}</span>
              </a>
            ) : (
              <span className="inbound-scan-sub">{t('shipyardInboundStage2.scan.noPhoto')}</span>
            )}
          </div>

          {editable ? (
            <>
              <div className="inbound-assignment-form">
                <div className="form-group">
                  <label htmlFor={`scan-${scan.scan_id}-allocation`}>
                    {t('shipyardInboundStage2.scan.allocation')}
                  </label>
                  <select
                    id={`scan-${scan.scan_id}-allocation`}
                    className="form-select"
                    value={draft.allocationType}
                    disabled={saving}
                    onChange={(event) => {
                      const value = event.target.value;
                      onChange(scan.scan_id, {
                        allocationType: value,
                        ticketId: value === 'NO_TICKET' || !value ? '' : draft.ticketId,
                      });
                    }}
                  >
                    <option value="">{t('shipyardInboundStage2.scan.allocationPlaceholder')}</option>
                    {ALLOCATION_TYPES.map((type) => (
                      <option key={type} value={type}>
                        {t(`shipyardInboundStage2.scan.allocationOptions.${type}`)}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="form-group">
                  <label htmlFor={`scan-${scan.scan_id}-quality`}>
                    {t('shipyardInboundStage2.scan.quality')}
                  </label>
                  <select
                    id={`scan-${scan.scan_id}-quality`}
                    className="form-select"
                    value={draft.qualityStatus}
                    disabled={saving}
                    onChange={(event) => onChange(scan.scan_id, {
                      qualityStatus: event.target.value,
                    })}
                  >
                    {QUALITY_TYPES.map((type) => (
                      <option key={type} value={type}>
                        {t(`shipyardInboundStage2.scan.qualityOptions.${type}`)}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="form-group">
                  <label htmlFor={`scan-${scan.scan_id}-quality-reason`}>
                    {t('shipyardInboundStage2.scan.qualityReason')}
                  </label>
                  <input
                    id={`scan-${scan.scan_id}-quality-reason`}
                    className="form-input"
                    value={draft.qualityReason}
                    maxLength={500}
                    disabled={saving}
                    onChange={(event) => onChange(scan.scan_id, {
                      qualityReason: event.target.value,
                    })}
                  />
                </div>

                <div className="form-group">
                  <label htmlFor={`scan-${scan.scan_id}-quantity`}>
                    {t('shipyardInboundStage2.scan.actualQuantity')}
                  </label>
                  <input
                    id={`scan-${scan.scan_id}-quantity`}
                    className="form-input"
                    type="number"
                    min="1"
                    step="1"
                    value={draft.actualQuantity}
                    disabled={saving}
                    onChange={(event) => onChange(scan.scan_id, {
                      actualQuantity: event.target.value,
                    })}
                  />
                </div>

                <div className="form-group">
                  <label htmlFor={`scan-${scan.scan_id}-bin`}>
                    {t('shipyardInboundStage2.scan.bin')}
                  </label>
                  <select
                    id={`scan-${scan.scan_id}-bin`}
                    className="form-select"
                    value={draft.physicalBinId}
                    disabled={saving}
                    onChange={(event) => onChange(scan.scan_id, {
                      physicalBinId: event.target.value,
                    })}
                  >
                    <option value="">{t('shipyardInboundStage2.scan.binDefault')}</option>
                    {bins.map((bin) => (
                      <option key={bin.bin_id} value={bin.bin_id}>
                        {binLabel(bin)}
                      </option>
                    ))}
                  </select>
                  {binsError && (
                    <span className="inbound-scan-error" role="alert">{binsError}</span>
                  )}
                  {!binsError && bins.length === 0 && (
                    <span className="inbound-scan-sub">
                      {t('shipyardInboundStage2.scan.noBinOptions')}
                    </span>
                  )}
                </div>

                <div className="form-group">
                  <label htmlFor={`scan-${scan.scan_id}-note`}>
                    {t('shipyardInboundStage2.scan.note')}
                  </label>
                  <input
                    id={`scan-${scan.scan_id}-note`}
                    className="form-input"
                    value={draft.note}
                    maxLength={500}
                    disabled={saving}
                    onChange={(event) => onChange(scan.scan_id, {
                      note: event.target.value,
                    })}
                  />
                </div>

                {draftNeedsReason(scan, draft) && (
                  <div className="form-group">
                    <label htmlFor={`scan-${scan.scan_id}-change-reason`}>
                      {t('shipyardInboundStage2.scan.changeReason')}
                    </label>
                    <input
                      id={`scan-${scan.scan_id}-change-reason`}
                      className="form-input"
                      value={draft.changeReason}
                      maxLength={500}
                      disabled={saving}
                      placeholder={t('shipyardInboundStage2.scan.changeReasonPlaceholder')}
                      onChange={(event) => onChange(scan.scan_id, {
                        changeReason: event.target.value,
                      })}
                    />
                  </div>
                )}
              </div>

              {showSuggestion && (
                <div
                  className="inbound-suggestion"
                  data-testid={`inbound-stage2-suggestion-${scan.scan_id}`}
                >
                  <span className="inbound-candidate-title">
                    {t('shipyardInboundStage2.suggestion.title')}
                  </span>
                  <span className="inbound-scan-sub">{suggestionText}</span>
                  {showAdopt && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => onAdoptSuggestion(scan.scan_id)}
                      disabled={saving}
                      data-testid={`inbound-stage2-adopt-${scan.scan_id}`}
                    >
                      {t('shipyardInboundStage2.suggestion.adopt')}
                    </button>
                  )}
                  {adopted && (
                    <span className="inbound-tag inbound-tag-match">
                      {t('shipyardInboundStage2.suggestion.adopted')}
                    </span>
                  )}
                </div>
              )}

              {draft.allocationType && draft.allocationType !== 'NO_TICKET' && (
                <div className="inbound-candidate-picker">
                  <div className="inbound-candidate-title">
                    {t('shipyardInboundStage2.scan.candidateTitle')}
                  </div>
                  <CandidatePicker
                    hasManifest={hasManifest}
                    scanId={scan.scan_id}
                    candidates={pickerCandidates}
                    candidatesError={pickerError}
                    loading={pickerLoading}
                    aliases={aliases}
                    value={draft.ticketId}
                    onChange={(ticketId) => onChange(scan.scan_id, { ticketId })}
                    disabled={saving}
                    t={t}
                  />
                  {selectedCandidate && (
                    <div className="inbound-scan-sub">
                      {t('shipyardInboundStage2.scan.selectedCandidate', {
                        ticketNo: selectedCandidate.ticket_no,
                        quantity: formatQuantity(selectedCandidate.declared_quantity),
                      })}
                    </div>
                  )}
                </div>
              )}

              {error && (
                <div className="inbound-scan-error" role="alert">{error}</div>
              )}
              <div className="inbound-assignment-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => onSave(scan)}
                  disabled={saving || !dirty}
                  data-testid={`inbound-stage2-save-${scan.scan_id}`}
                >
                  {saving
                    ? t('shipyardInboundStage2.scan.saving')
                    : t('shipyardInboundStage2.scan.save')}
                </button>
                <span className="inbound-scan-sub">
                  {t('shipyardInboundStage2.scan.saveHint', {
                    batchId: shortId(batchId),
                  })}
                </span>
              </div>
            </>
          ) : (
            <div className="inbound-scan-readonly">
              {!canWrite
                ? t('shipyardInboundStage2.scan.readOnly')
                : scan.status === 'VOID'
                  ? t('shipyardInboundStage2.scan.statusVoid')
                  : !batchOpen || finalized
                    ? t('shipyardInboundStage2.scan.finalizedReadOnly')
                    : ''}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function BatchToolbar({
  selectedCount,
  dirtyCount,
  editableCount,
  candidates,
  toolbar,
  savingAll,
  suggestionLoading,
  onToolbarChange,
  onApply,
  onSaveAll,
  onGenerateSuggestions,
  t,
}) {
  const hasSelection = selectedCount > 0;
  const hasAction = Boolean(
    toolbar.quality
    || toolbar.allocation
    || toolbar.ticketId
    || String(toolbar.changeReason || '').trim(),
  );
  const ticketDisabled = toolbar.allocation === 'NO_TICKET';
  return (
    <div
      className="inbound-batch-toolbar"
      data-testid="inbound-stage2-batch-toolbar"
    >
      <div className="inbound-batch-toolbar-head">
        <strong>{t('shipyardInboundStage2.batch.title')}</strong>
        <span className="inbound-scan-sub">
          {t('shipyardInboundStage2.batch.selected', { count: selectedCount })}
        </span>
        {dirtyCount > 0 && (
          <span
            className="inbound-tag inbound-tag-warning"
            data-testid="inbound-stage2-unsaved-count"
          >
            {t('shipyardInboundStage2.batch.unsaved', { count: dirtyCount })}
          </span>
        )}
      </div>
      <div className="inbound-batch-controls">
        <label className="inbound-batch-control">
          <span>{t('shipyardInboundStage2.batch.quality')}</span>
          <select
            className="form-select"
            aria-label={t('shipyardInboundStage2.batch.quality')}
            value={toolbar.quality}
            disabled={savingAll}
            onChange={(event) => onToolbarChange({ quality: event.target.value })}
          >
            <option value="">{t('shipyardInboundStage2.batch.unchanged')}</option>
            {QUALITY_TYPES.map((type) => (
              <option key={type} value={type}>
                {t(`shipyardInboundStage2.scan.qualityOptions.${type}`)}
              </option>
            ))}
          </select>
        </label>
        <label className="inbound-batch-control">
          <span>{t('shipyardInboundStage2.batch.allocation')}</span>
          <select
            className="form-select"
            aria-label={t('shipyardInboundStage2.batch.allocation')}
            value={toolbar.allocation}
            disabled={savingAll}
            onChange={(event) => {
              const value = event.target.value;
              onToolbarChange({
                allocation: value,
                ticketId: value === 'NO_TICKET' ? '' : toolbar.ticketId,
              });
            }}
          >
            <option value="">{t('shipyardInboundStage2.batch.unchanged')}</option>
            {ALLOCATION_TYPES.map((type) => (
              <option key={type} value={type}>
                {t(`shipyardInboundStage2.scan.allocationOptions.${type}`)}
              </option>
            ))}
          </select>
        </label>
        <label className="inbound-batch-control">
          <span>{t('shipyardInboundStage2.batch.ticket')}</span>
          <select
            className="form-select"
            aria-label={t('shipyardInboundStage2.batch.ticket')}
            value={toolbar.ticketId}
            disabled={savingAll || ticketDisabled}
            onChange={(event) => onToolbarChange({ ticketId: event.target.value })}
          >
            <option value="">{t('shipyardInboundStage2.batch.unchanged')}</option>
            {candidates.map((candidate) => (
              <option key={candidate.ticket_id} value={candidate.ticket_id}>
                {candidate.ticket_no} · {featureHeading(candidate, candidate.ticket_no, t)}
              </option>
            ))}
          </select>
        </label>
        <label className="inbound-batch-control">
          <span>{t('shipyardInboundStage2.batch.changeReason')}</span>
          <input
            className="form-input"
            aria-label={t('shipyardInboundStage2.batch.changeReason')}
            value={toolbar.changeReason}
            maxLength={500}
            disabled={savingAll}
            placeholder={t('shipyardInboundStage2.batch.changeReasonPlaceholder')}
            onChange={(event) => onToolbarChange({ changeReason: event.target.value })}
          />
        </label>
      </div>
      <div className="inbound-batch-actions">
        <button
          type="button"
          className="btn btn-sm"
          onClick={onApply}
          disabled={!hasSelection || !hasAction || savingAll}
          data-testid="inbound-stage2-batch-apply"
        >
          {t('shipyardInboundStage2.batch.apply')}
        </button>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={onSaveAll}
          disabled={dirtyCount === 0 || savingAll}
          data-testid="inbound-stage2-save-all"
        >
          {savingAll
            ? t('shipyardInboundStage2.batch.savingAll')
            : t('shipyardInboundStage2.batch.saveAll', { count: dirtyCount })}
        </button>
        <button
          type="button"
          className="btn btn-sm"
          onClick={onGenerateSuggestions}
          disabled={editableCount === 0 || suggestionLoading || savingAll}
          data-testid="inbound-stage2-generate-suggestions"
        >
          {suggestionLoading
            ? t('shipyardInboundStage2.suggestion.generating')
            : t('shipyardInboundStage2.suggestion.generate')}
        </button>
        {!hasSelection && (
          <span className="inbound-scan-sub">
            {t('shipyardInboundStage2.batch.applyHint')}
          </span>
        )}
      </div>
    </div>
  );
}
function FinalizePreview({ preview, t }) {
  const outcomeLabel = (outcome) => t(
    `shipyardInboundStage2.finalize.outcomes.${outcome}`,
    { defaultValue: outcome },
  );
  const scanText = (scan) => {
    const suffix = textValue(scan.tag_suffix) || shortId(scan.scan_id);
    const heading = featureHeading(
      scan.recognition_fields || {},
      t('shipyardInboundStage2.scan.headingFallback', { suffix }),
      t,
    );
    return t('shipyardInboundStage2.finalize.palletLine', {
      heading,
      suffix,
      quantity: formatQuantity(scan.actual_quantity),
      outcome: outcomeLabel(scanOutcome(scan)),
    });
  };
  const exceptionText = (scan) => {
    const suffix = textValue(scan.tag_suffix) || shortId(scan.scan_id);
    const heading = featureHeading(
      scan.recognition_fields || {},
      t('shipyardInboundStage2.scan.headingFallback', { suffix }),
      t,
    );
    return t('shipyardInboundStage2.finalize.exceptionLine', {
      heading,
      suffix,
      quantity: formatQuantity(scan.actual_quantity),
      outcome: outcomeLabel(scanOutcome(scan)),
    });
  };
  const qualifiedQuantity = preview.qualified.reduce(
    (sum, scan) => sum + numberOrZero(scan.actual_quantity),
    0,
  );
  const exceptionCount = preview.unqualified.length
    + preview.over.length
    + preview.noTicket.length;
  return (
    <div className="inbound-finalize-preview" data-testid="inbound-stage2-preview">
      <p className="settings-note">{t('shipyardInboundStage2.finalize.warning')}</p>
      <div className="inbound-result-summary">
        <span>
          {t('shipyardInboundStage2.finalize.totalScans', {
            count: preview.activeCount,
          })}
        </span>
        <span>
          {t('shipyardInboundStage2.finalize.qualifiedSummary', {
            count: preview.qualified.length,
            quantity: formatQuantity(qualifiedQuantity),
          })}
        </span>
        <span>
          {t('shipyardInboundStage2.finalize.exceptionSummary', {
            count: exceptionCount,
          })}
        </span>
      </div>

      <div className="inbound-preview-section">
        <h4>{t('shipyardInboundStage2.finalize.tickets')}（{preview.tickets.length}）</h4>
        {preview.tickets.length === 0 ? (
          <div className="inbound-empty">{t('shipyardInboundStage2.finalize.emptyList')}</div>
        ) : (
          <ul className="inbound-preview-list">
            {preview.tickets.map((group) => (
              <li key={group.ticketId}>
                {featureHeading(group.candidate, group.ticketNo, t)} ·{' '}
                {t('shipyardInboundStage2.feature.ticketNo')} {group.ticketNo}
                <div className="inbound-scan-sub">
                  {t('shipyardInboundStage2.finalize.ticketQty', {
                    declared: group.declared === null ? '—' : formatQuantity(group.declared),
                    received: group.received === null ? '—' : formatQuantity(group.received),
                    qualified: formatQuantity(group.qualifiedQuantity),
                    shortage: group.projectedShortage === null
                      ? '—'
                      : formatQuantity(group.projectedShortage),
                  })}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="inbound-preview-section">
        <h4>{t('shipyardInboundStage2.finalize.pallets')}</h4>
        {preview.activeCount === 0 ? (
          <div className="inbound-empty">{t('shipyardInboundStage2.finalize.emptyList')}</div>
        ) : (
          <ul className="inbound-preview-list">
            {[...preview.qualified, ...preview.unqualified, ...preview.over, ...preview.noTicket,
              ...preview.unassigned].map((scan) => (
                <li key={scan.scan_id}>{scanText(scan)}</li>
              ))}
          </ul>
        )}
      </div>

      {['unqualified', 'over', 'noTicket'].map((key) => {
        const rows = preview[key];
        if (rows.length === 0) return null;
        const titleKey = {
          unqualified: 'unqualified',
          over: 'over',
          noTicket: 'noTicket',
        }[key];
        return (
          <div className="inbound-preview-section" key={key}>
            <h4>
              {t(`shipyardInboundStage2.finalize.${titleKey}`)}（{rows.length}）
            </h4>
            <ul className="inbound-preview-list">
              {rows.map((scan) => (
                <li key={scan.scan_id}>{exceptionText(scan)}</li>
              ))}
            </ul>
          </div>
        );
      })}

      <div className="inbound-preview-section">
        <h4>{t('shipyardInboundStage2.finalize.shortage')}（{preview.shortages.length}）</h4>
        {preview.shortages.length === 0 ? (
          <div className="inbound-scan-sub">
            {t('shipyardInboundStage2.finalize.noShortage')}
          </div>
        ) : (
          <ul className="inbound-preview-list">
            {preview.shortages.map((group) => (
              <li key={group.ticketId}>
                {featureHeading(group.candidate, group.ticketNo, t)} ·{' '}
                {t('shipyardInboundStage2.feature.ticketNo')} {group.ticketNo} ·{' '}
                {t('shipyardInboundStage2.finalize.projectedShortage', {
                  quantity: formatQuantity(group.projectedShortage),
                })}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function ResultTable({ headers, rows, empty, t }) {
  if (!rows || rows.length === 0) {
    return <div className="inbound-empty">{empty || t('shipyardInboundStage2.result.empty')}</div>;
  }
  return (
    <div className="shipyard-table-wrap">
      <table>
        <thead>
          <tr>
            {headers.map((header) => (
              <th key={header.key}>{header.label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key}>
              {headers.map((header) => (
                <td key={header.key}>{header.render(row.data)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function FinalizationResult({ result, candidateById, t }) {
  if (!result) {
    return (
      <div className="inbound-empty">
        {t('shipyardInboundStage2.result.missing')}
      </div>
    );
  }
  const tickets = Array.isArray(result.tickets) ? result.tickets : [];
  const pallets = Array.isArray(result.pallets) ? result.pallets : [];
  const exceptions = Array.isArray(result.exceptions) ? result.exceptions : [];
  const receipts = Array.isArray(result.receipts) ? result.receipts : [];
  const ticketById = new Map(tickets.map((ticket) => [ticket.ticket_id, ticket]));
  const exceptionsByType = {
    shortage: exceptions.filter((row) => row.exception_type === 'SHORTAGE'),
    noTicket: exceptions.filter((row) => row.exception_type === 'NO_TICKET'),
    other: exceptions.filter(
      (row) => !['SHORTAGE', 'NO_TICKET'].includes(row.exception_type),
    ),
  };
  const featureCell = (entity, fallback) => (
    <span>
      <span className="inbound-result-feature">
        {featureHeading(entity, fallback, t)}
      </span>
      <FeatureFields entity={entity} t={t} />
    </span>
  );
  const ticketFeature = (ticketId, fallback) => (
    featureCell(candidateById.get(ticketId), fallback)
  );
  const exceptionTypeLabel = (type) => t(
    `shipyardInboundStage2.result.exceptionTypes.${type}`,
    { defaultValue: type || '—' },
  );
  const exceptionStatusLabel = (status) => t(
    `shipyardInboundStage2.result.exceptionStatus.${status}`,
    { defaultValue: status || '—' },
  );
  const palletStatusLabel = (status) => t(
    `shipyardInboundStage2.result.palletStatus.${status}`,
    { defaultValue: status || '—' },
  );

  const exceptionRow = (row) => ({
    key: row.exception_id,
    data: row,
  });
  const exceptionColumns = [
    {
      key: 'feature',
      label: t('shipyardInboundStage2.result.columns.feature'),
      render: (row) => (row.ticket_id
        ? ticketFeature(row.ticket_id, row.ticket_id)
        : featureHeading(null, t('shipyardInboundStage2.result.noTicket'), t)),
    },
    {
      key: 'ticketNo',
      label: t('shipyardInboundStage2.result.columns.ticketNo'),
      render: (row) => row.ticket_id
        ? (ticketById.get(row.ticket_id)?.ticket_no || shortId(row.ticket_id))
        : '—',
    },
    {
      key: 'suffix',
      label: t('shipyardInboundStage2.result.columns.suffix'),
      render: (row) => row.tag_suffix || '—',
    },
    {
      key: 'type',
      label: t('shipyardInboundStage2.result.columns.exceptionType'),
      render: (row) => exceptionTypeLabel(row.exception_type),
    },
    {
      key: 'quantity',
      label: t('shipyardInboundStage2.result.columns.quantity'),
      render: (row) => formatQuantity(row.quantity),
    },
    {
      key: 'status',
      label: t('shipyardInboundStage2.result.columns.status'),
      render: (row) => exceptionStatusLabel(row.status),
    },
    {
      key: 'location',
      label: t('shipyardInboundStage2.result.columns.location'),
      render: (row) => row.location_path || '—',
    },
    {
      key: 'note',
      label: t('shipyardInboundStage2.result.columns.note'),
      render: (row) => row.note || '—',
    },
  ];

  return (
    <section
      className="inbound-result"
      data-testid="inbound-stage2-result"
    >
      <div className="shipyard-section-heading">
        <div>
          <h3>{t('shipyardInboundStage2.sections.result')}</h3>
          <div className="inbound-scan-sub">
            {t('shipyardInboundStage2.detail.finalizedAt')}：
            {formatDateTime(result.batch?.finalized_at)}
            {' · '}
            {t('shipyardInboundStage2.detail.finalizedBy')}：
            {result.batch?.finalized_by || '—'}
          </div>
        </div>
      </div>
      <div className="inbound-result-summary">
        <span>
          {t('shipyardInboundStage2.result.summary', {
            tickets: tickets.length,
            pallets: pallets.length,
            exceptions: exceptions.length,
            receipts: receipts.length,
          })}
        </span>
      </div>

      <div className="inbound-result-section">
        <h4>{t('shipyardInboundStage2.result.tickets')}（{tickets.length}）</h4>
        <ResultTable
          headers={[
            {
              key: 'feature',
              label: t('shipyardInboundStage2.result.columns.feature'),
              render: (row) => ticketFeature(row.ticket_id, row.ticket_no),
            },
            {
              key: 'ticketNo',
              label: t('shipyardInboundStage2.result.columns.ticketNo'),
              render: (row) => row.ticket_no,
            },
            {
              key: 'declared',
              label: t('shipyardInboundStage2.result.columns.declared'),
              render: (row) => formatQuantity(row.declared_quantity),
            },
            {
              key: 'received',
              label: t('shipyardInboundStage2.result.columns.received'),
              render: (row) => formatQuantity(row.received_quantity),
            },
            {
              key: 'onHand',
              label: t('shipyardInboundStage2.result.columns.onHand'),
              render: (row) => formatQuantity(row.on_hand_quantity),
            },
            {
              key: 'shortage',
              label: t('shipyardInboundStage2.result.columns.shortage'),
              render: (row) => formatQuantity(row.shortage_quantity),
            },
            {
              key: 'status',
              label: t('shipyardInboundStage2.result.columns.status'),
              render: (row) => ticketStatusLabel(t, row.status),
            },
            {
              key: 'location',
              label: t('shipyardInboundStage2.result.columns.location'),
              render: (row) => row.location_path || '—',
            },
          ]}
          rows={tickets.map((row) => ({ key: row.ticket_id, data: row }))}
          t={t}
        />
      </div>

      <div className="inbound-result-section">
        <h4>{t('shipyardInboundStage2.result.pallets')}（{pallets.length}）</h4>
        <ResultTable
          headers={[
            {
              key: 'feature',
              label: t('shipyardInboundStage2.result.columns.feature'),
              render: (row) => ticketFeature(row.ticket_id, row.ticket_id),
            },
            {
              key: 'ticketNo',
              label: t('shipyardInboundStage2.result.columns.ticketNo'),
              render: (row) => ticketById.get(row.ticket_id)?.ticket_no || shortId(row.ticket_id),
            },
            {
              key: 'suffix',
              label: t('shipyardInboundStage2.result.columns.suffix'),
              render: (row) => row.tag_suffix || '—',
            },
            {
              key: 'actualQuantity',
              label: t('shipyardInboundStage2.result.columns.actualQuantity'),
              render: (row) => formatQuantity(row.actual_quantity),
            },
            {
              key: 'status',
              label: t('shipyardInboundStage2.result.columns.status'),
              render: (row) => palletStatusLabel(row.status),
            },
            {
              key: 'receivedAt',
              label: t('shipyardInboundStage2.result.columns.receivedAt'),
              render: (row) => formatDateTime(row.received_at),
            },
          ]}
          rows={pallets.map((row) => ({ key: row.pallet_id, data: row }))}
          t={t}
        />
      </div>

      <div className="inbound-result-section">
        <h4>{t('shipyardInboundStage2.result.exceptions')}（{exceptionsByType.other.length}）</h4>
        <ResultTable
          headers={exceptionColumns}
          rows={exceptionsByType.other.map(exceptionRow)}
          t={t}
        />
      </div>

      <div className="inbound-result-section">
        <h4>{t('shipyardInboundStage2.result.shortages')}（{exceptionsByType.shortage.length}）</h4>
        <ResultTable
          headers={exceptionColumns}
          rows={exceptionsByType.shortage.map(exceptionRow)}
          t={t}
        />
      </div>

      <div className="inbound-result-section">
        <h4>{t('shipyardInboundStage2.result.noTicket')}（{exceptionsByType.noTicket.length}）</h4>
        <ResultTable
          headers={exceptionColumns}
          rows={exceptionsByType.noTicket.map(exceptionRow)}
          t={t}
        />
      </div>

      <div className="inbound-result-section">
        <h4>{t('shipyardInboundStage2.result.receipts')}（{receipts.length}）</h4>
        <ResultTable
          headers={[
            {
              key: 'receiptId',
              label: t('shipyardInboundStage2.result.columns.receiptId'),
              render: (row) => shortId(row.receipt_id),
            },
            {
              key: 'ticketNo',
              label: t('shipyardInboundStage2.result.columns.ticketNo'),
              render: (row) => ticketById.get(row.ticket_id)?.ticket_no || shortId(row.ticket_id),
            },
            {
              key: 'quantity',
              label: t('shipyardInboundStage2.result.columns.quantity'),
              render: (row) => formatQuantity(row.received_quantity),
            },
            {
              key: 'balance',
              label: t('shipyardInboundStage2.result.columns.balanceAfter'),
              render: (row) => formatQuantity(row.balance_after),
            },
            {
              key: 'status',
              label: t('shipyardInboundStage2.result.columns.status'),
              render: (row) => ticketStatusLabel(t, row.resulting_ticket_status),
            },
            {
              key: 'receivedAt',
              label: t('shipyardInboundStage2.result.columns.receivedAt'),
              render: (row) => formatDateTime(row.received_at),
            },
          ]}
          rows={receipts.map((row) => ({ key: row.receipt_id, data: row }))}
          t={t}
        />
      </div>
    </section>
  );
}

export default function ShipyardInboundStage2() {
  const { t } = useTranslation();
  const { warehouseId } = useWarehouse();
  const auth = useAuth();
  const canWrite = WRITE_ROLES.includes(auth?.user?.role);

  const [listNonce, setListNonce] = useState(0);
  const [batches, setBatches] = useState([]);
  const [listState, setListState] = useState({ loading: false, error: '' });
  const [manifestsById, setManifestsById] = useState({});
  const [bins, setBins] = useState([]);
  const [binsError, setBinsError] = useState('');

  const [selectedBatchId, setSelectedBatchId] = useState('');
  const [detailNonce, setDetailNonce] = useState(0);
  const [detail, setDetail] = useState(null);
  const [detailState, setDetailState] = useState({ loading: false, error: '' });
  const [candidates, setCandidates] = useState([]);
  const [candidatesError, setCandidatesError] = useState('');

  const [notice, setNotice] = useState(null);
  const [drafts, setDrafts] = useState({});
  const [rowErrors, setRowErrors] = useState({});
  const [scanCandidates, setScanCandidates] = useState({});
  const [suggestions, setSuggestions] = useState({});
  const [suggestionLoading, setSuggestionLoading] = useState(false);
  const [expandedScanId, setExpandedScanId] = useState('');
  const [selectedScanIds, setSelectedScanIds] = useState([]);
  const [savingIds, setSavingIds] = useState([]);
  const [savingAll, setSavingAll] = useState(false);
  const [batchToolbar, setBatchToolbar] = useState({ ...EMPTY_BATCH_TOOLBAR });
  const [finalizeOpen, setFinalizeOpen] = useState(false);
  const [finalizing, setFinalizing] = useState(false);
  const [finalizeError, setFinalizeError] = useState('');

  useEffect(() => {
    let cancelled = false;
    // Deferred one microtask so reset/loading updates do not run synchronously
    // inside the effect body (same pattern as F100's summary load).
    Promise.resolve().then(() => {
      if (cancelled) return;
      setSelectedBatchId('');
      setDetail(null);
      setCandidates([]);
      setCandidatesError('');
      setDetailState({ loading: false, error: '' });
      setNotice(null);
      setDrafts({});
      setRowErrors({});
      setScanCandidates({});
      setSuggestions({});
      setSuggestionLoading(false);
      setExpandedScanId('');
      setSelectedScanIds([]);
      setSavingIds([]);
      setSavingAll(false);
      setBatchToolbar({ ...EMPTY_BATCH_TOOLBAR });
      setBatches([]);
      setManifestsById({});
      setBins([]);
      setBinsError('');
      setFinalizeOpen(false);
      setFinalizeError('');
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
        const response = await api.get(
          `${BATCHES_PATH}?warehouse_id=${warehouseId}`,
        );
        if (cancelled) return;
        if (!response?.ok) {
          const message = await describeError(response, t, 'errors.load');
          if (!cancelled) setListState({ loading: false, error: message });
          return;
        }
        const data = await readJson(response);
        if (cancelled) return;
        setBatches(Array.isArray(data?.batches) ? data.batches : []);
        setListState({ loading: false, error: '' });
      } catch {
        if (!cancelled) {
          setListState({
            loading: false,
            error: t('shipyardInboundStage2.errors.load'),
          });
        }
      }
    })();

    (async () => {
      try {
        const response = await api.get(
          `${MANIFESTS_PATH}?warehouse_id=${warehouseId}&limit=${MANIFEST_LIMIT}`,
        );
        if (cancelled || !response?.ok) return;
        const data = await readJson(response);
        if (cancelled) return;
        const next = {};
        (Array.isArray(data?.manifests) ? data.manifests : []).forEach((manifest) => {
          next[manifest.manifest_id] = manifest;
        });
        setManifestsById(next);
      } catch {
        // The manifest summary is optional display context; the batch list
        // still works with its manifest number when this read fails.
      }
    })();

    (async () => {
      try {
        const response = await api.get(
          `${RECEIVING_BINS_PATH}?warehouse_id=${warehouseId}`,
        );
        if (cancelled) return;
        if (!response?.ok) {
          const message = await describeError(response, t, 'errors.load');
          if (!cancelled) {
            setBins([]);
            setBinsError(message);
          }
          return;
        }
        const data = await readJson(response);
        if (cancelled) return;
        setBins(Array.isArray(data?.bins) ? data.bins : []);
        setBinsError('');
      } catch {
        if (!cancelled) {
          setBins([]);
          setBinsError(t('shipyardInboundStage2.errors.load'));
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [warehouseId, listNonce, t]);

  useEffect(() => {
    let cancelled = false;
    const noSelection = !warehouseId || !selectedBatchId;
    Promise.resolve().then(() => {
      if (cancelled) return;
      setDetail(null);
      setCandidates([]);
      setCandidatesError('');
      setDrafts({});
      setRowErrors({});
      setScanCandidates({});
      setSuggestions({});
      setSuggestionLoading(false);
      setExpandedScanId('');
      setSelectedScanIds([]);
      setBatchToolbar({ ...EMPTY_BATCH_TOOLBAR });
      setDetailState(
        noSelection
          ? { loading: false, error: '' }
          : { loading: true, error: '' },
      );
    });
    if (noSelection) {
      return () => {
        cancelled = true;
      };
    }

    (async () => {
      try {
        const [detailResponse, candidatesResponse] = await Promise.all([
          api.get(`${BATCHES_PATH}/${selectedBatchId}`),
          api.get(`${BATCHES_PATH}/${selectedBatchId}/candidates`),
        ]);
        if (cancelled) return;
        let nextDetail = null;
        let detailError = '';
        let nextCandidates = [];
        let nextCandidatesError = '';
        if (!detailResponse?.ok) {
          detailError = await describeError(detailResponse, t, 'errors.load');
        } else {
          nextDetail = await readJson(detailResponse);
          if (!nextDetail) detailError = t('shipyardInboundStage2.errors.load');
        }
        if (cancelled) return;
        if (!candidatesResponse?.ok) {
          nextCandidatesError = await describeError(
            candidatesResponse,
            t,
            'errors.load',
          );
        } else {
          const data = await readJson(candidatesResponse);
          if (cancelled) return;
          nextCandidates = Array.isArray(data?.candidates) ? data.candidates : [];
        }
        if (cancelled) return;
        setDetail(detailError ? null : nextDetail);
        setDetailState({ loading: false, error: detailError });
        setCandidates(nextCandidates);
        setCandidatesError(nextCandidatesError);
        const nextScans = nextDetail
          ? (nextDetail.scan_pallets || nextDetail.batch?.scan_pallets || [])
          : [];
        setDrafts(Object.fromEntries(
          nextScans.map((scan) => [scan.scan_id, scanDraft(scan)]),
        ));
        setRowErrors({});
      } catch {
        if (!cancelled) {
          setDetail(null);
          setDetailState({
            loading: false,
            error: t('shipyardInboundStage2.errors.load'),
          });
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [warehouseId, selectedBatchId, detailNonce, t]);

  const detailMatches = Boolean(
    selectedBatchId
    && detail?.batch
    && detail.batch.batch_id === selectedBatchId
    && Number(detail.batch.warehouse_id) === Number(warehouseId),
  );
  const selectedBatch = (detailMatches ? detail.batch : null)
    || batches.find((batch) => batch.batch_id === selectedBatchId)
    || null;
  const scans = detailMatches
    ? (detail.scan_pallets || detail.batch?.scan_pallets || [])
    : [];
  const candidateById = new Map(
    candidates.map((candidate) => [candidate.ticket_id, candidate]),
  );
  const aliases = buildCandidateAliases(candidates);
  const preview = buildPreview(scans, candidateById);
  const batchStatus = selectedBatch?.status || '';
  const finalized = batchStatus === 'FINALIZED' || Boolean(selectedBatch?.finalized);
  const batchOpen = batchStatus === 'OPEN';
  const scanEditable = (scan) => canWrite
    && batchOpen
    && !finalized
    && scan.status !== 'VOID';
  const editableScans = scans.filter(scanEditable);
  const dirtyScans = editableScans.filter(
    (scan) => isDraftDirty(scan, drafts[scan.scan_id]),
  );
  const unsavedCount = dirtyScans.length;
  const selectedEditableIds = selectedScanIds.filter(
    (scanId) => editableScans.some((scan) => scan.scan_id === scanId),
  );
  const allSelected = editableScans.length > 0
    && editableScans.every((scan) => selectedScanIds.includes(scan.scan_id));
  const hasManifest = Boolean(selectedBatch?.manifest_id);
  const canFinalize = canWrite
    && batchOpen
    && preview.activeCount > 0
    && preview.unassigned.length === 0
    && preview.missingTicket.length === 0
    && unsavedCount === 0;
  const finalizationResult = detailMatches
    ? (detail.batch?.finalization_result || null)
    : null;
  const manifest = selectedBatch?.manifest_id
    ? manifestsById[selectedBatch.manifest_id]
    : null;
  const detailHeading = manifest
    ? manifestHeading(manifest, t)
    : textValue(selectedBatch?.manifest_no)
      || textValue(selectedBatch?.delivery_note_no)
      || t('shipyardInboundStage2.batches.fallbackTitle', {
        id: shortId(selectedBatch?.batch_id),
      });

  const chooseBatch = (batchId) => {
    if (batchId === selectedBatchId) return;
    setNotice(null);
    setFinalizeOpen(false);
    setFinalizeError('');
    setDetail(null);
    setCandidates([]);
    setCandidatesError('');
    setDrafts({});
    setRowErrors({});
    setScanCandidates({});
    setSuggestions({});
    setSuggestionLoading(false);
    setExpandedScanId('');
    setSelectedScanIds([]);
    setBatchToolbar({ ...EMPTY_BATCH_TOOLBAR });
    setDetailState({ loading: true, error: '' });
    setSelectedBatchId(batchId);
  };

  const markSaving = (scanId, active) => {
    setSavingIds((previous) => {
      if (active) {
        if (previous.includes(scanId)) return previous;
        return [...previous, scanId];
      }
      return previous.filter((id) => id !== scanId);
    });
  };

  const updateDraft = (scanId, patch) => {
    setRowErrors((previous) => {
      if (!(scanId in previous)) return previous;
      const next = { ...previous };
      delete next[scanId];
      return next;
    });
    setDrafts((previous) => {
      const scan = scans.find((row) => row.scan_id === scanId);
      const base = previous[scanId] || (scan ? scanDraft(scan) : {});
      return { ...previous, [scanId]: { ...base, ...patch } };
    });
  };

  const persistScan = async (scan, draft) => {
    const validation = validateDraft(scan, draft || scanDraft(scan), t);
    if (validation.error) {
      setRowErrors((previous) => ({
        ...previous,
        [scan.scan_id]: validation.error,
      }));
      return { ok: false, error: validation.error };
    }
    setRowErrors((previous) => {
      if (!(scan.scan_id in previous)) return previous;
      const next = { ...previous };
      delete next[scan.scan_id];
      return next;
    });
    markSaving(scan.scan_id, true);
    try {
      const response = await api.put(
        `${BATCHES_PATH}/${selectedBatchId}/scan-pallets/${scan.scan_id}/assignment`,
        validation.changes,
      );
      if (!response?.ok) {
        const error = await describeError(response, t);
        setRowErrors((previous) => ({ ...previous, [scan.scan_id]: error }));
        return { ok: false, error };
      }
      const data = await readJson(response);
      const updated = data?.scan_pallet || null;
      if (updated) {
        setDetail((previous) => {
          if (!previous) return previous;
          const replace = (list) => (Array.isArray(list)
            ? list.map((row) => (row.scan_id === updated.scan_id ? updated : row))
            : list);
          return {
            ...previous,
            scan_pallets: replace(previous.scan_pallets),
            batch: {
              ...previous.batch,
              scan_pallets: replace(previous.batch?.scan_pallets),
            },
          };
        });
        setDrafts((previous) => ({
          ...previous,
          [scan.scan_id]: scanDraft(updated),
        }));
      } else {
        setDetailNonce((value) => value + 1);
      }
      return { ok: true, updated };
    } catch {
      const error = t('shipyardInboundStage2.errors.generic');
      setRowErrors((previous) => ({ ...previous, [scan.scan_id]: error }));
      return { ok: false, error };
    } finally {
      markSaving(scan.scan_id, false);
    }
  };

  const handleSave = async (scan) => {
    setNotice(null);
    const result = await persistScan(scan, drafts[scan.scan_id]);
    if (result.ok) {
      setNotice({
        type: 'success',
        text: t('shipyardInboundStage2.scan.saved', {
          suffix: result.updated?.tag_suffix || scan.tag_suffix || shortId(scan.scan_id),
        }),
      });
    }
    return result;
  };

  const handleSaveAll = async () => {
    const pending = scans
      .filter((scan) => scanEditable(scan) && isDraftDirty(scan, drafts[scan.scan_id]))
      .map((scan) => ({ scan, draft: drafts[scan.scan_id] }));
    if (pending.length === 0) return;
    setNotice(null);
    setSavingAll(true);
    let success = 0;
    let failed = 0;
    for (const item of pending) {
      const result = await persistScan(item.scan, item.draft);
      if (result.ok) success += 1;
      else failed += 1;
    }
    setSavingAll(false);
    setNotice({
      type: failed > 0 ? 'error' : 'success',
      text: failed > 0
        ? t('shipyardInboundStage2.batch.savedSome', { success, failed })
        : t('shipyardInboundStage2.batch.savedAll', { count: success }),
    });
  };

  const loadScanCandidates = async (scanId) => {
    setScanCandidates((previous) => ({
      ...previous,
      [scanId]: { loading: true, error: '', candidates: [] },
    }));
    try {
      const response = await api.get(
        `${BATCHES_PATH}/${selectedBatchId}/candidates?scan_id=${scanId}`,
      );
      if (!response?.ok) {
        const error = await describeError(response, t, 'errors.load');
        setScanCandidates((previous) => ({
          ...previous,
          [scanId]: { loading: false, error, candidates: [] },
        }));
        return { ok: false, error };
      }
      const data = await readJson(response);
      const list = Array.isArray(data?.candidates) ? data.candidates : [];
      setScanCandidates((previous) => ({
        ...previous,
        [scanId]: { loading: false, error: '', candidates: list },
      }));
      return { ok: true, candidates: list };
    } catch {
      const error = t('shipyardInboundStage2.scan.candidatesError');
      setScanCandidates((previous) => ({
        ...previous,
        [scanId]: { loading: false, error, candidates: [] },
      }));
      return { ok: false, error };
    }
  };

  const toggleExpand = (scanId) => {
    const next = expandedScanId === scanId ? '' : scanId;
    setExpandedScanId(next);
    if (!next || !hasManifest) return;
    const entry = scanCandidates[scanId];
    if (entry && (entry.loading || !entry.error)) return;
    loadScanCandidates(scanId);
  };

  const toggleSelect = (scanId) => {
    setSelectedScanIds((previous) => (
      previous.includes(scanId)
        ? previous.filter((id) => id !== scanId)
        : [...previous, scanId]
    ));
  };

  const toggleSelectAll = () => {
    setSelectedScanIds(allSelected
      ? []
      : editableScans.map((scan) => scan.scan_id));
  };

  const updateToolbar = (patch) => {
    setBatchToolbar((previous) => ({ ...previous, ...patch }));
  };

  const applyBatch = () => {
    const ids = selectedEditableIds;
    if (ids.length === 0) return;
    const hasQuality = Boolean(batchToolbar.quality);
    const hasAllocation = Boolean(batchToolbar.allocation);
    const hasTicket = Boolean(batchToolbar.ticketId);
    const reason = String(batchToolbar.changeReason || '').trim();
    if (!hasQuality && !hasAllocation && !hasTicket && !reason) return;
    const scanById = new Map(scans.map((scan) => [scan.scan_id, scan]));
    setDrafts((previous) => {
      const next = { ...previous };
      ids.forEach((scanId) => {
        const scan = scanById.get(scanId);
        if (!scan) return;
        const draft = { ...(previous[scanId] || scanDraft(scan)) };
        if (hasQuality) draft.qualityStatus = batchToolbar.quality;
        if (hasAllocation) {
          draft.allocationType = batchToolbar.allocation;
          if (batchToolbar.allocation === 'NO_TICKET') draft.ticketId = '';
        }
        if (hasTicket && draft.allocationType !== 'NO_TICKET') {
          draft.ticketId = batchToolbar.ticketId;
        }
        if (reason) draft.changeReason = reason;
        next[scanId] = draft;
      });
      return next;
    });
    setRowErrors((previous) => {
      const next = { ...previous };
      ids.forEach((scanId) => {
        delete next[scanId];
      });
      return next;
    });
  };

  const generateSuggestions = async () => {
    if (!selectedBatchId) return;
    setSuggestionLoading(true);
    setSuggestions({});
    try {
      if (!hasManifest) {
        setSuggestions(Object.fromEntries(
          editableScans.map((scan) => [scan.scan_id, { status: 'noManifest' }]),
        ));
        return;
      }
      const results = {};
      await Promise.all(editableScans.map(async (scan) => {
        const cached = scanCandidates[scan.scan_id];
        let list = [];
        if (cached && !cached.loading && !cached.error) {
          list = cached.candidates;
        } else {
          const loaded = await loadScanCandidates(scan.scan_id);
          if (!loaded.ok) {
            results[scan.scan_id] = { status: 'error' };
            return;
          }
          list = loaded.candidates;
        }
        const matched = list.filter(
          (candidate) => candidate.is_match === true
            || Number(candidate.match_score) > 0,
        );
        if (matched.length === 1) {
          results[scan.scan_id] = { status: 'unique', ticket: matched[0] };
        } else if (matched.length > 1) {
          results[scan.scan_id] = { status: 'multiple', count: matched.length };
        } else {
          results[scan.scan_id] = { status: 'none' };
        }
      }));
      setSuggestions(results);
    } finally {
      setSuggestionLoading(false);
    }
  };

  const adoptSuggestion = (scanId) => {
    const suggestion = suggestions[scanId];
    if (suggestion?.status !== 'unique' || !suggestion.ticket) return;
    updateDraft(scanId, { ticketId: suggestion.ticket.ticket_id });
  };

  const openFinalize = () => {
    if (!canFinalize) return;
    setFinalizeError('');
    setFinalizeOpen(true);
  };

  const confirmFinalize = async () => {
    setFinalizing(true);
    setFinalizeError('');
    try {
      const response = await api.post(
        `${BATCHES_PATH}/${selectedBatchId}/finalize`,
        {},
      );
      if (!response?.ok) {
        setFinalizeError(await describeError(response, t));
        return;
      }
      const result = await readJson(response);
      if (!result) {
        setFinalizeError(t('shipyardInboundStage2.finalize.error'));
        return;
      }
      setDetail((previous) => {
        if (!previous) return previous;
        return {
          ...previous,
          batch: {
            ...previous.batch,
            status: 'FINALIZED',
            finalized: true,
            finalized_at: result.batch?.finalized_at || previous.batch?.finalized_at,
            finalized_by: result.batch?.finalized_by || previous.batch?.finalized_by,
            finalization_result: result,
          },
        };
      });
      setBatches((previous) => previous.map((batch) => (
        batch.batch_id === selectedBatchId
          ? {
            ...batch,
            status: 'FINALIZED',
            finalized: true,
            finalized_at: result.batch?.finalized_at || batch.finalized_at,
            finalized_by: result.batch?.finalized_by || batch.finalized_by,
          }
          : batch
      )));
      setFinalizeOpen(false);
      setNotice({
        type: 'success',
        text: t('shipyardInboundStage2.finalize.success'),
      });
    } catch {
      setFinalizeError(t('shipyardInboundStage2.finalize.error'));
    } finally {
      setFinalizing(false);
    }
  };

  return (
    <div
      className="shipyard-page inbound-stage2-page"
      data-testid="inbound-stage2-page"
    >
      <PageHeader title={t('shipyardInboundStage2.title')} />
      <p className="settings-note">{t('shipyardInboundStage2.subtitle')}</p>

      {!warehouseId ? (
        <div
          className="inbound-empty"
          data-testid="inbound-stage2-warehouse-required"
        >
          {t('shipyardInboundStage2.warehouseRequired')}
        </div>
      ) : (
        <>
          {notice && (
            <div
              className={`shipyard-notice shipyard-notice-${notice.type}`}
              role={notice.type === 'error' ? 'alert' : 'status'}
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

          <div className="inbound-stage2-layout">
            <section
              className="settings-section inbound-stage2-sidebar-panel"
              data-testid="inbound-stage2-batches"
            >
              <div className="shipyard-section-heading">
                <div>
                  <h3>{t('shipyardInboundStage2.sections.batches')}</h3>
                </div>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setListNonce((value) => value + 1)}
                  disabled={listState.loading}
                >
                  {t('shipyardInboundStage2.refresh')}
                </button>
              </div>
              {listState.loading ? (
                <div className="inbound-empty">
                  {t('shipyardInboundStage2.batches.loading')}
                </div>
              ) : listState.error ? (
                <div className="form-error inbound-empty" role="alert">
                  <div>{listState.error}</div>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setListNonce((value) => value + 1)}
                  >
                    {t('common.retry')}
                  </button>
                </div>
              ) : batches.length === 0 ? (
                <div className="inbound-empty">
                  {t('shipyardInboundStage2.batches.empty')}
                </div>
              ) : (
                <div
                  className="inbound-batch-list"
                  data-testid="inbound-stage2-batch-list"
                >
                  {batches.map((batch) => (
                    <BatchCard
                      key={batch.batch_id}
                      batch={batch}
                      manifest={batch.manifest_id
                        ? manifestsById[batch.manifest_id]
                        : null}
                      selected={batch.batch_id === selectedBatchId}
                      onSelect={chooseBatch}
                      t={t}
                    />
                  ))}
                </div>
              )}
            </section>

            <section
              className="settings-section inbound-stage2-detail-panel"
              data-testid="inbound-stage2-detail"
            >
              {!selectedBatchId ? (
                <div className="inbound-empty">
                  {t('shipyardInboundStage2.detail.empty')}
                </div>
              ) : detailState.error ? (
                <div className="form-error inbound-empty" role="alert">
                  <div>{detailState.error}</div>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setDetailNonce((value) => value + 1)}
                  >
                    {t('common.retry')}
                  </button>
                </div>
              ) : detailState.loading || !detailMatches ? (
                <div className="inbound-empty">
                  {t('shipyardInboundStage2.detail.loading')}
                </div>
              ) : selectedBatch && detail ? (
                <>
                  <div className="inbound-detail-header">
                    <div>
                      <h3>{detailHeading}</h3>
                      <div className="inbound-detail-meta">
                        <span>
                          {t('shipyardInboundStage2.detail.batchId')}：
                          {shortId(selectedBatch.batch_id)}
                        </span>
                        <span>
                          {t('shipyardInboundStage2.batches.source')}：
                          {t(`shipyardInboundStage2.sourceOptions.${selectedBatch.source}`, {
                            defaultValue: selectedBatch.source || '—',
                          })}
                        </span>
                        <span>
                          {t('shipyardInboundStage2.detail.manifestLine')}：
                          {selectedBatch.manifest_no || '—'}
                        </span>
                        <span>
                          {t('shipyardInboundStage2.batches.arrival')}：
                          {selectedBatch.arrival_date || '—'}
                        </span>
                        <span>
                          {t('shipyardInboundStage2.batches.scanCount', {
                            count: selectedBatch.scan_pallet_count ?? scans.length,
                          })}
                        </span>
                        <StatusPill status={selectedBatch.status} t={t} />
                        {!canWrite && (
                          <span className="inbound-scan-sub">
                            {t('shipyardInboundStage2.scan.readOnly')}
                          </span>
                        )}
                      </div>
                    </div>
                    {canWrite && batchOpen && (
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={openFinalize}
                        disabled={!canFinalize}
                        data-testid="inbound-stage2-finalize-open"
                      >
                        {t('shipyardInboundStage2.finalize.open')}
                      </button>
                    )}
                  </div>

                  {finalized ? (
                    <FinalizationResult
                      result={finalizationResult}
                      candidateById={candidateById}
                      t={t}
                    />
                  ) : (
                    <>
                      {batchOpen && (
                        (unsavedCount > 0
                          || preview.unassigned.length > 0
                          || preview.missingTicket.length > 0
                          || preview.activeCount === 0) && (
                          <div
                            className="inbound-finalize-blockers"
                            data-testid="inbound-stage2-finalize-blocked"
                          >
                            {unsavedCount > 0 && (
                              <div
                                className="shipyard-notice shipyard-notice-warning"
                                data-testid="inbound-stage2-unsaved"
                              >
                                {t('shipyardInboundStage2.finalize.blockedUnsaved', {
                                  count: unsavedCount,
                                })}
                              </div>
                            )}
                            {preview.unassigned.length > 0 && (
                              <div className="shipyard-notice shipyard-notice-warning">
                                {t('shipyardInboundStage2.finalize.blockedUnassigned')}
                              </div>
                            )}
                            {preview.missingTicket.length > 0 && (
                              <div className="shipyard-notice shipyard-notice-warning">
                                {t('shipyardInboundStage2.finalize.blockedMissingTicket')}
                              </div>
                            )}
                            {preview.activeCount === 0 && (
                              <div className="shipyard-notice shipyard-notice-warning">
                                {t('shipyardInboundStage2.finalize.blockedEmpty')}
                              </div>
                            )}
                          </div>
                        )
                      )}
                      {editableScans.length > 0 && (
                        <BatchToolbar
                          selectedCount={selectedEditableIds.length}
                          dirtyCount={unsavedCount}
                          editableCount={editableScans.length}
                          candidates={candidates}
                          toolbar={batchToolbar}
                          savingAll={savingAll}
                          suggestionLoading={suggestionLoading}
                          onToolbarChange={updateToolbar}
                          onApply={applyBatch}
                          onSaveAll={handleSaveAll}
                          onGenerateSuggestions={generateSuggestions}
                          t={t}
                        />
                      )}
                      <div className="shipyard-section-heading inbound-pallet-heading">
                        <div>
                          <h3>{t('shipyardInboundStage2.sections.pallets')}</h3>
                        </div>
                        {editableScans.length > 0 && (
                          <label className="inbound-pallet-select-all">
                            <input
                              type="checkbox"
                              checked={allSelected}
                              disabled={savingAll}
                              aria-label={t('shipyardInboundStage2.scan.selectAll')}
                              onChange={toggleSelectAll}
                            />
                            <span>{t('shipyardInboundStage2.scan.selectAll')}</span>
                          </label>
                        )}
                      </div>
                      {scans.length === 0 ? (
                        <div className="inbound-empty">
                          {t('shipyardInboundStage2.detail.noScans')}
                        </div>
                      ) : (
                        <div
                          className="inbound-pallet-table"
                          data-testid="inbound-stage2-pallet-table"
                        >
                          <div className="inbound-pallet-header" aria-hidden="true">
                            <span />
                            <span>{t('shipyardInboundStage2.scan.columns.pallet')}</span>
                            <span>{t('shipyardInboundStage2.scan.columns.quantity')}</span>
                            <span>{t('shipyardInboundStage2.scan.columns.quality')}</span>
                            <span>{t('shipyardInboundStage2.scan.columns.location')}</span>
                            <span>{t('shipyardInboundStage2.scan.columns.ticket')}</span>
                            <span>{t('shipyardInboundStage2.scan.columns.outcome')}</span>
                            <span />
                          </div>
                          {scans.map((scan) => {
                            const scanId = scan.scan_id;
                            const draft = drafts[scanId] || scanDraft(scan);
                            return (
                              <ScanPalletRow
                                key={scanId}
                                scan={scan}
                                draft={draft}
                                batchId={selectedBatchId}
                                candidates={candidates}
                                candidatesError={candidatesError}
                                scanCandidateEntry={scanCandidates[scanId]}
                                aliases={aliases}
                                hasManifest={hasManifest}
                                bins={bins}
                                binsError={binsError}
                                canWrite={canWrite}
                                batchOpen={batchOpen}
                                finalized={finalized}
                                selected={selectedScanIds.includes(scanId)}
                                expanded={expandedScanId === scanId}
                                saving={savingIds.includes(scanId)}
                                error={rowErrors[scanId] || ''}
                                suggestion={suggestions[scanId]}
                                onToggleExpand={toggleExpand}
                                onToggleSelect={toggleSelect}
                                onChange={updateDraft}
                                onSave={handleSave}
                                onAdoptSuggestion={adoptSuggestion}
                                t={t}
                              />
                            );
                          })}
                        </div>
                      )}
                    </>
                  )}
                </>
              ) : (
                <div className="inbound-empty">
                  {t('shipyardInboundStage2.detail.empty')}
                </div>
              )}
            </section>
          </div>
        </>
      )}

      {finalizeOpen && (
        <Modal
          title={t('shipyardInboundStage2.finalize.title')}
          size="wide"
          onClose={() => {
            if (!finalizing) setFinalizeOpen(false);
          }}
          footer={(
            <>
              <button
                type="button"
                className="btn"
                onClick={() => setFinalizeOpen(false)}
                disabled={finalizing}
              >
                {t('shipyardInboundStage2.finalize.cancel')}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={confirmFinalize}
                disabled={finalizing}
                data-testid="inbound-stage2-finalize-confirm"
              >
                {finalizing
                  ? t('shipyardInboundStage2.finalize.submitting')
                  : t('shipyardInboundStage2.finalize.confirm')}
              </button>
            </>
          )}
        >
          {finalizeError && (
            <div className="form-error" role="alert">
              {finalizeError}
            </div>
          )}
          <FinalizePreview preview={preview} t={t} />
        </Modal>
      )}
    </div>
  );
}

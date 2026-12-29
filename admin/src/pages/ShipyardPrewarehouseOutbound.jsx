import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import DataTable from '../components/DataTable.jsx';
import Modal from '../components/Modal.jsx';
import PageHeader from '../components/PageHeader.jsx';
import {
  PrewarehouseCsvExportButton,
  PrewarehouseCsvExportFeedback,
} from '../components/PrewarehouseCsvExportControls.jsx';
import PrewarehouseLabelPhotoViewer from '../components/PrewarehouseLabelPhotoViewer.jsx';
import { formatDateTime, formatQuantity, formatQuantityCsvField } from '../utils/shipyardDisplay.js';
import { statusLabel as dailyNeedStatusLabel } from '../utils/shipyardDailyNeeds.js';
import {
  runPagedCsvExport,
  usePagedCsvExport,
} from '../utils/prewarehouseCsvExport.js';
import { canAccessPath } from '../navigation.js';
import { useWarehouse } from '../warehouse.jsx';
import ShipyardPrewarehouseOutboundImports from './ShipyardPrewarehouseOutboundImports.jsx';
import ShipyardPrewarehouseOutboundOcrWorkbench from './ShipyardPrewarehouseOutboundOcrWorkbench.jsx';

const LIST_PAGE_SIZE = 50;
const ORDERS_PATH = '/shipyard/prewarehouse/outbound-orders';
const OUTBOUND_WRITE_ROLES = ['ADMIN', 'SHIPYARD_MANAGER', 'OUTBOUND'];
const OUTBOUND_PHOTO_PATH = '/shipyard/prewarehouse/outbound-label-photos';
const OUTBOUND_PHOTO_I18N_PREFIX = 'shipyardPrewarehouse.outbound.photos';
const ORDER_STATUSES = ['PENDING', 'PARTIAL', 'COMPLETED'];
const OUTBOUND_ORIGIN_TYPES = ['PICKUP', 'DAILY_DELIVERY'];
const DAILY_NEED_CANDIDATE_PAGE_SIZE = 200;
const DEFAULT_DISPATCH_NOTE_FILENAME = 'dispatch-note.xlsx';
const QUANTITY_RE = /^[+-]?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;
const LOGISTICS_STAGE_DEFS = [
  {
    key: 'shipment',
    createKind: 'shipmentCreate',
    voidKind: 'shipmentVoid',
    createStatus: 'LOADED',
    voidStatus: 'SHIPPED',
    needsCounterparty: false,
  },
  {
    key: 'handover',
    createKind: 'handoverCreate',
    voidKind: 'handoverVoid',
    createStatus: 'SHIPPED',
    voidStatus: 'HANDED_OVER',
    needsCounterparty: true,
  },
  {
    key: 'signoff',
    createKind: 'signoffCreate',
    createStatus: 'HANDED_OVER',
    needsCounterparty: true,
  },
];
const LOGISTICS_ACTION_DEFS = Object.fromEntries(
  LOGISTICS_STAGE_DEFS.flatMap((stageDef) => {
    const entries = [[
      stageDef.createKind,
      {
        ...stageDef,
        mode: 'create',
        expectedStatus: stageDef.createStatus,
        path: stageDef.key,
      },
    ]];
    // Sign-off is final: never expose or dispatch a signoffVoid action.
    if (stageDef.voidKind && stageDef.voidStatus) {
      entries.push([
        stageDef.voidKind,
        {
          ...stageDef,
          mode: 'void',
          expectedStatus: stageDef.voidStatus,
          path: `${stageDef.key}/void`,
        },
      ]);
    }
    return entries;
  }),
);

function textOrDash(value, t) {
  if (value === null || value === undefined || value === '') {
    return t('shipyardPrewarehouse.outbound.emptyValue');
  }
  return String(value);
}

function csvText(value) {
  return value === null || value === undefined ? '' : String(value);
}

function outboundOrdersFilterQuery(warehouseId, status, originType, paging = {}) {
  const query = new URLSearchParams({ warehouse_id: String(warehouseId) });
  if (paging.limit !== undefined) query.set('limit', String(paging.limit));
  if (paging.offset !== undefined) query.set('offset', String(paging.offset));
  if (status) query.set('status', status);
  if (originType) query.set('origin_type', originType);
  return query;
}

function materialSpecText(value, t) {
  if (value === null || value === undefined || String(value).trim() === '') {
    return t('shipyardPrewarehouse.outbound.emptySpec');
  }
  return String(value);
}

function objectTypeText(value, t) {
  const code = String(value || '').toUpperCase();
  if (!code) return t('shipyardPrewarehouse.outbound.emptyValue');
  return t(`shipyardPrewarehouse.outbound.objectTypes.${code}`, {
    defaultValue: String(value),
  });
}

function orderStatusText(value, t) {
  if (!value) return t('shipyardPrewarehouse.outbound.emptyValue');
  return t(`shipyardPrewarehouse.outbound.statuses.${value}`, {
    defaultValue: String(value),
  });
}

function originTypeOf(value) {
  return String(value || '').toUpperCase() === 'DAILY_DELIVERY' ? 'DAILY_DELIVERY' : 'PICKUP';
}

function originTypeText(value, t) {
  return t(`shipyardPrewarehouse.outbound.originTypes.${originTypeOf(value)}`);
}

function originNeedCountOf(row) {
  const count = Number(row?.daily_need_count);
  if (!Number.isFinite(count) || count < 0) return 0;
  return Math.floor(count);
}

function needPairKey(shipNo, palletNo) {
  return JSON.stringify([
    String(shipNo ?? '').trim(),
    String(palletNo ?? '').trim(),
  ]);
}

function needPairText(need, t) {
  return t('shipyardPrewarehouse.outbound.create.needs.pairText', {
    shipNo: textOrDash(need?.ship_no, t),
    palletNo: textOrDash(need?.pallet_no, t),
  });
}

function validateCreateNeeds(lines, selectedNeeds, t) {
  if (!Array.isArray(selectedNeeds) || selectedNeeds.length === 0) return null;
  const selectedPairs = new Map();
  for (const need of selectedNeeds) {
    selectedPairs.set(needPairKey(need.ship_no, need.pallet_no), need);
  }
  const linePairs = new Set();
  const messages = [];
  lines.forEach((line, index) => {
    const key = needPairKey(line.ship_no, line.pallet_no);
    linePairs.add(key);
    if (!selectedPairs.has(key)) {
      messages.push(t('shipyardPrewarehouse.outbound.create.errors.needsLineNotSelected', {
        line: index + 1,
        pair: needPairText(line, t),
      }));
    }
  });
  for (const [key, need] of selectedPairs.entries()) {
    if (!linePairs.has(key)) {
      messages.push(t('shipyardPrewarehouse.outbound.create.errors.needsNotCovered', {
        pair: needPairText(need, t),
      }));
    }
  }
  if (messages.length === 0) return null;
  return {
    message: messages.join('；'),
    field: '',
    lineIndex: null,
  };
}

function loadingStatusOf(detail) {
  const status = String(detail?.loading_status || '').toUpperCase();
  if (status === 'LOADED' || status === 'NOT_LOADED') return status;
  return detail?.loading ? 'LOADED' : 'NOT_LOADED';
}

function loadingStatusText(value, t) {
  const status = String(value || 'NOT_LOADED').toUpperCase();
  return t(`shipyardPrewarehouse.outbound.loadingStatuses.${status}`, {
    defaultValue: status,
  });
}

function logisticsStatusOf(detail) {
  return String(detail?.logistics_status || '').toUpperCase();
}

function logisticsStatusText(value, t) {
  const status = String(value || '').toUpperCase();
  if (!status) return t('shipyardPrewarehouse.outbound.emptyValue');
  return t(`shipyardPrewarehouse.outbound.logisticsStatuses.${status}`, {
    defaultValue: status,
  });
}

function buildOutboundOrdersCsvColumns(t) {
  return [
    {
      label: t('shipyardPrewarehouse.outbound.list.columns.orderId'),
      value: (row) => csvText(row?.order_id),
    },
    {
      label: t('shipyardPrewarehouse.outbound.list.columns.origin'),
      value: (row) => originTypeText(row?.origin_type, t),
    },
    {
      label: t('shipyardPrewarehouse.csvExport.columns.relatedDailyNeeds'),
      numeric: true,
      value: (row) => (
        originTypeOf(row?.origin_type) === 'DAILY_DELIVERY'
          ? originNeedCountOf(row)
          : ''
      ),
    },
    {
      label: t('shipyardPrewarehouse.outbound.list.columns.sourceDocumentNo'),
      value: (row) => csvText(row?.source_document_no),
    },
    {
      label: t('shipyardPrewarehouse.outbound.list.columns.status'),
      value: (row) => (row?.status ? orderStatusText(row.status, t) : ''),
    },
    {
      label: t('shipyardPrewarehouse.csvExport.columns.withdrawn'),
      value: (row) => (
        row?.withdrawn ? t('shipyardPrewarehouse.outbound.withdraw.listBadge') : ''
      ),
    },
    {
      label: t('shipyardPrewarehouse.outbound.list.columns.loadingStatus'),
      value: (row) => loadingStatusText(loadingStatusOf(row), t),
    },
    {
      label: t('shipyardPrewarehouse.outbound.list.columns.logisticsStatus'),
      value: (row) => (
        logisticsStatusOf(row) ? logisticsStatusText(logisticsStatusOf(row), t) : ''
      ),
    },
    {
      label: t('shipyardPrewarehouse.outbound.list.columns.requestedTotal'),
      numeric: true,
      value: (row) => formatQuantityCsvField(row?.requested_quantity_total),
    },
    {
      label: t('shipyardPrewarehouse.outbound.list.columns.fulfilledTotal'),
      numeric: true,
      value: (row) => formatQuantityCsvField(row?.fulfilled_quantity_total),
    },
    {
      label: t('shipyardPrewarehouse.outbound.list.columns.remainingTotal'),
      numeric: true,
      value: (row) => formatQuantityCsvField(row?.remaining_quantity_total),
    },
    {
      label: t('shipyardPrewarehouse.csvExport.columns.createdBy'),
      value: (row) => csvText(row?.created_by),
    },
    {
      label: t('shipyardPrewarehouse.csvExport.columns.createdAt'),
      value: (row) => csvText(row?.created_at),
    },
  ];
}

function isLoadableOutbound(detail) {
  if (
    !detail
    || detail.status !== 'COMPLETED'
    || loadingStatusOf(detail) !== 'NOT_LOADED'
    || logisticsStatusOf(detail) !== 'NOT_LOADED'
  ) {
    return false;
  }
  const lines = Array.isArray(detail.lines) ? detail.lines : [];
  return lines.length > 0 && lines.every((line) => line?.status === 'COMPLETED');
}

function newestLoadingHistory(history) {
  if (!Array.isArray(history)) return [];
  return [...history].sort((left, right) => {
    const leftTime = String(left?.loaded_at || '');
    const rightTime = String(right?.loaded_at || '');
    if (leftTime !== rightTime) return leftTime < rightTime ? 1 : -1;
    const leftId = String(left?.loading_id || '');
    const rightId = String(right?.loading_id || '');
    if (leftId === rightId) return 0;
    return leftId < rightId ? 1 : -1;
  });
}

function newestLogisticsHistory(history) {
  if (!Array.isArray(history)) return [];
  return [...history].sort((left, right) => {
    const leftTime = String(left?.confirmed_at || '');
    const rightTime = String(right?.confirmed_at || '');
    if (leftTime !== rightTime) return leftTime < rightTime ? 1 : -1;
    const leftId = String(left?.logistics_id || '');
    const rightId = String(right?.logistics_id || '');
    if (leftId === rightId) return 0;
    return leftId < rightId ? 1 : -1;
  });
}

function newClientRequestId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `f183-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
    + `-${Math.random().toString(36).slice(2)}`;
}

function safeDispatchNoteFilename(value) {
  let name = Array.from(String(value || ''))
    .filter((character) => {
      const code = character.charCodeAt(0);
      return code >= 0x20 && code !== 0x7f;
    })
    .join('')
    .trim();
  name = name.split(/[\\/]/).pop() || '';
  name = name.replace(/[<>:"|?*]/g, '').trim();
  if (!name || name === '.' || name === '..' || !/\.xlsx$/i.test(name)) return '';
  return name;
}

function dispatchNoteFilename(response) {
  const header = typeof response?.headers?.get === 'function'
    ? response.headers.get('Content-Disposition')
    : '';
  if (!header) return DEFAULT_DISPATCH_NOTE_FILENAME;

  const extended = /(?:^|;)\s*filename\*\s*=\s*(?:"([^"]*)"|([^;]*))/i.exec(header);
  if (extended) {
    const raw = String(extended[1] ?? extended[2] ?? '').trim().replace(/^[^']*'[^']*'/, '');
    let decoded = '';
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      decoded = '';
    }
    const safe = safeDispatchNoteFilename(decoded);
    if (safe) return safe;
  }

  const plain = /(?:^|;)\s*filename\s*=\s*(?:"((?:\\.|[^"])*)"|([^;]*))/i.exec(header);
  if (plain) {
    const raw = plain[1] !== undefined
      ? plain[1].replace(/\\(.)/g, '$1')
      : plain[2].trim();
    const safe = safeDispatchNoteFilename(raw);
    if (safe) return safe;
  }
  return DEFAULT_DISPATCH_NOTE_FILENAME;
}

function triggerDispatchNoteDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  let link = null;
  try {
    link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.rel = 'noopener';
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
  } finally {
    if (link) link.remove();
    URL.revokeObjectURL(url);
  }
}

function outboundFailureMessage(data, fallback) {
  const details = data?.details && typeof data.details === 'object' ? data.details : null;
  const errorObject = data?.error && typeof data.error === 'object' ? data.error : null;
  const firstText = (...parts) => parts.find(
    (part) => typeof part === 'string' && part.trim(),
  )?.trim() || '';
  const message = firstText(
    data?.message,
    data?.detail,
    details?.message,
    details?.detail,
    errorObject?.message,
  );
  const reason = firstText(
    data?.reason,
    details?.reason,
    errorObject?.reason,
  );
  const field = firstText(
    data?.field,
    details?.field,
    errorObject?.field,
  );
  const errorCode = typeof data?.error === 'string' ? data.error.trim() : '';
  const headline = message || reason || field || errorCode;
  if (!headline) return fallback;
  const extras = [];
  if (reason && !headline.includes(reason)) extras.push(reason);
  if (field && !headline.includes(field)) extras.push(field);
  return extras.length > 0 ? `${headline}（${extras.join(' / ')}）` : headline;
}

function outboundFailureReason(data) {
  const details = data?.details && typeof data.details === 'object' ? data.details : null;
  const errorObject = data?.error && typeof data.error === 'object' ? data.error : null;
  const candidates = [data?.reason, details?.reason, errorObject?.reason];
  const reason = candidates.find(
    (part) => typeof part === 'string' && part.trim(),
  );
  return reason ? reason.trim() : '';
}

function modeText(value, t) {
  if (!value) return t('shipyardPrewarehouse.outbound.emptyValue');
  return t(`shipyardPrewarehouse.outbound.modes.${value}`, {
    defaultValue: String(value),
  });
}

function stockStatusText(value, t) {
  if (!value) return t('shipyardPrewarehouse.outbound.emptyValue');
  return t(`shipyardPrewarehouse.locations.stockStatuses.${value}`, {
    defaultValue: String(value),
  });
}

function objectIdentityText(item, t) {
  const type = String(item?.object_type || '').toUpperCase();
  if (type === 'PALLET') return textOrDash(item?.pallet_no, t);
  if (type === 'DRAWING') return textOrDash(item?.drawing_no, t);
  if (type === 'MANUAL') return textOrDash(item?.item_name, t);
  return textOrDash(item?.pallet_no ?? item?.drawing_no ?? item?.item_name, t);
}

function withdrawObjectGroups(allocations) {
  const groups = new Map();
  for (const allocation of Array.isArray(allocations) ? allocations : []) {
    const objectId = typeof allocation?.object_id === 'string' ? allocation.object_id : '';
    if (!objectId) continue;
    let group = groups.get(objectId);
    if (!group) {
      group = { object_id: objectId, allocations: [], source_locations: [] };
      groups.set(objectId, group);
    }
    group.allocations.push(allocation);
    const sources = Array.isArray(allocation.source_locations)
      ? allocation.source_locations : [];
    for (const location of sources) {
      if (typeof location === 'string' && location && !group.source_locations.includes(location)) {
        group.source_locations.push(location);
      }
    }
  }
  return [...groups.values()];
}

function withdrawDefaultTarget(group) {
  return group?.source_locations?.length === 1 ? group.source_locations[0] : '';
}

function canWithdrawOutbound(detail) {
  const allocations = Array.isArray(detail?.allocations) ? detail.allocations : [];
  return Boolean(
    detail
    && !detail.withdrawn
    && logisticsStatusOf(detail) !== 'SIGNED'
    && allocations.length > 0,
  );
}

function withdrawFieldMessage(field, t) {
  const key = String(field || '');
  if (key === 'reason') return t('shipyardPrewarehouse.outbound.withdraw.errors.reasonInvalid');
  if (key === 'client_request_id') {
    return t('shipyardPrewarehouse.outbound.withdraw.errors.requestKeyInvalid');
  }
  if (key === 'targets') return t('shipyardPrewarehouse.outbound.withdraw.errors.targetsInvalid');
  if (/^targets\[\d+\]\.to_location$/.test(key)) {
    return t('shipyardPrewarehouse.outbound.withdraw.errors.targetInvalid');
  }
  if (/^targets\[\d+\]\.object_id$/.test(key)) {
    return t('shipyardPrewarehouse.outbound.withdraw.errors.targetObjectInvalid');
  }
  return t('shipyardPrewarehouse.outbound.withdraw.errors.invalid');
}

function withdrawConflictMessage(reason, t) {
  const messages = {
    SIGNED_IS_FINAL: 'shipyardPrewarehouse.outbound.withdraw.errors.signedFinal',
    ALREADY_WITHDRAWN: 'shipyardPrewarehouse.outbound.withdraw.errors.alreadyWithdrawn',
    NOTHING_TO_WITHDRAW: 'shipyardPrewarehouse.outbound.withdraw.errors.nothingToWithdraw',
    ORDER_WITHDRAWN: 'shipyardPrewarehouse.outbound.withdraw.errors.orderWithdrawn',
    WITHDRAWAL_LOCATION_REQUIRED: 'shipyardPrewarehouse.outbound.withdraw.errors.locationRequired',
    IDEMPOTENCY_KEY_REUSED: 'shipyardPrewarehouse.outbound.withdraw.errors.idempotencyKeyReused',
  };
  return t(messages[String(reason || '')] || 'shipyardPrewarehouse.outbound.withdraw.errors.conflict');
}

function failureObjectIds(data) {
  const details = data?.details && typeof data.details === 'object' ? data.details : null;
  const errorObject = data?.error && typeof data.error === 'object' ? data.error : null;
  const ids = data?.object_ids ?? details?.object_ids ?? errorObject?.object_ids;
  return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [];
}

function locationsText(locations, t) {
  const values = Array.isArray(locations)
    ? locations.filter((location) => typeof location === 'string' && location)
    : [];
  return values.length > 0
    ? values.join(' / ')
    : t('shipyardPrewarehouse.outbound.withdraw.sourceLocationsNone');
}

function stockRatioText(remaining, actual) {
  return `${formatQuantity(remaining)}/${formatQuantity(actual)}`;
}

function blankLine(key) {
  return {
    key,
    ship_no: '',
    pallet_no: '',
    material_spec: '',
    requested_quantity: '',
  };
}

function hasAtMostFourDecimals(value) {
  const match = QUANTITY_RE.exec(value);
  if (!match) return false;
  const fraction = match[2] ?? match[3] ?? '';
  const exponent = match[4] ? Number(match[4]) : 0;
  if (!Number.isSafeInteger(exponent)) return false;
  return fraction.replace(/0+$/, '').length - exponent <= 4;
}

function validateCreateLines(lines, t) {
  if (!Array.isArray(lines) || lines.length === 0) {
    return {
      message: t('shipyardPrewarehouse.outbound.create.errors.linesRequired'),
      field: 'lines',
      lineIndex: null,
    };
  }
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (String(line.ship_no || '').trim() === '') {
      return {
        message: t('shipyardPrewarehouse.outbound.create.errors.shipNoRequired', {
          line: index + 1,
        }),
        field: `lines[${index}].ship_no`,
        lineIndex: index,
      };
    }
    const rawQuantity = String(line.requested_quantity || '').trim();
    const numericQuantity = Number(rawQuantity);
    if (
      rawQuantity === ''
      || !QUANTITY_RE.test(rawQuantity)
      || !Number.isFinite(numericQuantity)
      || numericQuantity <= 0
      || !hasAtMostFourDecimals(rawQuantity)
    ) {
      return {
        message: t('shipyardPrewarehouse.outbound.create.errors.quantityInvalid', {
          line: index + 1,
        }),
        field: `lines[${index}].requested_quantity`,
        lineIndex: index,
      };
    }
  }
  return null;
}

function lineIndexFromField(field) {
  const match = /^lines\[(\d+)\](?:\.|$)/.exec(String(field || ''));
  return match ? Number(match[1]) : null;
}

function fieldFromFailure(data) {
  if (typeof data?.field === 'string' && data.field) return data.field;
  if (Array.isArray(data?.messages)) {
    const item = data.messages.find(
      (entry) => typeof entry?.field === 'string' && entry.field,
    );
    if (item) return item.field;
  }
  return '';
}

function messagesFromFailure(data) {
  if (Array.isArray(data?.messages)) {
    return data.messages
      .map((item) => {
        if (typeof item === 'string') return item.trim();
        if (typeof item?.message === 'string') return item.message.trim();
        return '';
      })
      .filter(Boolean);
  }
  if (typeof data?.message === 'string' && data.message.trim()) {
    return [data.message.trim()];
  }
  return [];
}

async function readResponseData(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function DetailField({ label, value, mono = false }) {
  return (
    <div className="prewarehouse-detail-field">
      <span className="detail-label">{label}</span>
      <span className={`prewarehouse-detail-value${mono ? ' mono' : ''}`}>{value}</span>
    </div>
  );
}

function StatusBadge({ status, t }) {
  const code = String(status || 'UNKNOWN').toLowerCase();
  return (
    <span className={`prewarehouse-outbound-status is-${code}`}>
      {orderStatusText(status, t)}
    </span>
  );
}

function LoadingStatusBadge({ status, t }) {
  const code = String(status || 'NOT_LOADED').toLowerCase();
  return (
    <span
      className={`prewarehouse-outbound-loading-status is-${code}`}
      data-testid="prewarehouse-outbound-loading-status"
    >
      {loadingStatusText(status, t)}
    </span>
  );
}

function LogisticsStatusBadge({ status, t }) {
  const normalized = String(status || '').toUpperCase();
  const code = normalized.toLowerCase() || 'unknown';
  return (
    <span
      className={`prewarehouse-outbound-logistics-status is-${code}`}
      data-testid="prewarehouse-outbound-logistics-status"
    >
      {logisticsStatusText(normalized, t)}
    </span>
  );
}

function LogisticsStageSection({
  stageDef,
  detail,
  canWrite,
  onOpen,
  t,
}) {
  const status = logisticsStatusOf(detail);
  const live = detail?.[stageDef.key] || null;
  const history = newestLogisticsHistory(detail?.[`${stageDef.key}_history`]);
  const canCreate = canWrite && status === stageDef.createStatus;
  const canVoid = canWrite && Boolean(stageDef.voidKind) && status === stageDef.voidStatus;
  const stageName = t(`shipyardPrewarehouse.outbound.logisticsInfo.stageNames.${stageDef.key}`);
  const counterpartyLabel = stageDef.needsCounterparty
    ? t(`shipyardPrewarehouse.outbound.logisticsInfo.fields.counterparty.${stageDef.key}`)
    : '';
  return (
    <>
      <section
        className="prewarehouse-detail-section prewarehouse-outbound-logistics-stage"
        data-testid={`prewarehouse-outbound-logistics-${stageDef.key}`}
      >
        <div className="prewarehouse-outbound-loading-head">
          <h3>{stageName}</h3>
          {(canCreate || canVoid) && (
            <div className="prewarehouse-outbound-loading-actions">
              {canCreate && (
                <button
                  type="button"
                  className="btn btn-primary"
                  data-testid={`prewarehouse-outbound-${stageDef.key}-create-open`}
                  onClick={() => onOpen(stageDef.createKind)}
                >
                  {t(`shipyardPrewarehouse.outbound.logisticsDialog.${stageDef.createKind}.action`)}
                </button>
              )}
              {canVoid && (
                <button
                  type="button"
                  className="btn"
                  data-testid={`prewarehouse-outbound-${stageDef.key}-void-open`}
                  onClick={() => onOpen(stageDef.voidKind)}
                >
                  {t(`shipyardPrewarehouse.outbound.logisticsDialog.${stageDef.voidKind}.action`)}
                </button>
              )}
            </div>
          )}
        </div>
        {live ? (
          <div
            className="prewarehouse-detail-grid"
            data-testid={`prewarehouse-outbound-current-${stageDef.key}`}
          >
            <DetailField
              label={t('shipyardPrewarehouse.outbound.logisticsInfo.fields.operator')}
              value={textOrDash(live.confirmed_by, t)}
            />
            <DetailField
              label={t('shipyardPrewarehouse.outbound.logisticsInfo.fields.confirmedAt')}
              value={formatDateTime(live.confirmed_at)}
            />
            {stageDef.needsCounterparty && (
              <DetailField
                label={counterpartyLabel}
                value={textOrDash(live.counterparty, t)}
              />
            )}
            <DetailField
              label={t('shipyardPrewarehouse.outbound.logisticsInfo.fields.notes')}
              value={textOrDash(live.notes, t)}
            />
          </div>
        ) : (
          <div
            className="prewarehouse-muted"
            data-testid={`prewarehouse-outbound-current-${stageDef.key}-empty`}
          >
            {t(`shipyardPrewarehouse.outbound.logisticsInfo.empty.${stageDef.key}`)}
          </div>
        )}
      </section>

      <section
        className="prewarehouse-detail-section"
        data-testid={`prewarehouse-outbound-${stageDef.key}-history`}
      >
        <h4 className="prewarehouse-outbound-logistics-history-title">
          {t('shipyardPrewarehouse.outbound.logisticsInfo.historyTitle', {
            stage: stageName,
            count: history.length,
          })}
        </h4>
        {history.length === 0 ? (
          <div
            className="prewarehouse-muted"
            data-testid={`prewarehouse-outbound-${stageDef.key}-history-empty`}
          >
            {t('shipyardPrewarehouse.outbound.logisticsInfo.historyEmpty', { stage: stageName })}
          </div>
        ) : history.map((entry, index) => {
          const voided = Boolean(
            entry?.voided_at || entry?.voided_by || entry?.void_reason,
          );
          return (
            <article
              key={entry.logistics_id || `${stageDef.key}-history:${index}`}
              className={`prewarehouse-outbound-history-item ${voided ? 'is-voided' : 'is-live'}`}
              data-testid={`prewarehouse-outbound-${stageDef.key}-history-item`}
              data-voided={voided ? 'true' : 'false'}
            >
              <div className="prewarehouse-outbound-history-head">
                <strong>
                  {t('shipyardPrewarehouse.outbound.logisticsInfo.itemHeading', {
                    stage: stageName,
                    index: index + 1,
                  })}
                </strong>
                <span
                  className={`prewarehouse-outbound-history-state ${voided ? 'is-voided' : 'is-live'}`}
                >
                  {t(voided
                    ? 'shipyardPrewarehouse.outbound.logisticsInfo.history.voided'
                    : 'shipyardPrewarehouse.outbound.logisticsInfo.history.live')}
                </span>
              </div>
              <div className="prewarehouse-detail-grid">
                <DetailField
                  label={t('shipyardPrewarehouse.outbound.logisticsInfo.fields.operator')}
                  value={textOrDash(entry.confirmed_by, t)}
                />
                <DetailField
                  label={t('shipyardPrewarehouse.outbound.logisticsInfo.fields.confirmedAt')}
                  value={formatDateTime(entry.confirmed_at)}
                />
                {stageDef.needsCounterparty && (
                  <DetailField
                    label={counterpartyLabel}
                    value={textOrDash(entry.counterparty, t)}
                  />
                )}
                <DetailField
                  label={t('shipyardPrewarehouse.outbound.logisticsInfo.fields.notes')}
                  value={textOrDash(entry.notes, t)}
                />
                {voided && (
                  <>
                    <DetailField
                      label={t('shipyardPrewarehouse.outbound.logisticsInfo.fields.voidedBy')}
                      value={textOrDash(entry.voided_by, t)}
                    />
                    <DetailField
                      label={t('shipyardPrewarehouse.outbound.logisticsInfo.fields.voidedAt')}
                      value={formatDateTime(entry.voided_at)}
                    />
                    <DetailField
                      label={t('shipyardPrewarehouse.outbound.logisticsInfo.fields.voidReason')}
                      value={textOrDash(entry.void_reason, t)}
                    />
                  </>
                )}
              </div>
            </article>
          );
        })}
      </section>
    </>
  );
}

function WithdrawnInfoSection({ detail, t }) {
  const withdrawal = detail?.withdrawal || null;
  if (!detail?.withdrawn && !withdrawal) return null;
  const items = Array.isArray(withdrawal?.items) ? withdrawal.items : [];
  const releasedNeeds = Array.isArray(withdrawal?.released_daily_need_ids)
    ? withdrawal.released_daily_need_ids
    : [];
  const withdrawnAt = withdrawal?.withdrawn_at ?? detail?.withdrawn_at;
  const withdrawnBy = withdrawal?.withdrawn_by ?? detail?.withdrawn_by;
  const reason = withdrawal?.reason ?? detail?.withdraw_reason;
  return (
    <section
      className="prewarehouse-detail-section"
      data-testid="prewarehouse-outbound-withdrawal-history"
    >
      <div className="prewarehouse-outbound-loading-head">
        <h3>{t('shipyardPrewarehouse.outbound.withdraw.history.title')}</h3>
        <span
          className="prewarehouse-outbound-history-state is-voided"
          data-testid="prewarehouse-outbound-withdrawn-badge"
        >
          {t('shipyardPrewarehouse.outbound.withdraw.listBadge')}
        </span>
      </div>
      <div
        className="prewarehouse-detail-grid"
        data-testid="prewarehouse-outbound-withdrawal-summary"
      >
        <DetailField
          label={t('shipyardPrewarehouse.outbound.withdraw.history.withdrawnAt')}
          value={formatDateTime(withdrawnAt)}
        />
        <DetailField
          label={t('shipyardPrewarehouse.outbound.withdraw.history.withdrawnBy')}
          value={textOrDash(withdrawnBy, t)}
        />
        <DetailField
          label={t('shipyardPrewarehouse.outbound.withdraw.history.reason')}
          value={textOrDash(reason, t)}
        />
      </div>
      <h4>
        {t('shipyardPrewarehouse.outbound.withdraw.history.itemsTitle', {
          count: items.length,
        })}
      </h4>
      {items.length === 0 ? (
        <div
          className="prewarehouse-muted"
          data-testid="prewarehouse-outbound-withdrawal-items-empty"
        >
          {t('shipyardPrewarehouse.outbound.withdraw.history.itemsEmpty')}
        </div>
      ) : items.map((item, index) => (
        <article
          key={item.item_id || `withdrawal-item:${index}`}
          className="prewarehouse-outbound-history-item is-voided"
          data-testid="prewarehouse-outbound-withdrawal-item"
        >
          <div className="prewarehouse-outbound-history-head">
            <strong>
              {t('shipyardPrewarehouse.outbound.withdraw.history.itemHeading', {
                index: index + 1,
              })}
            </strong>
          </div>
          <div className="prewarehouse-detail-grid">
            <DetailField
              label={t('shipyardPrewarehouse.outbound.withdraw.history.columns.objectType')}
              value={objectTypeText(item.object_type, t)}
            />
            <DetailField
              label={t('shipyardPrewarehouse.outbound.withdraw.history.columns.object')}
              value={objectIdentityText(item, t)}
            />
            <DetailField
              label={t('shipyardPrewarehouse.outbound.withdraw.history.columns.materialSpec')}
              value={materialSpecText(item.material_spec, t)}
            />
            <DetailField
              label={t('shipyardPrewarehouse.outbound.withdraw.history.columns.quantity')}
              value={formatQuantity(item.quantity)}
              mono
            />
            <DetailField
              label={t('shipyardPrewarehouse.outbound.withdraw.history.columns.sourceLocations')}
              value={locationsText(item.source_locations, t)}
            />
            <DetailField
              label={t('shipyardPrewarehouse.outbound.withdraw.history.columns.toLocation')}
              value={textOrDash(item.to_location, t)}
            />
            <DetailField
              label={t('shipyardPrewarehouse.outbound.withdraw.history.columns.objectId')}
              value={textOrDash(item.object_id, t)}
              mono
            />
          </div>
        </article>
      ))}
      <h4>
        {t('shipyardPrewarehouse.outbound.withdraw.history.releasedNeedsTitle', {
          count: releasedNeeds.length,
        })}
      </h4>
      {releasedNeeds.length === 0 ? (
        <div
          className="prewarehouse-muted"
          data-testid="prewarehouse-outbound-withdrawal-released-needs-empty"
        >
          {t('shipyardPrewarehouse.outbound.withdraw.history.releasedNeedsEmpty')}
        </div>
      ) : (
        <ul
          className="prewarehouse-outbound-origin-needs"
          data-testid="prewarehouse-outbound-withdrawal-released-needs"
        >
          {releasedNeeds.map((needId, index) => (
            <li
              key={needId || `released-need:${index}`}
              className="mono"
              data-testid="prewarehouse-outbound-withdrawal-released-need"
            >
              {textOrDash(needId, t)}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function CandidatePanel({ state, onRetry, t }) {
  const data = state?.data || null;
  const mode = data?.mode || '';
  if (state?.loading) {
    return (
      <div className="prewarehouse-outbound-candidates" data-testid="prewarehouse-outbound-candidates">
        <div className="prewarehouse-outbound-candidates-loading" role="status">
          {t('shipyardPrewarehouse.outbound.detail.candidates.loading')}
        </div>
      </div>
    );
  }
  if (state?.error) {
    return (
      <div className="prewarehouse-outbound-candidates" data-testid="prewarehouse-outbound-candidates">
        <div className="prewarehouse-outbound-candidates-error" role="alert">
          <span>{state.error}</span>
          <button type="button" className="btn btn-sm" onClick={onRetry}>
            {t('common.retry')}
          </button>
        </div>
      </div>
    );
  }
  if (!data) return null;

  if (mode === 'PALLET') {
    const specifications = Array.isArray(data.specifications) ? data.specifications : [];
    return (
      <div
        className="prewarehouse-outbound-candidates"
        data-testid="prewarehouse-outbound-candidates"
        data-mode="PALLET"
      >
        <div className="prewarehouse-outbound-candidates-title">
          {t('shipyardPrewarehouse.outbound.detail.candidates.title')}
        </div>
        <p className="settings-note">
          {t('shipyardPrewarehouse.outbound.detail.candidates.palletNote')}
        </p>
        <div className="prewarehouse-detail-grid prewarehouse-outbound-candidate-summary">
          <DetailField
            label={t('shipyardPrewarehouse.outbound.detail.candidates.columns.objectType')}
            value={objectTypeText(data.object_type, t)}
          />
          <DetailField
            label={t('shipyardPrewarehouse.outbound.detail.fields.shipNo')}
            value={textOrDash(data.ship_no, t)}
            mono
          />
          <DetailField
            label={t('shipyardPrewarehouse.outbound.detail.fields.palletNo')}
            value={textOrDash(data.pallet_no, t)}
            mono
          />
          <DetailField
            label={t('shipyardPrewarehouse.outbound.detail.candidates.availableTotal')}
            value={formatQuantity(data.available_quantity)}
            mono
          />
        </div>
        <h5>
          {t('shipyardPrewarehouse.outbound.detail.candidates.palletSpecsTitle', {
            count: specifications.length,
          })}
        </h5>
        {specifications.length === 0 ? (
          <div className="prewarehouse-muted" data-testid="prewarehouse-outbound-candidates-empty">
            {t('shipyardPrewarehouse.outbound.detail.candidates.empty')}
          </div>
        ) : (
          <div className="data-table-wrapper">
            <table
              className="data-table prewarehouse-outbound-candidate-table"
              data-testid="prewarehouse-outbound-pallet-specs"
            >
              <thead>
                <tr>
                  <th>{t('shipyardPrewarehouse.outbound.detail.candidates.columns.materialSpec')}</th>
                  <th>{t('shipyardPrewarehouse.outbound.detail.candidates.columns.actual')}</th>
                  <th>{t('shipyardPrewarehouse.outbound.detail.candidates.columns.outbound')}</th>
                  <th>{t('shipyardPrewarehouse.outbound.detail.candidates.columns.remaining')}</th>
                  <th>{t('shipyardPrewarehouse.outbound.detail.candidates.columns.stockRatio')}</th>
                  <th>{t('shipyardPrewarehouse.outbound.detail.candidates.columns.stockStatus')}</th>
                </tr>
              </thead>
              <tbody>
                {specifications.map((spec, index) => (
                  <tr key={`${spec.material_spec ?? '__empty__'}:${index}`}>
                    <td>{materialSpecText(spec.material_spec, t)}</td>
                    <td className="mono prewarehouse-num">{formatQuantity(spec.actual_quantity)}</td>
                    <td className="mono prewarehouse-num">{formatQuantity(spec.outbound_quantity)}</td>
                    <td className="mono prewarehouse-num">{formatQuantity(spec.remaining_quantity)}</td>
                    <td className="mono prewarehouse-num">
                      {stockRatioText(spec.remaining_quantity, spec.actual_quantity)}
                    </td>
                    <td>{stockStatusText(spec.stock_status, t)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    );
  }

  if (mode === 'SPEC') {
    const candidates = Array.isArray(data.candidates) ? data.candidates : [];
    return (
      <div
        className="prewarehouse-outbound-candidates"
        data-testid="prewarehouse-outbound-candidates"
        data-mode="SPEC"
      >
        <div className="prewarehouse-outbound-candidates-title">
          {t('shipyardPrewarehouse.outbound.detail.candidates.title')}
        </div>
        <p className="settings-note">
          {t('shipyardPrewarehouse.outbound.detail.candidates.specNote')}
        </p>
        <h5>
          {t('shipyardPrewarehouse.outbound.detail.candidates.specCandidatesTitle', {
            count: candidates.length,
          })}
        </h5>
        {candidates.length === 0 ? (
          <div className="prewarehouse-muted" data-testid="prewarehouse-outbound-candidates-empty">
            {t('shipyardPrewarehouse.outbound.detail.candidates.empty')}
          </div>
        ) : (
          <div className="data-table-wrapper">
            <table
              className="data-table prewarehouse-outbound-candidate-table"
              data-testid="prewarehouse-outbound-spec-candidates"
            >
              <thead>
                <tr>
                  <th>{t('shipyardPrewarehouse.outbound.detail.candidates.columns.objectType')}</th>
                  <th>{t('shipyardPrewarehouse.outbound.detail.candidates.columns.object')}</th>
                  <th>{t('shipyardPrewarehouse.outbound.detail.candidates.columns.materialSpec')}</th>
                  <th>{t('shipyardPrewarehouse.outbound.detail.candidates.columns.actual')}</th>
                  <th>{t('shipyardPrewarehouse.outbound.detail.candidates.columns.outbound')}</th>
                  <th>{t('shipyardPrewarehouse.outbound.detail.candidates.columns.remaining')}</th>
                  <th>{t('shipyardPrewarehouse.outbound.detail.candidates.columns.stockRatio')}</th>
                </tr>
              </thead>
              <tbody>
                {candidates.map((candidate, index) => (
                  <tr key={`${candidate.object_id || 'candidate'}:${index}`}>
                    <td>{objectTypeText(candidate.object_type, t)}</td>
                    <td>{objectIdentityText(candidate, t)}</td>
                    <td>{materialSpecText(candidate.material_spec, t)}</td>
                    <td className="mono prewarehouse-num">{formatQuantity(candidate.actual_quantity)}</td>
                    <td className="mono prewarehouse-num">{formatQuantity(candidate.outbound_quantity)}</td>
                    <td className="mono prewarehouse-num">{formatQuantity(candidate.remaining_quantity)}</td>
                    <td className="mono prewarehouse-num">
                      {stockRatioText(candidate.remaining_quantity, candidate.actual_quantity)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="prewarehouse-outbound-candidates" data-testid="prewarehouse-outbound-candidates">
      <div className="prewarehouse-muted" data-testid="prewarehouse-outbound-candidates-empty">
        {t('shipyardPrewarehouse.outbound.detail.candidates.empty')}
      </div>
    </div>
  );
}

function OutboundDetailContent({
  detail,
  candidateState,
  canWrite,
  onDownloadDispatchNote,
  dispatchDownloadBusy,
  onShowCandidates,
  onOpenLoad,
  onOpenUnload,
  onOpenLogistics,
  onOpenWithdraw,
  t,
}) {
  const lines = Array.isArray(detail?.lines) ? detail.lines : [];
  const confirmations = Array.isArray(detail?.confirmations) ? detail.confirmations : [];
  const photos = Array.isArray(detail?.photos) ? detail.photos : [];
  const detailNeeds = Array.isArray(detail?.daily_needs) ? detail.daily_needs : [];
  const loadingStatus = loadingStatusOf(detail);
  const logisticsStatus = logisticsStatusOf(detail);
  const loading = detail?.loading || null;
  const loadingHistory = newestLoadingHistory(detail?.loading_history);
  const writable = canWrite && !detail?.withdrawn;
  const canLoad = writable && isLoadableOutbound(detail);
  const canUnload = writable && logisticsStatus === 'LOADED';
  const canWithdraw = canWrite && canWithdrawOutbound(detail);
  const isCompleted = detail.status === 'COMPLETED';
  return (
    <>
      <section
        className="prewarehouse-detail-section"
        data-testid="prewarehouse-outbound-detail-summary"
      >
        <div className="prewarehouse-outbound-loading-head">
          <h3>{t('shipyardPrewarehouse.outbound.detail.summaryTitle')}</h3>
          {canWithdraw && (
            <button
              type="button"
              className="btn btn-primary"
              data-testid="prewarehouse-outbound-withdraw-open"
              onClick={onOpenWithdraw}
            >
              {t('shipyardPrewarehouse.outbound.withdraw.open')}
            </button>
          )}
        </div>
        <div className="prewarehouse-detail-grid">
          <DetailField
            label={t('shipyardPrewarehouse.outbound.detail.fields.orderId')}
            value={textOrDash(detail.order_id, t)}
            mono
          />
          <DetailField
            label={t('shipyardPrewarehouse.outbound.detail.fields.originType')}
            value={(
              <span data-testid="prewarehouse-outbound-detail-origin">
                {originTypeText(detail.origin_type, t)}
              </span>
            )}
          />
          <DetailField
            label={t('shipyardPrewarehouse.outbound.detail.fields.sourceDocumentNo')}
            value={textOrDash(detail.source_document_no, t)}
            mono
          />
          <DetailField
            label={t('shipyardPrewarehouse.outbound.detail.fields.orderStatus')}
            value={<StatusBadge status={detail.status} t={t} />}
          />
          <DetailField
            label={t('shipyardPrewarehouse.outbound.detail.fields.loadingStatus')}
            value={<LoadingStatusBadge status={loadingStatus} t={t} />}
          />
          <DetailField
            label={t('shipyardPrewarehouse.outbound.detail.fields.logisticsStatus')}
            value={<LogisticsStatusBadge status={logisticsStatus} t={t} />}
          />
          <DetailField
            label={t('shipyardPrewarehouse.outbound.detail.fields.requestedTotal')}
            value={formatQuantity(detail.requested_quantity_total)}
            mono
          />
          <DetailField
            label={t('shipyardPrewarehouse.outbound.detail.fields.fulfilledTotal')}
            value={formatQuantity(detail.fulfilled_quantity_total)}
            mono
          />
          <DetailField
            label={t('shipyardPrewarehouse.outbound.detail.fields.remainingTotal')}
            value={formatQuantity(detail.remaining_quantity_total)}
            mono
          />
          <DetailField
            label={t('shipyardPrewarehouse.outbound.detail.fields.createdBy')}
            value={textOrDash(detail.created_by, t)}
          />
          <DetailField
            label={t('shipyardPrewarehouse.outbound.detail.fields.createdAt')}
            value={formatDateTime(detail.created_at)}
          />
        </div>
      </section>

      <WithdrawnInfoSection detail={detail} t={t} />

      <section
        className="prewarehouse-detail-section"
        data-testid="prewarehouse-outbound-origin"
      >
        <h3>{t('shipyardPrewarehouse.outbound.detail.originTitle')}</h3>
        {detailNeeds.length === 0 ? (
          <div
            className="prewarehouse-muted"
            data-testid="prewarehouse-outbound-daily-needs-empty"
          >
            {t('shipyardPrewarehouse.outbound.detail.dailyNeedsEmpty')}
          </div>
        ) : (
          <ul className="prewarehouse-outbound-origin-needs">
            {detailNeeds.map((need, index) => (
              <li
                key={need?.id || `daily-need:${index}`}
                className="prewarehouse-outbound-origin-need"
                data-testid="prewarehouse-outbound-daily-need"
              >
                <span>
                  {t('shipyardPrewarehouse.outbound.detail.fields.shipNo')}
                  {'：'}
                  <span className="mono">{textOrDash(need?.ship_no, t)}</span>
                </span>
                <span>
                  {t('shipyardPrewarehouse.outbound.detail.fields.palletNo')}
                  {'：'}
                  <span className="mono">{textOrDash(need?.pallet_no, t)}</span>
                </span>
                <span>
                  {t('shipyardPrewarehouse.outbound.detail.fields.applicationStatus')}
                  {'：'}
                  {dailyNeedStatusLabel(t, need?.application_status)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section
        className="prewarehouse-detail-section"
        data-testid="prewarehouse-outbound-dispatch-note"
      >
        <div className="prewarehouse-outbound-loading-head">
          <h3>{t('shipyardPrewarehouse.outbound.detail.dispatchNote.title')}</h3>
          {isCompleted && (
            <button
              type="button"
              className="btn btn-primary"
              data-testid="prewarehouse-outbound-dispatch-note-download"
              onClick={onDownloadDispatchNote}
              disabled={dispatchDownloadBusy}
              aria-busy={dispatchDownloadBusy || undefined}
            >
              {dispatchDownloadBusy
                ? t('shipyardPrewarehouse.outbound.detail.dispatchNote.downloading')
                : t('shipyardPrewarehouse.outbound.detail.dispatchNote.download')}
            </button>
          )}
        </div>
        <p className="prewarehouse-muted">
          {isCompleted
            ? t('shipyardPrewarehouse.outbound.detail.dispatchNote.completedHint')
            : t('shipyardPrewarehouse.outbound.detail.dispatchNote.incompleteHint')}
        </p>
      </section>

      <section
        className="prewarehouse-detail-section"
        data-testid="prewarehouse-outbound-loading"
      >
        <div className="prewarehouse-outbound-loading-head">
          <h3>{t('shipyardPrewarehouse.outbound.loadingInfo.title')}</h3>
          {(canLoad || canUnload) && (
            <div className="prewarehouse-outbound-loading-actions">
              {canLoad && (
                <button
                  type="button"
                  className="btn btn-primary"
                  data-testid="prewarehouse-outbound-load-open"
                  onClick={onOpenLoad}
                >
                  {t('shipyardPrewarehouse.outbound.loadingInfo.actions.load')}
                </button>
              )}
              {canUnload && (
                <button
                  type="button"
                  className="btn"
                  data-testid="prewarehouse-outbound-unload-open"
                  onClick={onOpenUnload}
                >
                  {t('shipyardPrewarehouse.outbound.loadingInfo.actions.unload')}
                </button>
              )}
            </div>
          )}
        </div>
        {loading ? (
          <div
            className="prewarehouse-detail-grid"
            data-testid="prewarehouse-outbound-current-loading"
          >
            <DetailField
              label={t('shipyardPrewarehouse.outbound.loadingInfo.fields.loadedBy')}
              value={textOrDash(loading.loaded_by, t)}
            />
            <DetailField
              label={t('shipyardPrewarehouse.outbound.loadingInfo.fields.loadedAt')}
              value={formatDateTime(loading.loaded_at)}
            />
            <DetailField
              label={t('shipyardPrewarehouse.outbound.loadingInfo.fields.notes')}
              value={textOrDash(loading.notes, t)}
            />
          </div>
        ) : (
          <div
            className="prewarehouse-muted"
            data-testid="prewarehouse-outbound-current-loading-empty"
          >
            {t('shipyardPrewarehouse.outbound.loadingInfo.empty')}
          </div>
        )}
      </section>

      <section
        className="prewarehouse-detail-section"
        data-testid="prewarehouse-outbound-loading-history"
      >
        <h3>
          {t('shipyardPrewarehouse.outbound.loadingInfo.historyTitle', {
            count: loadingHistory.length,
          })}
        </h3>
        {loadingHistory.length === 0 ? (
          <div
            className="prewarehouse-muted"
            data-testid="prewarehouse-outbound-loading-history-empty"
          >
            {t('shipyardPrewarehouse.outbound.loadingInfo.historyEmpty')}
          </div>
        ) : loadingHistory.map((entry, index) => {
          const voided = Boolean(
            entry?.voided_at || entry?.voided_by || entry?.void_reason,
          );
          return (
            <article
              key={entry.loading_id || `loading-history:${index}`}
              className={`prewarehouse-outbound-history-item ${voided ? 'is-voided' : 'is-live'}`}
              data-testid="prewarehouse-outbound-loading-history-item"
              data-voided={voided ? 'true' : 'false'}
            >
              <div className="prewarehouse-outbound-history-head">
                <strong>
                  {t('shipyardPrewarehouse.outbound.loadingInfo.history.itemHeading', {
                    index: index + 1,
                  })}
                </strong>
                <span
                  className={`prewarehouse-outbound-history-state ${voided ? 'is-voided' : 'is-live'}`}
                >
                  {voided
                    ? t('shipyardPrewarehouse.outbound.loadingInfo.history.voided')
                    : t('shipyardPrewarehouse.outbound.loadingInfo.history.live')}
                </span>
              </div>
              <div className="prewarehouse-detail-grid">
                <DetailField
                  label={t('shipyardPrewarehouse.outbound.loadingInfo.fields.loadedBy')}
                  value={textOrDash(entry.loaded_by, t)}
                />
                <DetailField
                  label={t('shipyardPrewarehouse.outbound.loadingInfo.fields.loadedAt')}
                  value={formatDateTime(entry.loaded_at)}
                />
                <DetailField
                  label={t('shipyardPrewarehouse.outbound.loadingInfo.fields.notes')}
                  value={textOrDash(entry.notes, t)}
                />
                {voided && (
                  <>
                    <DetailField
                      label={t('shipyardPrewarehouse.outbound.loadingInfo.history.fields.voidedBy')}
                      value={textOrDash(entry.voided_by, t)}
                    />
                    <DetailField
                      label={t('shipyardPrewarehouse.outbound.loadingInfo.history.fields.voidedAt')}
                      value={formatDateTime(entry.voided_at)}
                    />
                    <DetailField
                      label={t('shipyardPrewarehouse.outbound.loadingInfo.history.fields.voidReason')}
                      value={textOrDash(entry.void_reason, t)}
                    />
                  </>
                )}
              </div>
            </article>
          );
        })}
      </section>

      {LOGISTICS_STAGE_DEFS.map((stageDef) => (
        <LogisticsStageSection
          key={stageDef.key}
          stageDef={stageDef}
          detail={detail}
          canWrite={writable}
          onOpen={onOpenLogistics}
          t={t}
        />
      ))}

      <section
        className="prewarehouse-detail-section"
        data-testid="prewarehouse-outbound-detail-lines"
      >
        <h3>
          {t('shipyardPrewarehouse.outbound.detail.linesTitle', { count: lines.length })}
        </h3>
        {lines.length === 0 ? (
          <div className="prewarehouse-muted">
            {t('shipyardPrewarehouse.outbound.detail.linesEmpty')}
          </div>
        ) : lines.map((line, index) => (
          <article
            key={line.line_id || `line:${index}`}
            className="prewarehouse-outbound-line"
            data-testid="prewarehouse-outbound-line"
          >
            <div className="prewarehouse-outbound-line-head">
              <strong>
                {t('shipyardPrewarehouse.outbound.detail.lineHeading', { index: index + 1 })}
              </strong>
              <StatusBadge status={line.status} t={t} />
            </div>
            <div className="prewarehouse-detail-grid">
              <DetailField
                label={t('shipyardPrewarehouse.outbound.detail.fields.shipNo')}
                value={textOrDash(line.ship_no, t)}
                mono
              />
              <DetailField
                label={t('shipyardPrewarehouse.outbound.detail.fields.palletNo')}
                value={textOrDash(line.pallet_no, t)}
                mono
              />
              <DetailField
                label={t('shipyardPrewarehouse.outbound.detail.fields.materialSpec')}
                value={materialSpecText(line.material_spec, t)}
              />
              <DetailField
                label={t('shipyardPrewarehouse.outbound.detail.fields.requestedQuantity')}
                value={formatQuantity(line.requested_quantity)}
                mono
              />
              <DetailField
                label={t('shipyardPrewarehouse.outbound.detail.fields.fulfilledQuantity')}
                value={formatQuantity(line.fulfilled_quantity)}
                mono
              />
              <DetailField
                label={t('shipyardPrewarehouse.outbound.detail.fields.remainingQuantity')}
                value={formatQuantity(line.remaining_quantity)}
                mono
              />
              <DetailField
                label={t('shipyardPrewarehouse.outbound.detail.fields.status')}
                value={orderStatusText(line.status, t)}
              />
            </div>
            <div className="prewarehouse-outbound-line-actions">
              <button
                type="button"
                className="btn btn-sm"
                data-testid="prewarehouse-outbound-candidates-button"
                disabled={!line.line_id || Boolean(candidateState[line.line_id]?.loading)}
                onClick={() => onShowCandidates(line.line_id)}
              >
                {candidateState[line.line_id]?.loading
                  ? t('shipyardPrewarehouse.outbound.detail.candidates.loading')
                  : t('shipyardPrewarehouse.outbound.detail.candidates.show')}
              </button>
            </div>
            {line.line_id && (
              <CandidatePanel
                state={candidateState[line.line_id]}
                onRetry={() => onShowCandidates(line.line_id)}
                t={t}
              />
            )}
          </article>
        ))}
      </section>

      <section
        className="prewarehouse-detail-section"
        data-testid="prewarehouse-outbound-detail-confirmations"
      >
        <h3>
          {t('shipyardPrewarehouse.outbound.detail.confirmationsTitle', {
            count: confirmations.length,
          })}
        </h3>
        {confirmations.length === 0 ? (
          <div className="prewarehouse-muted" data-testid="prewarehouse-outbound-confirmations-empty">
            {t('shipyardPrewarehouse.outbound.detail.confirmationsEmpty')}
          </div>
        ) : confirmations.map((confirmation, index) => {
          const allocations = Array.isArray(confirmation?.allocations)
            ? confirmation.allocations
            : [];
          const confirmationPhotos = Array.isArray(confirmation?.photos)
            ? confirmation.photos
            : [];
          const photoNames = confirmationPhotos.map((photo) => textOrDash(photo?.file_name, t));
          return (
            <article
              key={confirmation.record_id || `confirmation:${index}`}
              className="prewarehouse-outbound-confirmation"
              data-testid="prewarehouse-outbound-confirmation"
            >
              <div className="prewarehouse-outbound-confirmation-head">
                <strong>
                  {t('shipyardPrewarehouse.outbound.detail.confirmationHeading', {
                    index: index + 1,
                  })}
                </strong>
                <span className="mono">{textOrDash(confirmation.record_id, t)}</span>
              </div>
              <div className="prewarehouse-detail-grid">
                <DetailField
                  label={t('shipyardPrewarehouse.outbound.detail.confirmationFields.mode')}
                  value={modeText(confirmation.mode, t)}
                />
                <DetailField
                  label={t('shipyardPrewarehouse.outbound.detail.confirmationFields.createdBy')}
                  value={textOrDash(confirmation.created_by, t)}
                />
                <DetailField
                  label={t('shipyardPrewarehouse.outbound.detail.confirmationFields.createdAt')}
                  value={formatDateTime(confirmation.created_at)}
                />
              </div>
              <h4>{t('shipyardPrewarehouse.outbound.detail.allocationsTitle')}</h4>
              {allocations.length === 0 ? (
                <div className="prewarehouse-muted">
                  {t('shipyardPrewarehouse.outbound.detail.allocationsEmpty')}
                </div>
              ) : (
                <div className="data-table-wrapper">
                  <table
                    className="data-table prewarehouse-outbound-allocation-table"
                    data-testid="prewarehouse-outbound-allocations"
                  >
                    <thead>
                      <tr>
                        <th>{t('shipyardPrewarehouse.outbound.detail.allocationFields.objectType')}</th>
                        <th>{t('shipyardPrewarehouse.outbound.detail.allocationFields.object')}</th>
                        <th>{t('shipyardPrewarehouse.outbound.detail.allocationFields.materialSpec')}</th>
                        <th>{t('shipyardPrewarehouse.outbound.detail.allocationFields.quantity')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {allocations.map((allocation, allocationIndex) => (
                        <tr key={allocation.allocation_id || `allocation:${allocationIndex}`}>
                          <td>{objectTypeText(allocation.object_type, t)}</td>
                          <td>{objectIdentityText(allocation, t)}</td>
                          <td>{materialSpecText(allocation.material_spec, t)}</td>
                          <td className="mono prewarehouse-num">
                            {formatQuantity(allocation.quantity)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <div
                className="prewarehouse-outbound-confirmation-photos"
                data-testid="prewarehouse-outbound-confirmation-photos"
              >
                {photoNames.length > 0
                  ? t('shipyardPrewarehouse.outbound.detail.photosLabel', {
                    names: photoNames.join('、'),
                  })
                  : t('shipyardPrewarehouse.outbound.detail.photosEmpty')}
              </div>
            </article>
          );
        })}
      </section>

      <section
        className="prewarehouse-detail-section"
        data-testid="prewarehouse-outbound-detail-photos"
      >
        <PrewarehouseLabelPhotoViewer
          photos={photos}
          contextKey={`outbound-order:${detail.order_id || ''}`}
          photoPath={OUTBOUND_PHOTO_PATH}
          i18nPrefix={OUTBOUND_PHOTO_I18N_PREFIX}
        />
      </section>
    </>
  );
}

export default function ShipyardPrewarehouseOutbound() {
  const { t } = useTranslation();
  const { warehouseId } = useWarehouse();

  if (!warehouseId) {
    return (
      <div
        className="shipyard-page prewarehouse-page prewarehouse-outbound-page"
        data-testid="prewarehouse-outbound-page"
      >
        <PageHeader title={t('shipyardPrewarehouse.outbound.title')} />
        <div className="shipyard-notice shipyard-notice-warning" role="status">
          <span>{t('shipyardPrewarehouse.warehouseRequired')}</span>
        </div>
      </div>
    );
  }

  return <OutboundContent key={warehouseId} warehouseId={warehouseId} />;
}

function OutboundContent({ warehouseId }) {
  const { t } = useTranslation();
  const { user } = useAuth();
  const canWrite = OUTBOUND_WRITE_ROLES.includes(user?.role);
  const canExport = canAccessPath(user, '/shipyard-prewarehouse/outbound');
  const { exportState, exporting, runExport } = usePagedCsvExport(t);
  const [statusFilter, setStatusFilter] = useState('');
  const [originFilter, setOriginFilter] = useState('');
  const [offset, setOffset] = useState(0);
  const [reloadTick, setReloadTick] = useState(0);
  const [listState, setListState] = useState({
    orders: [],
    total: 0,
    loading: true,
    error: '',
  });
  const [detailState, setDetailState] = useState(null);
  const [candidateState, setCandidateState] = useState({});
  const detailGenerationRef = useRef(0);
  const candidateControllersRef = useRef(new Map());

  const [createOpen, setCreateOpen] = useState(false);
  const [createSource, setCreateSource] = useState('');
  const [createLines, setCreateLines] = useState(() => [blankLine(0)]);
  const [createError, setCreateError] = useState(null);
  const [createBusy, setCreateBusy] = useState(false);
  const [createNeedsOpen, setCreateNeedsOpen] = useState(false);
  const [createNeedsQuery, setCreateNeedsQuery] = useState('');
  const [createNeedsState, setCreateNeedsState] = useState({
    status: 'idle',
    items: [],
    error: '',
  });
  const [selectedNeeds, setSelectedNeeds] = useState([]);
  const createNeedsSeqRef = useRef(0);
  const lineKeyRef = useRef(0);
  const [importOpen, setImportOpen] = useState(false);
  const [ocrOpen, setOcrOpen] = useState(false);
  const [loadingAction, setLoadingAction] = useState(null);
  const loadingActionBusyRef = useRef(false);
  const loadingActionSeqRef = useRef(0);
  const [logisticsAction, setLogisticsAction] = useState(null);
  const logisticsActionBusyRef = useRef(false);
  const logisticsActionSeqRef = useRef(0);
  const [withdrawAction, setWithdrawAction] = useState(null);
  const withdrawActionBusyRef = useRef(false);
  const withdrawActionSeqRef = useRef(0);
  const [withdrawAccessDenied, setWithdrawAccessDenied] = useState(false);
  const [dispatchDownloadState, setDispatchDownloadState] = useState({
    kind: 'idle',
    busy: false,
    message: '',
  });
  const dispatchDownloadSeqRef = useRef(0);
  const dispatchDownloadBusyRef = useRef(false);
  const dispatchDownloadControllerRef = useRef(null);

  useEffect(() => () => {
    detailGenerationRef.current += 1;
    loadingActionSeqRef.current += 1;
    logisticsActionSeqRef.current += 1;
    dispatchDownloadSeqRef.current += 1;
    dispatchDownloadControllerRef.current?.abort();
    dispatchDownloadControllerRef.current = null;
    dispatchDownloadBusyRef.current = false;
    createNeedsSeqRef.current += 1;
    for (const controller of candidateControllersRef.current.values()) {
      controller.abort();
    }
    candidateControllersRef.current.clear();
  }, []);

  useEffect(() => {
    let cancelled = false;
    const params = outboundOrdersFilterQuery(warehouseId, statusFilter, originFilter, {
      limit: LIST_PAGE_SIZE,
      offset,
    });
    Promise.resolve().then(async () => {
      if (cancelled) return;
      setListState((previous) => ({ ...previous, loading: true, error: '' }));
      try {
        const response = await api.get(
          `${ORDERS_PATH}?${params.toString()}`,
        );
        if (cancelled) return;
        if (!response.ok) {
          setListState((previous) => ({
            ...previous,
            loading: false,
            error: t('shipyardPrewarehouse.outbound.list.loadError'),
          }));
          return;
        }
        const data = await response.json();
        if (cancelled) return;
        setListState({
          orders: Array.isArray(data.orders) ? data.orders : [],
          total: Number.isFinite(Number(data.total)) ? Number(data.total) : 0,
          loading: false,
          error: '',
        });
      } catch {
        if (!cancelled) {
          setListState((previous) => ({
            ...previous,
            loading: false,
            error: t('shipyardPrewarehouse.outbound.list.loadError'),
          }));
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [offset, originFilter, reloadTick, statusFilter, t, warehouseId]);

  function exportOutboundOrders() {
    const snapshot = { status: statusFilter, originType: originFilter };
    const columns = buildOutboundOrdersCsvColumns(t);
    runExport((signal) => runPagedCsvExport({
      api,
      path: ORDERS_PATH,
      params: outboundOrdersFilterQuery(warehouseId, snapshot.status, snapshot.originType),
      itemsKey: 'orders',
      columns,
      filenamePrefix: 'prewarehouse-outbound-orders',
      signal,
    }));
  }

  function clearCandidateRequests() {
    for (const controller of candidateControllersRef.current.values()) {
      controller.abort();
    }
    candidateControllersRef.current.clear();
  }

  function isCurrentLoadingAction(action) {
    return Boolean(
      action
      && loadingActionSeqRef.current === action.token
      && detailGenerationRef.current === action.generation,
    );
  }

  function patchLoadingAction(action, patch) {
    setLoadingAction((previous) => (
      previous && previous.token === action.token ? { ...previous, ...patch } : previous
    ));
  }

  function invalidateLoadingAction() {
    loadingActionSeqRef.current += 1;
    setLoadingAction(null);
  }

  function isCurrentLogisticsAction(action) {
    return Boolean(
      action
      && logisticsActionSeqRef.current === action.token
      && detailGenerationRef.current === action.generation,
    );
  }

  function patchLogisticsAction(action, patch) {
    setLogisticsAction((previous) => (
      previous && previous.token === action.token ? { ...previous, ...patch } : previous
    ));
  }

  function invalidateLogisticsAction() {
    logisticsActionSeqRef.current += 1;
    setLogisticsAction(null);
  }

  function isCurrentWithdrawAction(action) {
    return Boolean(
      action
      && withdrawActionSeqRef.current === action.token
      && detailGenerationRef.current === action.generation,
    );
  }

  function patchWithdrawAction(action, patch) {
    setWithdrawAction((previous) => (
      previous && previous.token === action.token ? { ...previous, ...patch } : previous
    ));
  }

  function invalidateWithdrawAction() {
    withdrawActionSeqRef.current += 1;
    setWithdrawAction(null);
  }

  function resetDispatchDownload() {
    dispatchDownloadSeqRef.current += 1;
    dispatchDownloadControllerRef.current?.abort();
    dispatchDownloadControllerRef.current = null;
    dispatchDownloadBusyRef.current = false;
    setDispatchDownloadState({ kind: 'idle', busy: false, message: '' });
  }

  async function openDetail(orderId) {
    resetDispatchDownload();
    invalidateLoadingAction();
    invalidateLogisticsAction();
    invalidateWithdrawAction();
    clearCandidateRequests();
    setCandidateState({});
    detailGenerationRef.current += 1;
    const generation = detailGenerationRef.current;
    setDetailState({ orderId, loading: true, error: '', data: null });
    try {
      const response = await api.get(
        `/shipyard/prewarehouse/outbound-orders/${encodeURIComponent(orderId)}`,
      );
      if (detailGenerationRef.current !== generation) return;
      if (!response.ok) {
        setDetailState({
          orderId,
          loading: false,
          error: t('shipyardPrewarehouse.outbound.detail.loadError'),
          data: null,
        });
        return;
      }
      const data = await response.json();
      if (detailGenerationRef.current !== generation) return;
      setDetailState({ orderId, loading: false, error: '', data });
    } catch {
      if (detailGenerationRef.current !== generation) return;
      setDetailState({
        orderId,
        loading: false,
        error: t('shipyardPrewarehouse.outbound.detail.loadError'),
        data: null,
      });
    }
  }

  function closeDetail() {
    resetDispatchDownload();
    invalidateLoadingAction();
    invalidateLogisticsAction();
    invalidateWithdrawAction();
    detailGenerationRef.current += 1;
    clearCandidateRequests();
    setCandidateState({});
    setDetailState(null);
  }

  async function downloadDispatchNote() {
    if (dispatchDownloadBusyRef.current) return;
    const targetDetail = detailState?.data;
    const orderId = targetDetail?.order_id || detailState?.orderId;
    if (!targetDetail || targetDetail.status !== 'COMPLETED' || !orderId) return;

    const generation = detailGenerationRef.current;
    const seq = dispatchDownloadSeqRef.current + 1;
    const controller = new AbortController();
    dispatchDownloadSeqRef.current = seq;
    dispatchDownloadControllerRef.current = controller;
    dispatchDownloadBusyRef.current = true;
    const isCurrent = () => (
      dispatchDownloadSeqRef.current === seq
      && dispatchDownloadControllerRef.current === controller
      && detailGenerationRef.current === generation
    );
    setDispatchDownloadState({
      kind: 'loading',
      busy: true,
      message: t('shipyardPrewarehouse.outbound.detail.dispatchNote.downloading'),
    });

    try {
      const response = await api.get(
        `/shipyard/prewarehouse/outbound-orders/${encodeURIComponent(orderId)}/dispatch-note`,
        { signal: controller.signal, cache: 'no-store' },
      );
      if (!isCurrent()) return;

      if (response.status === 409) {
        const message = t('shipyardPrewarehouse.outbound.detail.dispatchNote.errors.notCompleted');
        setDispatchDownloadState({ kind: 'conflict', busy: true, message });
        setReloadTick((value) => value + 1);
        try {
          const detailResponse = await api.get(
            `/shipyard/prewarehouse/outbound-orders/${encodeURIComponent(orderId)}`,
            { signal: controller.signal, cache: 'no-store' },
          );
          if (!isCurrent()) return;
          if (!detailResponse.ok) {
            setDetailState((previous) => (
              previous && previous.orderId === orderId
                ? {
                  orderId,
                  loading: false,
                  error: t('shipyardPrewarehouse.outbound.detail.loadError'),
                  data: null,
                }
                : previous
            ));
          } else {
            const refreshed = await detailResponse.json();
            if (!isCurrent()) return;
            setDetailState((previous) => (
              previous && previous.orderId === orderId
                ? { orderId, loading: false, error: '', data: refreshed }
                : previous
            ));
          }
        } catch {
          if (!isCurrent()) return;
          setDetailState((previous) => (
            previous && previous.orderId === orderId
              ? {
                orderId,
                loading: false,
                error: t('shipyardPrewarehouse.outbound.detail.loadError'),
                data: null,
              }
              : previous
          ));
        }
        if (!isCurrent()) return;
        setDispatchDownloadState({ kind: 'conflict', busy: false, message });
        return;
      }

      if (!response.ok) {
        const messageKey = response.status === 403
          ? 'shipyardPrewarehouse.outbound.detail.dispatchNote.errors.forbidden'
          : response.status === 404
            ? 'shipyardPrewarehouse.outbound.detail.dispatchNote.errors.notFound'
            : 'shipyardPrewarehouse.outbound.detail.dispatchNote.errors.failed';
        setDispatchDownloadState({
          kind: 'error',
          busy: false,
          message: t(messageKey),
        });
        return;
      }

      const blob = await response.blob();
      if (!isCurrent()) return;
      const filename = dispatchNoteFilename(response);
      triggerDispatchNoteDownload(blob, filename);
      setDispatchDownloadState({
        kind: 'success',
        busy: false,
        message: t(
          'shipyardPrewarehouse.outbound.detail.dispatchNote.success',
          { fileName: filename },
        ),
      });
    } catch (error) {
      if (!isCurrent() || error?.name === 'AbortError') return;
      setDispatchDownloadState({
        kind: 'error',
        busy: false,
        message: t('shipyardPrewarehouse.outbound.detail.dispatchNote.errors.network'),
      });
    } finally {
      if (
        dispatchDownloadSeqRef.current === seq
        && dispatchDownloadControllerRef.current === controller
      ) {
        dispatchDownloadControllerRef.current = null;
        dispatchDownloadBusyRef.current = false;
      }
    }
  }

  async function loadCandidates(orderId, lineId) {
    const generation = detailGenerationRef.current;
    candidateControllersRef.current.get(lineId)?.abort();
    const controller = new AbortController();
    candidateControllersRef.current.set(lineId, controller);
    setCandidateState((previous) => ({
      ...previous,
      [lineId]: { loading: true, error: '', data: null },
    }));
    try {
      const response = await api.get(
        `/shipyard/prewarehouse/outbound-orders/${encodeURIComponent(orderId)}`
        + `/lines/${encodeURIComponent(lineId)}/candidates`,
        { signal: controller.signal, cache: 'no-store' },
      );
      if (
        detailGenerationRef.current !== generation
        || candidateControllersRef.current.get(lineId) !== controller
      ) return;
      if (!response.ok) {
        setCandidateState((previous) => ({
          ...previous,
          [lineId]: {
            loading: false,
            error: t('shipyardPrewarehouse.outbound.detail.candidates.loadError'),
            data: null,
          },
        }));
        return;
      }
      const data = await response.json();
      if (
        detailGenerationRef.current !== generation
        || candidateControllersRef.current.get(lineId) !== controller
      ) return;
      setCandidateState((previous) => ({
        ...previous,
        [lineId]: { loading: false, error: '', data },
      }));
    } catch {
      if (
        controller.signal.aborted
        || detailGenerationRef.current !== generation
        || candidateControllersRef.current.get(lineId) !== controller
      ) return;
      setCandidateState((previous) => ({
        ...previous,
        [lineId]: {
          loading: false,
          error: t('shipyardPrewarehouse.outbound.detail.candidates.loadError'),
          data: null,
        },
      }));
    } finally {
      if (candidateControllersRef.current.get(lineId) === controller) {
        candidateControllersRef.current.delete(lineId);
      }
    }
  }

  function openLoadingAction(kind) {
    if (
      !canWrite
      || withdrawAccessDenied
      || loadingActionBusyRef.current
      || logisticsActionBusyRef.current
      || !detailState?.data
      || detailState.loading
      || detailState.data.withdrawn
    ) {
      return;
    }
    if (kind === 'load' && !isLoadableOutbound(detailState.data)) return;
    if (kind === 'unload' && logisticsStatusOf(detailState.data) !== 'LOADED') return;
    invalidateLogisticsAction();
    loadingActionSeqRef.current += 1;
    setLoadingAction({
      token: loadingActionSeqRef.current,
      kind,
      orderId: detailState.orderId,
      generation: detailGenerationRef.current,
      requestKey: '',
      value: '',
      busy: false,
      error: '',
      payloadLocked: false,
    });
  }

  function closeLoadingActionDialog() {
    if (loadingActionBusyRef.current) return;
    invalidateLoadingAction();
  }

  function updateLoadingActionValue(value) {
    if (!loadingAction || loadingAction.busy || loadingAction.payloadLocked) return;
    patchLoadingAction(loadingAction, { value, error: '' });
  }

  async function refreshDetailAfterAction(orderId, generation) {
    try {
      const response = await api.get(
        `/shipyard/prewarehouse/outbound-orders/${encodeURIComponent(orderId)}`,
        { cache: 'no-store' },
      );
      if (detailGenerationRef.current !== generation || !response.ok) return null;
      const data = await response.json();
      if (detailGenerationRef.current !== generation) return null;
      if (!data || data.order_id !== orderId) return null;
      setDetailState((previous) => (
        previous && previous.orderId === orderId
          ? { ...previous, loading: false, error: '', data }
          : previous
      ));
      return data;
    } catch {
      return null;
    }
  }

  function openWithdrawAction() {
    if (!canWrite || withdrawAccessDenied || withdrawActionBusyRef.current) return;
    const detail = detailState?.data;
    if (!detail || detailState.loading || !canWithdrawOutbound(detail)) return;
    invalidateLoadingAction();
    invalidateLogisticsAction();
    const targets = {};
    for (const group of withdrawObjectGroups(detail.allocations)) {
      const defaultTarget = withdrawDefaultTarget(group);
      if (defaultTarget) targets[group.object_id] = defaultTarget;
    }
    withdrawActionSeqRef.current += 1;
    setWithdrawAction({
      token: withdrawActionSeqRef.current,
      orderId: detail.order_id,
      generation: detailGenerationRef.current,
      reason: '',
      targets,
      targetErrors: {},
      requestKey: '',
      submittedFingerprint: '',
      lastTargetObjectIds: [],
      busy: false,
      error: '',
      terminal: false,
    });
  }

  function closeWithdrawActionDialog() {
    if (withdrawActionBusyRef.current) return;
    invalidateWithdrawAction();
  }

  function updateWithdrawReason(value) {
    if (!withdrawAction || withdrawAction.busy) return;
    patchWithdrawAction(withdrawAction, { reason: value, error: '' });
  }

  function updateWithdrawTarget(objectId, value) {
    if (!withdrawAction || withdrawAction.busy) return;
    setWithdrawAction((previous) => {
      if (!previous || previous.token !== withdrawAction.token) return previous;
      const targetErrors = { ...previous.targetErrors };
      delete targetErrors[objectId];
      return {
        ...previous,
        targets: { ...previous.targets, [objectId]: value },
        targetErrors,
        error: '',
      };
    });
  }

  async function submitWithdrawAction(event) {
    event.preventDefault();
    if (!withdrawAction || withdrawActionBusyRef.current) return;
    const action = withdrawAction;
    if (!isCurrentWithdrawAction(action)) return;
    const currentDetail = detailState?.data;
    if (
      !canWrite
      || withdrawAccessDenied
      || !currentDetail
      || currentDetail.order_id !== action.orderId
      || !canWithdrawOutbound(currentDetail)
    ) {
      return;
    }
    const groups = withdrawObjectGroups(currentDetail.allocations);
    if (groups.length === 0) return;

    const rawReason = String(action.reason ?? '');
    const reason = rawReason.trim();
    if (!reason) {
      patchWithdrawAction(action, {
        error: t('shipyardPrewarehouse.outbound.withdraw.errors.reasonRequired'),
        targetErrors: {},
      });
      return;
    }
    if (rawReason.includes('\u0000')) {
      patchWithdrawAction(action, {
        error: t('shipyardPrewarehouse.outbound.withdraw.errors.reasonNul'),
        targetErrors: {},
      });
      return;
    }
    if (reason.length > 500) {
      patchWithdrawAction(action, {
        error: t('shipyardPrewarehouse.outbound.withdraw.errors.reasonTooLong'),
        targetErrors: {},
      });
      return;
    }

    const targets = [];
    const targetErrors = {};
    let firstTargetError = '';
    for (const group of groups) {
      const rawTarget = Object.hasOwn(action.targets, group.object_id)
        ? action.targets[group.object_id]
        : withdrawDefaultTarget(group);
      const rawText = String(rawTarget ?? '');
      const target = rawText.trim();
      let targetError = '';
      if (rawText.includes('\u0000')) {
        targetError = t('shipyardPrewarehouse.outbound.withdraw.errors.targetNul');
      } else if (!target) {
        targetError = t('shipyardPrewarehouse.outbound.withdraw.errors.targetRequired');
      } else if (target.length > 255) {
        targetError = t('shipyardPrewarehouse.outbound.withdraw.errors.targetTooLong');
      }
      if (targetError) {
        targetErrors[group.object_id] = targetError;
        if (!firstTargetError) firstTargetError = targetError;
      }
      targets.push({ object_id: group.object_id, to_location: target });
    }
    if (firstTargetError) {
      patchWithdrawAction(action, {
        targetErrors,
        busy: false,
        error: firstTargetError,
      });
      return;
    }

    const sortedTargets = [...targets].sort((left, right) => (
      left.object_id < right.object_id ? -1 : left.object_id > right.object_id ? 1 : 0
    ));
    const fingerprint = JSON.stringify({ reason, targets: sortedTargets });
    const requestKey = (
      action.requestKey && action.submittedFingerprint === fingerprint
    ) ? action.requestKey : newClientRequestId();
    const requestState = {
      ...action,
      requestKey,
      submittedFingerprint: fingerprint,
      lastTargetObjectIds: targets.map((target) => target.object_id),
      targetErrors: {},
      busy: true,
      error: '',
      terminal: false,
    };
    withdrawActionBusyRef.current = true;
    patchWithdrawAction(action, requestState);

    try {
      const response = await api.post(
        `/shipyard/prewarehouse/outbound-orders/${encodeURIComponent(action.orderId)}/withdraw`,
        { client_request_id: requestKey, reason, targets },
      );
      if (!isCurrentWithdrawAction(requestState)) return;
      if (response.ok) {
        const updated = await readResponseData(response);
        if (!isCurrentWithdrawAction(requestState)) return;
        if (!updated || updated.order_id !== action.orderId) {
          throw new Error('invalid withdraw response');
        }
        setReloadTick((value) => value + 1);
        await refreshDetailAfterAction(action.orderId, action.generation);
        if (!isCurrentWithdrawAction(requestState)) return;
        invalidateWithdrawAction();
        return;
      }
      const failureData = await readResponseData(response);
      if (!isCurrentWithdrawAction(requestState)) return;

      if (response.status === 409) {
        const failureReason = outboundFailureReason(failureData);
        const message = withdrawConflictMessage(failureReason, t);
        if (failureReason === 'WITHDRAWAL_LOCATION_REQUIRED') {
          const nextTargetErrors = {};
          for (const objectId of failureObjectIds(failureData)) {
            nextTargetErrors[objectId] = t(
              'shipyardPrewarehouse.outbound.withdraw.errors.targetRequired',
            );
          }
          patchWithdrawAction(requestState, {
            busy: true,
            error: message,
            targetErrors: nextTargetErrors,
          });
          await refreshDetailAfterAction(action.orderId, action.generation);
          if (!isCurrentWithdrawAction(requestState)) return;
          patchWithdrawAction(requestState, {
            busy: false,
            error: message,
            targetErrors: nextTargetErrors,
          });
          return;
        }
        if (failureReason === 'IDEMPOTENCY_KEY_REUSED') {
          patchWithdrawAction(requestState, {
            busy: false,
            error: message,
            requestKey: '',
            submittedFingerprint: '',
          });
          return;
        }
        patchWithdrawAction(requestState, { busy: true, error: message });
        setReloadTick((value) => value + 1);
        await refreshDetailAfterAction(action.orderId, action.generation);
        if (!isCurrentWithdrawAction(requestState)) return;
        patchWithdrawAction(requestState, { busy: false, error: message });
        return;
      }

      if (response.status === 422) {
        const field = fieldFromFailure(failureData);
        const message = withdrawFieldMessage(field, t);
        const nextTargetErrors = { ...requestState.targetErrors };
        const targetField = /^targets\[(\d+)\]\.to_location$/.exec(String(field || ''));
        if (targetField) {
          const objectId = requestState.lastTargetObjectIds[Number(targetField[1])];
          if (objectId) nextTargetErrors[objectId] = message;
        }
        patchWithdrawAction(requestState, {
          busy: false,
          error: message,
          targetErrors: nextTargetErrors,
        });
        return;
      }

      if (response.status === 401 || response.status === 403) {
        setWithdrawAccessDenied(true);
        patchWithdrawAction(requestState, {
          busy: false,
          error: t(response.status === 401
            ? 'shipyardPrewarehouse.outbound.withdraw.errors.unauthorized'
            : 'shipyardPrewarehouse.outbound.withdraw.errors.forbidden'),
        });
        return;
      }

      if (response.status === 404) {
        const message = t('shipyardPrewarehouse.outbound.withdraw.errors.notFound');
        patchWithdrawAction(requestState, { busy: true, error: message });
        setReloadTick((value) => value + 1);
        await refreshDetailAfterAction(action.orderId, action.generation);
        if (!isCurrentWithdrawAction(requestState)) return;
        patchWithdrawAction(requestState, {
          busy: false,
          error: message,
          terminal: true,
        });
        return;
      }

      const message = t('shipyardPrewarehouse.outbound.withdraw.errors.failed');
      patchWithdrawAction(requestState, { busy: true, error: message });
      setReloadTick((value) => value + 1);
      await refreshDetailAfterAction(action.orderId, action.generation);
      if (!isCurrentWithdrawAction(requestState)) return;
      patchWithdrawAction(requestState, { busy: false, error: message });
    } catch {
      if (!isCurrentWithdrawAction(requestState)) return;
      setReloadTick((value) => value + 1);
      await refreshDetailAfterAction(action.orderId, action.generation);
      if (!isCurrentWithdrawAction(requestState)) return;
      patchWithdrawAction(requestState, {
        busy: false,
        error: t('shipyardPrewarehouse.outbound.withdraw.errors.networkUnknown'),
      });
    } finally {
      withdrawActionBusyRef.current = false;
    }
  }

  async function submitLoadingAction(event) {
    event.preventDefault();
    if (!loadingAction || loadingActionBusyRef.current) return;
    const action = loadingAction;
    if (!isCurrentLoadingAction(action) || action.kind !== 'load') return;
    const initialDetail = detailState?.data;
    if (
      !canWrite
      || withdrawAccessDenied
      || initialDetail?.withdrawn
      || !isLoadableOutbound(initialDetail)
    ) {
      return;
    }
    const notes = String(action.value || '').trim();
    if (notes.length > 500) {
      patchLoadingAction(action, {
        error: t('shipyardPrewarehouse.outbound.loadDialog.errors.notesTooLong'),
      });
      return;
    }

    const requestKey = action.requestKey || newClientRequestId();
    const payload = { client_request_id: requestKey };
    if (notes) payload.notes = notes;
    loadingActionBusyRef.current = true;
    patchLoadingAction(action, { requestKey, busy: true, error: '' });

    try {
      const response = await api.post(
        `/shipyard/prewarehouse/outbound-orders/${encodeURIComponent(action.orderId)}/loading`,
        payload,
      );
      if (!isCurrentLoadingAction(action)) return;
      if (response.ok) {
        const updated = await response.json();
        if (!isCurrentLoadingAction(action)) return;
        if (!updated || updated.order_id !== action.orderId) {
          throw new Error('invalid loading response');
        }
        setDetailState((previous) => (
          previous && previous.orderId === action.orderId
            ? { ...previous, loading: false, error: '', data: updated }
            : previous
        ));
        setReloadTick((value) => value + 1);
        invalidateLoadingAction();
        return;
      }
      const failureData = await readResponseData(response);
      if (!isCurrentLoadingAction(action)) return;
      const message = outboundFailureMessage(
        failureData,
        t('shipyardPrewarehouse.outbound.loadDialog.errors.failed'),
      );
      patchLoadingAction(action, {
        busy: true,
        error: message,
        requestKey: '',
        payloadLocked: false,
      });
      setReloadTick((value) => value + 1);
      await refreshDetailAfterAction(action.orderId, action.generation);
      if (!isCurrentLoadingAction(action)) return;
      patchLoadingAction(action, {
        busy: false,
        error: message,
        requestKey: '',
        payloadLocked: false,
      });
    } catch {
      if (!isCurrentLoadingAction(action)) return;
      setReloadTick((value) => value + 1);
      await refreshDetailAfterAction(action.orderId, action.generation);
      if (!isCurrentLoadingAction(action)) return;
      patchLoadingAction(action, {
        busy: false,
        error: t('shipyardPrewarehouse.outbound.loadDialog.errors.networkUnknown'),
        payloadLocked: true,
      });
    } finally {
      loadingActionBusyRef.current = false;
    }
  }

  async function submitUnloadAction(event) {
    event.preventDefault();
    if (!loadingAction || loadingActionBusyRef.current) return;
    const action = loadingAction;
    if (!isCurrentLoadingAction(action) || action.kind !== 'unload') return;
    if (
      !canWrite
      || withdrawAccessDenied
      || detailState?.data?.withdrawn
      || logisticsStatusOf(detailState?.data) !== 'LOADED'
    ) {
      return;
    }
    const reason = String(action.value || '').trim();
    if (!reason) {
      patchLoadingAction(action, {
        error: t('shipyardPrewarehouse.outbound.unloadDialog.errors.reasonRequired'),
      });
      return;
    }
    if (reason.length > 500) {
      patchLoadingAction(action, {
        error: t('shipyardPrewarehouse.outbound.unloadDialog.errors.reasonTooLong'),
      });
      return;
    }

    loadingActionBusyRef.current = true;
    patchLoadingAction(action, { busy: true, error: '' });
    try {
      const response = await api.post(
        `/shipyard/prewarehouse/outbound-orders/${encodeURIComponent(action.orderId)}/unload`,
        { reason },
      );
      if (!isCurrentLoadingAction(action)) return;
      if (response.ok) {
        const updated = await response.json();
        if (!isCurrentLoadingAction(action)) return;
        if (!updated || updated.order_id !== action.orderId) {
          throw new Error('invalid unload response');
        }
        setDetailState((previous) => (
          previous && previous.orderId === action.orderId
            ? { ...previous, loading: false, error: '', data: updated }
            : previous
        ));
        setReloadTick((value) => value + 1);
        invalidateLoadingAction();
        return;
      }
      const failureData = await readResponseData(response);
      if (!isCurrentLoadingAction(action)) return;
      const message = outboundFailureMessage(
        failureData,
        t('shipyardPrewarehouse.outbound.unloadDialog.errors.failed'),
      );
      patchLoadingAction(action, { busy: true, error: message });
      setReloadTick((value) => value + 1);
      await refreshDetailAfterAction(action.orderId, action.generation);
      if (!isCurrentLoadingAction(action)) return;
      patchLoadingAction(action, { busy: false, error: message });
    } catch {
      if (!isCurrentLoadingAction(action)) return;
      setReloadTick((value) => value + 1);
      await refreshDetailAfterAction(action.orderId, action.generation);
      if (!isCurrentLoadingAction(action)) return;
      patchLoadingAction(action, {
        busy: false,
        error: t('shipyardPrewarehouse.outbound.unloadDialog.errors.networkUnknown'),
      });
    } finally {
      loadingActionBusyRef.current = false;
    }
  }

  function openLogisticsAction(kind) {
    const def = LOGISTICS_ACTION_DEFS[kind];
    if (
      !canWrite
      || withdrawAccessDenied
      || !def
      || logisticsActionBusyRef.current
      || loadingActionBusyRef.current
      || !detailState?.data
      || detailState.loading
      || detailState.data.withdrawn
      || logisticsStatusOf(detailState.data) !== def.expectedStatus
    ) {
      return;
    }
    invalidateLoadingAction();
    logisticsActionSeqRef.current += 1;
    setLogisticsAction({
      token: logisticsActionSeqRef.current,
      kind,
      orderId: detailState.orderId,
      generation: detailGenerationRef.current,
      requestKey: '',
      counterparty: '',
      notes: '',
      reason: '',
      busy: false,
      error: '',
      payloadLocked: false,
    });
  }

  function closeLogisticsActionDialog() {
    if (logisticsActionBusyRef.current) return;
    invalidateLogisticsAction();
  }

  function updateLogisticsActionField(field, value) {
    if (!logisticsAction || logisticsAction.busy || logisticsAction.payloadLocked) return;
    patchLogisticsAction(logisticsAction, { [field]: value, error: '' });
  }

  async function submitLogisticsAction(event) {
    event.preventDefault();
    if (!logisticsAction || logisticsActionBusyRef.current) return;
    const action = logisticsAction;
    const def = LOGISTICS_ACTION_DEFS[action.kind];
    if (!def || !isCurrentLogisticsAction(action)) return;
    const currentDetail = detailState?.data;
    if (
      !canWrite
      || withdrawAccessDenied
      || currentDetail?.withdrawn
      || logisticsStatusOf(currentDetail) !== def.expectedStatus
    ) {
      return;
    }

    let payload;
    if (def.mode === 'create') {
      const notes = String(action.notes || '').trim();
      if (notes.length > 500) {
        patchLogisticsAction(action, {
          error: t('shipyardPrewarehouse.outbound.logisticsDialog.errors.notesTooLong'),
        });
        return;
      }
      const requestKey = action.requestKey || newClientRequestId();
      payload = { client_request_id: requestKey };
      if (def.needsCounterparty) {
        const counterparty = String(action.counterparty || '').trim();
        if (!counterparty) {
          patchLogisticsAction(action, {
            error: t('shipyardPrewarehouse.outbound.logisticsDialog.errors.counterpartyRequired'),
          });
          return;
        }
        if (counterparty.length > 100) {
          patchLogisticsAction(action, {
            error: t('shipyardPrewarehouse.outbound.logisticsDialog.errors.counterpartyTooLong'),
          });
          return;
        }
        payload.counterparty = counterparty;
      }
      if (notes) payload.notes = notes;
    } else {
      const reason = String(action.reason || '').trim();
      if (!reason) {
        patchLogisticsAction(action, {
          error: t('shipyardPrewarehouse.outbound.logisticsDialog.errors.reasonRequired'),
        });
        return;
      }
      if (reason.length > 500) {
        patchLogisticsAction(action, {
          error: t('shipyardPrewarehouse.outbound.logisticsDialog.errors.reasonTooLong'),
        });
        return;
      }
      payload = { reason };
    }

    const requestKey = def.mode === 'create' ? payload.client_request_id : '';
    const clearFailedKey = def.mode === 'create'
      ? { requestKey: '', payloadLocked: false }
      : {};
    logisticsActionBusyRef.current = true;
    patchLogisticsAction(action, {
      ...(requestKey ? { requestKey } : {}),
      busy: true,
      error: '',
    });

    try {
      const response = await api.post(
        `/shipyard/prewarehouse/outbound-orders/${encodeURIComponent(action.orderId)}/${def.path}`,
        payload,
      );
      if (!isCurrentLogisticsAction(action)) return;
      if (response.ok) {
        const updated = await response.json();
        if (!isCurrentLogisticsAction(action)) return;
        if (!updated || updated.order_id !== action.orderId) {
          throw new Error('invalid logistics response');
        }
        setDetailState((previous) => (
          previous && previous.orderId === action.orderId
            ? { ...previous, loading: false, error: '', data: updated }
            : previous
        ));
        setReloadTick((value) => value + 1);
        invalidateLogisticsAction();
        return;
      }
      const failureData = await readResponseData(response);
      if (!isCurrentLogisticsAction(action)) return;
      const message = response.status === 409
        && outboundFailureReason(failureData) === 'SIGNED_IS_FINAL'
        ? t('shipyardPrewarehouse.outbound.logisticsDialog.errors.signedFinal')
        : outboundFailureMessage(
          failureData,
          t(`shipyardPrewarehouse.outbound.logisticsDialog.${action.kind}.failed`),
        );
      patchLogisticsAction(action, { busy: true, error: message, ...clearFailedKey });
      setReloadTick((value) => value + 1);
      await refreshDetailAfterAction(action.orderId, action.generation);
      if (!isCurrentLogisticsAction(action)) return;
      patchLogisticsAction(action, { busy: false, error: message, ...clearFailedKey });
    } catch {
      if (!isCurrentLogisticsAction(action)) return;
      setReloadTick((value) => value + 1);
      await refreshDetailAfterAction(action.orderId, action.generation);
      if (!isCurrentLogisticsAction(action)) return;
      patchLogisticsAction(action, {
        busy: false,
        error: t('shipyardPrewarehouse.outbound.logisticsDialog.errors.networkUnknown'),
        ...(def.mode === 'create' ? { payloadLocked: true } : {}),
      });
    } finally {
      logisticsActionBusyRef.current = false;
    }
  }

  async function loadCreateNeeds({ pruneSelection = false } = {}) {
    const seq = createNeedsSeqRef.current + 1;
    createNeedsSeqRef.current = seq;
    setCreateNeedsState({ status: 'loading', items: [], error: false });
    try {
      const collected = [];
      let offset = 0;
      let total = null;
      for (let guard = 0; guard < 1000; guard += 1) {
        const params = new URLSearchParams({
          warehouse_id: String(warehouseId),
          application_status: 'APPROVED',
          limit: String(DAILY_NEED_CANDIDATE_PAGE_SIZE),
          offset: String(offset),
        });
        const response = await api.get(
          `/shipyard/prewarehouse/daily-needs?${params.toString()}`,
        );
        if (createNeedsSeqRef.current !== seq) return;
        if (!response.ok) throw new Error('daily_needs_load_failed');
        const data = await response.json();
        if (createNeedsSeqRef.current !== seq) return;
        const pageTotal = Number(data?.total);
        if (
          !data
          || !Array.isArray(data.items)
          || data.total === null
          || data.total === undefined
          || !Number.isFinite(pageTotal)
          || pageTotal < 0
          || data.items.some((item) => (
            !item || typeof item.id !== 'string' || item.id.trim() === ''
          ))
        ) {
          throw new Error('daily_needs_invalid_response');
        }
        total = pageTotal;
        collected.push(...data.items);
        offset += data.items.length;
        if (data.items.length === 0) break;
        if (collected.length >= total) break;
      }
      if (total === null || collected.length < total) {
        throw new Error('daily_needs_incomplete');
      }
      const candidates = collected.filter((item) => (
        item.application_status === 'APPROVED'
        && (item.outbound_order_id === null || item.outbound_order_id === undefined)
      ));
      if (createNeedsSeqRef.current !== seq) return;
      setCreateNeedsState({ status: 'success', items: candidates, error: false });
      if (pruneSelection) {
        setSelectedNeeds((previous) => previous
          .map((selected) => candidates.find((item) => item.id === selected.id))
          .filter(Boolean));
      }
    } catch {
      if (createNeedsSeqRef.current !== seq) return;
      setCreateNeedsState({ status: 'error', items: [], error: true });
    }
  }

  function toggleCreateNeedsPicker() {
    if (createBusy) return;
    const next = !createNeedsOpen;
    setCreateNeedsOpen(next);
    if (next && (createNeedsState.status === 'idle' || createNeedsState.status === 'error')) {
      loadCreateNeeds();
    }
  }

  function toggleCreateNeed(need) {
    if (createBusy) return;
    setSelectedNeeds((previous) => (
      previous.some((item) => item.id === need.id)
        ? previous.filter((item) => item.id !== need.id)
        : [...previous, need]
    ));
    if (createError) setCreateError(null);
  }

  function removeCreateNeed(needId) {
    if (createBusy) return;
    setSelectedNeeds((previous) => previous.filter((item) => item.id !== needId));
    if (createError) setCreateError(null);
  }

  function openCreate() {
    if (!canWrite) return;
    lineKeyRef.current = 0;
    createNeedsSeqRef.current += 1;
    setCreateSource('');
    setCreateLines([blankLine(0)]);
    setCreateError(null);
    setCreateBusy(false);
    setCreateNeedsOpen(false);
    setCreateNeedsQuery('');
    setCreateNeedsState({ status: 'idle', items: [], error: false });
    setSelectedNeeds([]);
    setCreateOpen(true);
  }

  function closeCreate() {
    if (createBusy) return;
    createNeedsSeqRef.current += 1;
    setCreateOpen(false);
    setCreateError(null);
  }

  function updateCreateLine(key, field, value) {
    setCreateLines((previous) => previous.map((line) => (
      line.key === key ? { ...line, [field]: value } : line
    )));
    if (createError) setCreateError(null);
  }

  function addCreateLine() {
    lineKeyRef.current += 1;
    const key = lineKeyRef.current;
    setCreateLines((previous) => [...previous, blankLine(key)]);
    if (createError) setCreateError(null);
  }

  function removeCreateLine(key) {
    if (createBusy) return;
    setCreateLines((previous) => (
      previous.length <= 1 ? previous : previous.filter((line) => line.key !== key)
    ));
    if (createError) setCreateError(null);
  }

  async function submitCreate(event) {
    event.preventDefault();
    if (createBusy) return;
    const validation = validateCreateLines(createLines, t);
    if (validation) {
      setCreateError(validation);
      return;
    }
    const needsValidation = validateCreateNeeds(createLines, selectedNeeds, t);
    if (needsValidation) {
      setCreateError(needsValidation);
      return;
    }
    setCreateBusy(true);
    setCreateError(null);
    const payload = {
      warehouse_id: warehouseId,
      source_document_no: createSource.trim() || null,
      lines: createLines.map((line) => ({
        ship_no: line.ship_no.trim(),
        pallet_no: line.pallet_no.trim() || null,
        material_spec: line.material_spec.trim() || null,
        requested_quantity: line.requested_quantity.trim(),
      })),
    };
    if (selectedNeeds.length > 0) {
      payload.daily_need_ids = selectedNeeds.map((need) => need.id);
    }
    try {
      const response = await api.post('/shipyard/prewarehouse/outbound-orders', payload);
      if (!response.ok) {
        const data = await readResponseData(response);
        const messages = messagesFromFailure(data);
        const field = fieldFromFailure(data);
        if (response.status === 409 || response.status === 422) {
          const reason = typeof data?.reason === 'string' ? data.reason : '';
          const reasonText = reason
            ? t(`shipyardPrewarehouse.outbound.create.errors.reasons.${reason}`, {
              defaultValue: '',
            })
            : '';
          const baseMessage = [reasonText, messages.join('；')]
            .filter(Boolean)
            .join('；') || t('shipyardPrewarehouse.outbound.create.errors.submitFailed');
          const needsRefresh = createNeedsOpen || createNeedsState.status !== 'idle';
          const hintKey = needsRefresh
            ? 'shipyardPrewarehouse.outbound.create.errors.needsRefreshedHint'
            : 'shipyardPrewarehouse.outbound.create.errors.listRefreshedHint';
          setCreateError({
            message: `${baseMessage}${t(hintKey)}`,
            field,
            lineIndex: lineIndexFromField(field),
          });
          setReloadTick((value) => value + 1);
          if (needsRefresh) {
            await loadCreateNeeds({ pruneSelection: true });
          }
          return;
        }
        setCreateError({
          message: messages.join('；') || t('shipyardPrewarehouse.outbound.create.errors.submitFailed'),
          field,
          lineIndex: lineIndexFromField(field),
        });
        return;
      }
      const created = await response.json();
      createNeedsSeqRef.current += 1;
      setCreateOpen(false);
      setCreateError(null);
      setCreateNeedsOpen(false);
      setCreateNeedsQuery('');
      setCreateNeedsState({ status: 'idle', items: [], error: false });
      setSelectedNeeds([]);
      setReloadTick((value) => value + 1);
      if (created?.order_id) openDetail(created.order_id);
    } catch {
      setCreateError({
        message: t('shipyardPrewarehouse.outbound.create.errors.submitFailed'),
        field: '',
        lineIndex: null,
      });
    } finally {
      setCreateBusy(false);
    }
  }

  const columns = [
    {
      key: 'order_id',
      label: t('shipyardPrewarehouse.outbound.list.columns.orderId'),
      render: (row) => <span className="mono">{textOrDash(row.order_id, t)}</span>,
    },
    {
      key: 'origin_type',
      label: t('shipyardPrewarehouse.outbound.list.columns.origin'),
      render: (row) => {
        const type = originTypeOf(row.origin_type);
        return (
          <span
            className="prewarehouse-outbound-origin"
            data-testid={`prewarehouse-outbound-origin-${row.order_id}`}
          >
            <span className={`prewarehouse-outbound-origin-badge is-${type.toLowerCase()}`}>
              {originTypeText(row.origin_type, t)}
            </span>
            {type === 'DAILY_DELIVERY' && (
              <span
                className="prewarehouse-outbound-origin-count"
                data-testid={`prewarehouse-outbound-origin-count-${row.order_id}`}
              >
                {t('shipyardPrewarehouse.outbound.originNeedCount', {
                  count: originNeedCountOf(row),
                })}
              </span>
            )}
          </span>
        );
      },
    },
    {
      key: 'source_document_no',
      label: t('shipyardPrewarehouse.outbound.list.columns.sourceDocumentNo'),
      render: (row) => textOrDash(row.source_document_no, t),
    },
    {
      key: 'status',
      label: t('shipyardPrewarehouse.outbound.list.columns.status'),
      render: (row) => (
        <span className="prewarehouse-outbound-status-cell">
          <StatusBadge status={row.status} t={t} />
          {row.withdrawn && (
            <span
              className="prewarehouse-outbound-withdrawn-badge"
              data-testid="prewarehouse-outbound-withdrawn-list-badge"
            >
              {t('shipyardPrewarehouse.outbound.withdraw.listBadge')}
            </span>
          )}
        </span>
      ),
    },
    {
      key: 'loading_status',
      label: t('shipyardPrewarehouse.outbound.list.columns.loadingStatus'),
      render: (row) => <LoadingStatusBadge status={loadingStatusOf(row)} t={t} />,
    },
    {
      key: 'logistics_status',
      label: t('shipyardPrewarehouse.outbound.list.columns.logisticsStatus'),
      render: (row) => <LogisticsStatusBadge status={row.logistics_status} t={t} />,
    },
    {
      key: 'requested_quantity_total',
      label: t('shipyardPrewarehouse.outbound.list.columns.requestedTotal'),
      mono: true,
      render: (row) => formatQuantity(row.requested_quantity_total),
    },
    {
      key: 'fulfilled_quantity_total',
      label: t('shipyardPrewarehouse.outbound.list.columns.fulfilledTotal'),
      mono: true,
      render: (row) => formatQuantity(row.fulfilled_quantity_total),
    },
    {
      key: 'remaining_quantity_total',
      label: t('shipyardPrewarehouse.outbound.list.columns.remainingTotal'),
      mono: true,
      render: (row) => formatQuantity(row.remaining_quantity_total),
    },
    {
      key: 'created_by_at',
      label: t('shipyardPrewarehouse.outbound.list.columns.createdByAt'),
      render: (row) => (
        <span className="prewarehouse-outbound-created">
          <span>{textOrDash(row.created_by, t)}</span>
          <span>{formatDateTime(row.created_at)}</span>
        </span>
      ),
    },
    {
      key: 'actions',
      label: t('shipyardPrewarehouse.outbound.list.columns.action'),
      render: (row) => (
        <button
          type="button"
          className="btn btn-sm"
          onClick={(event) => {
            event.stopPropagation();
            openDetail(row.order_id);
          }}
        >
          {t('shipyardPrewarehouse.outbound.list.viewDetail')}
        </button>
      ),
    },
  ];

  const page = Math.floor(offset / LIST_PAGE_SIZE) + 1;
  const pages = Math.max(1, Math.ceil(listState.total / LIST_PAGE_SIZE));
  const createNeedsKeyword = createNeedsQuery.trim().toLowerCase();
  const visibleCreateNeeds = createNeedsState.items.filter((item) => {
    if (!createNeedsKeyword) return true;
    return String(item.ship_no ?? '').toLowerCase().includes(createNeedsKeyword)
      || String(item.pallet_no ?? '').toLowerCase().includes(createNeedsKeyword);
  });
  const emptyMessage = listState.loading
    ? t('shipyardPrewarehouse.outbound.list.loading')
    : (statusFilter || originFilter
      ? t('shipyardPrewarehouse.outbound.list.emptyFiltered')
      : t('shipyardPrewarehouse.outbound.list.empty'));
  const visibleDetail = detailState;
  const actionDetail = (
    loadingAction
    && visibleDetail?.data
    && visibleDetail.orderId === loadingAction.orderId
  ) ? visibleDetail.data : null;
  const actionStillAvailable = Boolean(loadingAction && (
    loadingAction.kind === 'load'
      ? isLoadableOutbound(actionDetail)
      : logisticsStatusOf(actionDetail) === 'LOADED'
  ));
  const logisticsDef = logisticsAction
    ? LOGISTICS_ACTION_DEFS[logisticsAction.kind] || null
    : null;
  const logisticsActionDetail = (
    logisticsAction
    && visibleDetail?.data
    && visibleDetail.orderId === logisticsAction.orderId
  ) ? visibleDetail.data : null;
  const logisticsActionStillAvailable = Boolean(
    logisticsAction
    && logisticsDef
    && logisticsActionDetail
    && logisticsStatusOf(logisticsActionDetail) === logisticsDef.expectedStatus,
  );
  const dispatchDownloadIsFailure = (
    dispatchDownloadState.kind === 'error' || dispatchDownloadState.kind === 'conflict'
  );
  const withdrawDetail = (
    withdrawAction
    && visibleDetail?.data
    && visibleDetail.orderId === withdrawAction.orderId
  ) ? visibleDetail.data : null;
  const withdrawGroups = withdrawDetail
    ? withdrawObjectGroups(withdrawDetail.allocations)
    : [];
  const withdrawActionStillAvailable = Boolean(
    withdrawAction
    && withdrawDetail
    && !withdrawAction.terminal
    && !withdrawAccessDenied
    && canWrite
    && canWithdrawOutbound(withdrawDetail)
    && withdrawGroups.length > 0,
  );

  return (
    <div
      className="shipyard-page prewarehouse-page prewarehouse-outbound-page"
      data-testid="prewarehouse-outbound-page"
    >
      <PageHeader title={t('shipyardPrewarehouse.outbound.title')}>
        {canExport && (
          <PrewarehouseCsvExportButton
            exporting={exporting}
            onClick={exportOutboundOrders}
            testId="prewarehouse-outbound-export"
          />
        )}
        <button
          type="button"
          className="btn"
          onClick={() => setReloadTick((value) => value + 1)}
          disabled={listState.loading}
        >
          {listState.loading ? t('common.loading') : t('shipyardPrewarehouse.refresh')}
        </button>
        <button
          type="button"
          className="btn btn-primary"
          data-testid="prewarehouse-outbound-imports-toggle"
          aria-expanded={importOpen}
          onClick={() => setImportOpen((value) => !value)}
        >
          {t('shipyardPrewarehouse.outboundImport.open')}
        </button>
        <button
          type="button"
          className="btn"
          data-testid="prewarehouse-outbound-ocr-toggle"
          aria-expanded={ocrOpen}
          onClick={() => setOcrOpen((value) => !value)}
        >
          {t('shipyardPrewarehouse.outboundOcr.open')}
        </button>
      </PageHeader>

      <p
        className="shipyard-notice prewarehouse-outbound-import-hint"
        data-testid="prewarehouse-outbound-import-hint"
      >
        {t('shipyardPrewarehouse.outboundImport.mainHint')}
      </p>

      <PrewarehouseCsvExportFeedback
        state={exportState}
        testId="prewarehouse-outbound-export-feedback"
      />

      {importOpen && (
        <ShipyardPrewarehouseOutboundImports
          warehouseId={warehouseId}
          canWrite={canWrite}
          onClose={() => setImportOpen(false)}
          onOpenOrder={openDetail}
          onConfirmed={(orderId) => {
            setReloadTick((value) => value + 1);
            if (orderId) openDetail(orderId);
          }}
        />
      )}

      {ocrOpen && (
        <ShipyardPrewarehouseOutboundOcrWorkbench
          warehouseId={warehouseId}
          canWrite={canWrite}
          onClose={() => setOcrOpen(false)}
          onConfirmed={(orderId) => {
            setReloadTick((value) => value + 1);
            if (orderId) openDetail(orderId);
          }}
          onOpenOrder={openDetail}
        />
      )}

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

      <section className="settings-section">
        <div className="shipyard-section-heading">
          <div>
            <h3>{t('shipyardPrewarehouse.outbound.list.title')}</h3>
            <p className="settings-note">
              {t('shipyardPrewarehouse.outbound.list.note')}
            </p>
          </div>
        </div>

        <div className="prewarehouse-outbound-filter">
          <label htmlFor="prewarehouse-outbound-status-filter">
            <span>{t('shipyardPrewarehouse.outbound.filters.status')}</span>
            <select
              id="prewarehouse-outbound-status-filter"
              className="form-select"
              value={statusFilter}
              onChange={(event) => {
                setStatusFilter(event.target.value);
                setOffset(0);
              }}
            >
              <option value="">{t('shipyardPrewarehouse.outbound.filters.all')}</option>
              {ORDER_STATUSES.map((status) => (
                <option key={status} value={status}>
                  {orderStatusText(status, t)}
                </option>
              ))}
            </select>
          </label>
          <label htmlFor="prewarehouse-outbound-origin-filter">
            <span>{t('shipyardPrewarehouse.outbound.filters.origin')}</span>
            <select
              id="prewarehouse-outbound-origin-filter"
              className="form-select"
              value={originFilter}
              onChange={(event) => {
                setOriginFilter(event.target.value);
                setOffset(0);
              }}
            >
              <option value="">{t('shipyardPrewarehouse.outbound.filters.allOrigins')}</option>
              {OUTBOUND_ORIGIN_TYPES.map((origin) => (
                <option key={origin} value={origin}>
                  {originTypeText(origin, t)}
                </option>
              ))}
            </select>
          </label>
        </div>

        {!listState.error && (
          <div className="prewarehouse-outbound-list">
            <DataTable
              columns={columns}
              data={listState.orders}
              rowKey="order_id"
              onRowClick={(row) => openDetail(row.order_id)}
              emptyMessage={emptyMessage}
              pagination={listState.total > 0
                ? { page, pages, total: listState.total }
                : null}
              onPageChange={(nextPage) => setOffset((nextPage - 1) * LIST_PAGE_SIZE)}
              exportable={false}
            />
          </div>
        )}

        {canWrite && (
          <div className="prewarehouse-outbound-manual" data-testid="prewarehouse-outbound-manual">
            <p className="settings-note">
              {t('shipyardPrewarehouse.outboundImport.manualNote')}
            </p>
            <button
              type="button"
              className="btn btn-sm"
              data-testid="prewarehouse-outbound-create-button"
              onClick={openCreate}
            >
              {t('shipyardPrewarehouse.outbound.create.button')}
            </button>
          </div>
        )}
      </section>

      {visibleDetail && (
        <Modal
          title={t('shipyardPrewarehouse.outbound.detail.title')}
          onClose={closeDetail}
          size="wide"
          footer={(
            <button type="button" className="btn" onClick={closeDetail}>
              {t('common.close')}
            </button>
          )}
        >
          <div data-testid="prewarehouse-outbound-detail">
            {dispatchDownloadState.kind !== 'idle' && (
              <div
                className={`shipyard-notice${dispatchDownloadState.kind === 'success'
                  ? ' shipyard-notice-success'
                  : dispatchDownloadIsFailure
                    ? ' shipyard-notice-error'
                    : ''}`}
                role={dispatchDownloadIsFailure ? 'alert' : 'status'}
                data-testid="prewarehouse-outbound-dispatch-feedback"
              >
                <span>{dispatchDownloadState.message}</span>
                {dispatchDownloadState.kind === 'error' && !dispatchDownloadState.busy && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    data-testid="prewarehouse-outbound-dispatch-retry"
                    onClick={downloadDispatchNote}
                  >
                    {t('shipyardPrewarehouse.outbound.detail.dispatchNote.retry')}
                  </button>
                )}
              </div>
            )}
            {visibleDetail.loading && (
              <div className="prewarehouse-empty" role="status">
                {t('shipyardPrewarehouse.outbound.detail.loading')}
              </div>
            )}
            {visibleDetail.error && (
              <div className="prewarehouse-empty prewarehouse-detail-error" role="alert">
                <span>{visibleDetail.error}</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => openDetail(visibleDetail.orderId)}
                >
                  {t('common.retry')}
                </button>
              </div>
            )}
            {visibleDetail.data && (
              <OutboundDetailContent
                detail={visibleDetail.data}
                candidateState={candidateState}
                canWrite={canWrite && !withdrawAccessDenied}
                onDownloadDispatchNote={downloadDispatchNote}
                dispatchDownloadBusy={dispatchDownloadState.busy}
                onShowCandidates={(lineId) => {
                  if (lineId) loadCandidates(visibleDetail.orderId, lineId);
                }}
                onOpenLoad={() => openLoadingAction('load')}
                onOpenUnload={() => openLoadingAction('unload')}
                onOpenLogistics={openLogisticsAction}
                onOpenWithdraw={openWithdrawAction}
                t={t}
              />
            )}
          </div>
        </Modal>
      )}

      {withdrawAction && withdrawDetail && (
        <Modal
          title={t('shipyardPrewarehouse.outbound.withdraw.dialogTitle')}
          onClose={closeWithdrawActionDialog}
          disableClose={withdrawAction.busy}
          size="wide"
          footer={(
            <>
              <button
                type="button"
                className="btn"
                onClick={closeWithdrawActionDialog}
                disabled={withdrawAction.busy}
              >
                {t('common.cancel')}
              </button>
              {withdrawActionStillAvailable && (
                <button
                  type="submit"
                  form="prewarehouse-outbound-withdraw-form"
                  className="btn btn-primary"
                  data-testid="prewarehouse-outbound-withdraw-submit"
                  disabled={withdrawAction.busy}
                >
                  {withdrawAction.busy
                    ? t('shipyardPrewarehouse.outbound.withdraw.submitting')
                    : t('shipyardPrewarehouse.outbound.withdraw.submit')}
                </button>
              )}
            </>
          )}
        >
          <form
            id="prewarehouse-outbound-withdraw-form"
            className="prewarehouse-outbound-action-form"
            onSubmit={submitWithdrawAction}
          >
            <p className="settings-note" data-testid="prewarehouse-outbound-withdraw-target">
              {t('shipyardPrewarehouse.outbound.withdraw.orderLabel', {
                orderId: withdrawAction.orderId,
              })}
              {' · '}
              {t('shipyardPrewarehouse.outbound.withdraw.sourceLabel', {
                source: textOrDash(withdrawDetail.source_document_no, t),
              })}
            </p>
            <p
              className="prewarehouse-outbound-action-note"
              data-testid="prewarehouse-outbound-withdraw-note"
            >
              {t('shipyardPrewarehouse.outbound.withdraw.wholeOrderNote')}
            </p>
            {withdrawAction.error && (
              <div
                className="shipyard-notice shipyard-notice-error"
                role="alert"
                data-testid="prewarehouse-outbound-withdraw-error"
              >
                <span>{withdrawAction.error}</span>
              </div>
            )}
            {withdrawAction.error
              && !withdrawAction.busy
              && !withdrawActionStillAvailable
              && !withdrawAccessDenied && (
              <p
                className="settings-note"
                role="status"
                data-testid="prewarehouse-outbound-withdraw-stale"
              >
                {t('shipyardPrewarehouse.outbound.withdraw.stale')}
              </p>
            )}
            <section data-testid="prewarehouse-outbound-withdraw-summary">
              <h4>{t('shipyardPrewarehouse.outbound.withdraw.summaryTitle')}</h4>
              <div className="prewarehouse-detail-grid">
                <DetailField
                  label={t('shipyardPrewarehouse.outbound.detail.fields.orderId')}
                  value={textOrDash(withdrawAction.orderId, t)}
                  mono
                />
                <DetailField
                  label={t('shipyardPrewarehouse.outbound.detail.fields.sourceDocumentNo')}
                  value={textOrDash(withdrawDetail.source_document_no, t)}
                  mono
                />
                <DetailField
                  label={t('shipyardPrewarehouse.outbound.detail.fields.originType')}
                  value={originTypeText(withdrawDetail.origin_type, t)}
                />
              </div>
              {withdrawGroups.map((group, index) => {
                const first = group.allocations[0] || {};
                const targetDraft = Object.hasOwn(withdrawAction.targets, group.object_id)
                  ? withdrawAction.targets[group.object_id]
                  : withdrawDefaultTarget(group);
                const targetError = withdrawAction.targetErrors?.[group.object_id];
                const targetHint = group.source_locations.length === 1
                  ? t('shipyardPrewarehouse.outbound.withdraw.targetPrefillHint')
                  : t('shipyardPrewarehouse.outbound.withdraw.targetRequiredHint');
                const inputId = `prewarehouse-outbound-withdraw-target-${index}`;
                return (
                  <article
                    key={group.object_id}
                    className="prewarehouse-outbound-withdraw-object"
                    data-testid="prewarehouse-outbound-withdraw-object"
                    data-object-id={group.object_id}
                  >
                    <div className="prewarehouse-outbound-confirmation-head">
                      <strong>
                        {t('shipyardPrewarehouse.outbound.withdraw.objectHeading', {
                          index: index + 1,
                        })}
                      </strong>
                    </div>
                    <div className="prewarehouse-detail-grid">
                      <DetailField
                        label={t('shipyardPrewarehouse.outbound.withdraw.columns.objectType')}
                        value={objectTypeText(first.object_type, t)}
                      />
                      <DetailField
                        label={t('shipyardPrewarehouse.outbound.withdraw.columns.object')}
                        value={objectIdentityText(first, t)}
                      />
                      <DetailField
                        label={t('shipyardPrewarehouse.outbound.withdraw.columns.sourceLocations')}
                        value={locationsText(group.source_locations, t)}
                      />
                    </div>
                    <div className="data-table-wrapper">
                      <table
                        className="data-table prewarehouse-outbound-allocation-table"
                        data-testid="prewarehouse-outbound-withdraw-specs"
                      >
                        <thead>
                          <tr>
                            <th>{t('shipyardPrewarehouse.outbound.withdraw.columns.materialSpec')}</th>
                            <th>{t('shipyardPrewarehouse.outbound.withdraw.columns.quantity')}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {group.allocations.map((allocationItem, allocationIndex) => (
                            <tr
                              key={allocationItem.allocation_id || `${group.object_id}:${allocationIndex}`}
                            >
                              <td>{materialSpecText(allocationItem.material_spec, t)}</td>
                              <td className="mono prewarehouse-num">
                                {formatQuantity(allocationItem.quantity)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <div className="form-group">
                      <label htmlFor={inputId}>
                        {t('shipyardPrewarehouse.outbound.withdraw.targetLocation')}
                      </label>
                      <input
                        id={inputId}
                        className="form-input"
                        type="text"
                        value={targetDraft}
                        disabled={withdrawAction.busy || withdrawAccessDenied}
                        aria-invalid={targetError ? 'true' : undefined}
                        placeholder={t('shipyardPrewarehouse.outbound.withdraw.targetLocationPlaceholder')}
                        onChange={(event) => updateWithdrawTarget(
                          group.object_id,
                          event.target.value,
                        )}
                      />
                      <span
                        className="settings-note"
                        data-testid={`prewarehouse-outbound-withdraw-target-hint-${index}`}
                      >
                        {targetHint}
                      </span>
                      <span
                        className="settings-note"
                        data-testid={`prewarehouse-outbound-withdraw-target-count-${index}`}
                      >
                        {t('shipyardPrewarehouse.outbound.withdraw.charCount', {
                          count: targetDraft.length,
                          max: 255,
                        })}
                      </span>
                      {targetError && (
                        <span
                          className="settings-note prewarehouse-outbound-withdraw-object-error"
                          role="alert"
                          data-testid={`prewarehouse-outbound-withdraw-target-error-${group.object_id}`}
                        >
                          {targetError}
                        </span>
                      )}
                    </div>
                  </article>
                );
              })}
            </section>
            <div className="form-group">
              <label htmlFor="prewarehouse-outbound-withdraw-reason">
                {t('shipyardPrewarehouse.outbound.withdraw.reasonLabel')}
              </label>
              <textarea
                id="prewarehouse-outbound-withdraw-reason"
                className="form-input"
                rows={3}
                value={withdrawAction.reason}
                disabled={withdrawAction.busy || withdrawAccessDenied}
                aria-invalid={withdrawAction.error ? 'true' : undefined}
                placeholder={t('shipyardPrewarehouse.outbound.withdraw.reasonPlaceholder')}
                onChange={(event) => updateWithdrawReason(event.target.value)}
              />
              <span
                className="settings-note"
                data-testid="prewarehouse-outbound-withdraw-reason-count"
              >
                {t('shipyardPrewarehouse.outbound.withdraw.charCount', {
                  count: withdrawAction.reason.length,
                  max: 500,
                })}
              </span>
            </div>
          </form>
        </Modal>
      )}

      {loadingAction && (
        <Modal
          title={t(loadingAction.kind === 'load'
            ? 'shipyardPrewarehouse.outbound.loadDialog.title'
            : 'shipyardPrewarehouse.outbound.unloadDialog.title')}
          onClose={closeLoadingActionDialog}
          disableClose={loadingAction.busy}
          footer={(
            <>
              <button
                type="button"
                className="btn"
                onClick={closeLoadingActionDialog}
                disabled={loadingAction.busy}
              >
                {t('common.cancel')}
              </button>
              {actionStillAvailable && (
                <button
                  type="submit"
                  form="prewarehouse-outbound-loading-action-form"
                  className="btn btn-primary"
                  data-testid="prewarehouse-outbound-loading-action-submit"
                  disabled={loadingAction.busy}
                >
                  {loadingAction.busy
                    ? t(loadingAction.kind === 'load'
                      ? 'shipyardPrewarehouse.outbound.loadDialog.submitting'
                      : 'shipyardPrewarehouse.outbound.unloadDialog.submitting')
                    : t(loadingAction.kind === 'load'
                      ? 'shipyardPrewarehouse.outbound.loadDialog.submit'
                      : 'shipyardPrewarehouse.outbound.unloadDialog.submit')}
                </button>
              )}
            </>
          )}
        >
          <form
            id="prewarehouse-outbound-loading-action-form"
            className="prewarehouse-outbound-action-form"
            onSubmit={loadingAction.kind === 'load' ? submitLoadingAction : submitUnloadAction}
          >
            <p className="settings-note">
              {t(loadingAction.kind === 'load'
                ? 'shipyardPrewarehouse.outbound.loadDialog.target'
                : 'shipyardPrewarehouse.outbound.unloadDialog.target', {
                orderId: loadingAction.orderId,
              })}
            </p>
            <p className="prewarehouse-outbound-action-note">
              {t(loadingAction.kind === 'load'
                ? 'shipyardPrewarehouse.outbound.loadDialog.note'
                : 'shipyardPrewarehouse.outbound.unloadDialog.note')}
            </p>
            {loadingAction.error && (
              <div
                className="shipyard-notice shipyard-notice-error"
                role="alert"
                data-testid="prewarehouse-outbound-loading-action-error"
              >
                <span>{loadingAction.error}</span>
              </div>
            )}
            {loadingAction.kind === 'load'
              && loadingAction.payloadLocked
              && actionStillAvailable && (
              <p
                className="settings-note"
                role="status"
                data-testid="prewarehouse-outbound-loading-retry-lock"
              >
                {t('shipyardPrewarehouse.outbound.loadDialog.retryLock')}
              </p>
            )}
            {loadingAction.error && !actionStillAvailable && (
              <p
                className="settings-note"
                role="status"
                data-testid="prewarehouse-outbound-loading-state-changed"
              >
                {t('shipyardPrewarehouse.outbound.loadingInfo.stale')}
              </p>
            )}
            <div className="form-group">
              <label htmlFor="prewarehouse-outbound-loading-action-input">
                {t(loadingAction.kind === 'load'
                  ? 'shipyardPrewarehouse.outbound.loadDialog.notesLabel'
                  : 'shipyardPrewarehouse.outbound.unloadDialog.reasonLabel')}
              </label>
              <textarea
                id="prewarehouse-outbound-loading-action-input"
                className="form-input prewarehouse-outbound-action-input"
                rows={3}
                maxLength={500}
                value={loadingAction.value}
                disabled={loadingAction.busy || loadingAction.payloadLocked}
                aria-invalid={loadingAction.error ? 'true' : undefined}
                placeholder={t(loadingAction.kind === 'load'
                  ? 'shipyardPrewarehouse.outbound.loadDialog.notesPlaceholder'
                  : 'shipyardPrewarehouse.outbound.unloadDialog.reasonPlaceholder')}
                onChange={(event) => updateLoadingActionValue(event.target.value)}
              />
              <span
                className="settings-note"
                data-testid="prewarehouse-outbound-loading-action-count"
              >
                {t('shipyardPrewarehouse.outbound.actionCharCount', {
                  count: loadingAction.value.length,
                  max: 500,
                })}
              </span>
            </div>
          </form>
        </Modal>
      )}

      {logisticsAction && logisticsDef && (
        <Modal
          title={t(`shipyardPrewarehouse.outbound.logisticsDialog.${logisticsAction.kind}.title`)}
          onClose={closeLogisticsActionDialog}
          disableClose={logisticsAction.busy}
          footer={(
            <>
              <button
                type="button"
                className="btn"
                onClick={closeLogisticsActionDialog}
                disabled={logisticsAction.busy}
              >
                {t('common.cancel')}
              </button>
              {logisticsActionStillAvailable && (
                <button
                  type="submit"
                  form="prewarehouse-outbound-logistics-action-form"
                  className="btn btn-primary"
                  data-testid="prewarehouse-outbound-logistics-action-submit"
                  disabled={logisticsAction.busy}
                >
                  {logisticsAction.busy
                    ? t(`shipyardPrewarehouse.outbound.logisticsDialog.${logisticsAction.kind}.submitting`)
                    : t(`shipyardPrewarehouse.outbound.logisticsDialog.${logisticsAction.kind}.action`)}
                </button>
              )}
            </>
          )}
        >
          <form
            id="prewarehouse-outbound-logistics-action-form"
            className="prewarehouse-outbound-action-form"
            onSubmit={submitLogisticsAction}
          >
            <p className="settings-note">
              {t('shipyardPrewarehouse.outbound.logisticsDialog.target', {
                orderId: logisticsAction.orderId,
              })}
            </p>
            <p className="prewarehouse-outbound-action-note">
              {t(`shipyardPrewarehouse.outbound.logisticsDialog.${logisticsAction.kind}.note`)}
            </p>
            {logisticsAction.error && (
              <div
                className="shipyard-notice shipyard-notice-error"
                role="alert"
                data-testid="prewarehouse-outbound-logistics-action-error"
              >
                <span>{logisticsAction.error}</span>
              </div>
            )}
            {logisticsDef.mode === 'create'
              && logisticsAction.payloadLocked
              && logisticsActionStillAvailable && (
              <p
                className="settings-note"
                role="status"
                data-testid="prewarehouse-outbound-logistics-retry-lock"
              >
                {t('shipyardPrewarehouse.outbound.logisticsDialog.retryLock')}
              </p>
            )}
            {logisticsAction.error && !logisticsActionStillAvailable && (
              <p
                className="settings-note"
                role="status"
                data-testid="prewarehouse-outbound-logistics-state-changed"
              >
                {t('shipyardPrewarehouse.outbound.logisticsDialog.stale')}
              </p>
            )}
            {logisticsDef.mode === 'create' && logisticsDef.needsCounterparty && (
              <div className="form-group">
                <label htmlFor="prewarehouse-outbound-logistics-counterparty">
                  {t(`shipyardPrewarehouse.outbound.logisticsDialog.${logisticsAction.kind}.counterpartyLabel`)}
                </label>
                <input
                  id="prewarehouse-outbound-logistics-counterparty"
                  className="form-input"
                  type="text"
                  maxLength={100}
                  value={logisticsAction.counterparty}
                  disabled={
                    logisticsAction.busy
                    || logisticsAction.payloadLocked
                    || !logisticsActionStillAvailable
                  }
                  aria-invalid={logisticsAction.error ? 'true' : undefined}
                  placeholder={t(`shipyardPrewarehouse.outbound.logisticsDialog.${logisticsAction.kind}.counterpartyPlaceholder`)}
                  onChange={(event) => updateLogisticsActionField(
                    'counterparty',
                    event.target.value,
                  )}
                />
                <span
                  className="settings-note"
                  data-testid="prewarehouse-outbound-logistics-counterparty-count"
                >
                  {t('shipyardPrewarehouse.outbound.actionCharCount', {
                    count: logisticsAction.counterparty.length,
                    max: 100,
                  })}
                </span>
              </div>
            )}
            {logisticsDef.mode === 'create' ? (
              <div className="form-group">
                <label htmlFor="prewarehouse-outbound-logistics-notes">
                  {t('shipyardPrewarehouse.outbound.logisticsDialog.notesLabel')}
                </label>
                <textarea
                  id="prewarehouse-outbound-logistics-notes"
                  className="form-input prewarehouse-outbound-action-input"
                  rows={3}
                  maxLength={500}
                  value={logisticsAction.notes}
                  disabled={
                    logisticsAction.busy
                    || logisticsAction.payloadLocked
                    || !logisticsActionStillAvailable
                  }
                  aria-invalid={logisticsAction.error ? 'true' : undefined}
                  placeholder={t(`shipyardPrewarehouse.outbound.logisticsDialog.${logisticsAction.kind}.notesPlaceholder`)}
                  onChange={(event) => updateLogisticsActionField('notes', event.target.value)}
                />
                <span
                  className="settings-note"
                  data-testid="prewarehouse-outbound-logistics-notes-count"
                >
                  {t('shipyardPrewarehouse.outbound.actionCharCount', {
                    count: logisticsAction.notes.length,
                    max: 500,
                  })}
                </span>
              </div>
            ) : (
              <div className="form-group">
                <label htmlFor="prewarehouse-outbound-logistics-reason">
                  {t('shipyardPrewarehouse.outbound.logisticsDialog.reasonLabel')}
                </label>
                <textarea
                  id="prewarehouse-outbound-logistics-reason"
                  className="form-input prewarehouse-outbound-action-input"
                  rows={3}
                  maxLength={500}
                  value={logisticsAction.reason}
                  disabled={logisticsAction.busy || !logisticsActionStillAvailable}
                  aria-invalid={logisticsAction.error ? 'true' : undefined}
                  placeholder={t('shipyardPrewarehouse.outbound.logisticsDialog.reasonPlaceholder')}
                  onChange={(event) => updateLogisticsActionField('reason', event.target.value)}
                />
                <span
                  className="settings-note"
                  data-testid="prewarehouse-outbound-logistics-reason-count"
                >
                  {t('shipyardPrewarehouse.outbound.actionCharCount', {
                    count: logisticsAction.reason.length,
                    max: 500,
                  })}
                </span>
              </div>
            )}
          </form>
        </Modal>
      )}

      {createOpen && (
        <Modal
          title={t('shipyardPrewarehouse.outbound.create.title')}
          onClose={closeCreate}
          disableClose={createBusy}
          size="wide"
          footer={(
            <>
              <button
                type="button"
                className="btn"
                onClick={closeCreate}
                disabled={createBusy}
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                form="prewarehouse-outbound-create-form"
                className="btn btn-primary"
                disabled={createBusy}
              >
                {createBusy
                  ? t('shipyardPrewarehouse.outbound.create.submitting')
                  : t('shipyardPrewarehouse.outbound.create.submit')}
              </button>
            </>
          )}
        >
          <form
            id="prewarehouse-outbound-create-form"
            className="prewarehouse-outbound-create-form"
            onSubmit={submitCreate}
          >
            <p className="settings-note">
              {t('shipyardPrewarehouse.outbound.create.note')}
            </p>
            {createError && (
              <div
                className="shipyard-notice shipyard-notice-error"
                role="alert"
                data-testid="prewarehouse-outbound-create-error"
              >
                <span>{createError.message}</span>
                {createError.field && (
                  <span className="prewarehouse-outbound-error-field">
                    {t('shipyardPrewarehouse.outbound.create.errors.field', {
                      field: createError.field,
                    })}
                  </span>
                )}
              </div>
            )}
            <div className="form-group">
              <label htmlFor="prewarehouse-outbound-source-document">
                {t('shipyardPrewarehouse.outbound.create.sourceDocumentNo')}
              </label>
              <input
                id="prewarehouse-outbound-source-document"
                className="form-input"
                value={createSource}
                disabled={createBusy}
                onChange={(event) => {
                  setCreateSource(event.target.value);
                  if (createError) setCreateError(null);
                }}
              />
            </div>
            <fieldset
              className="prewarehouse-outbound-create-needs"
              data-testid="prewarehouse-outbound-create-needs"
            >
              <legend>{t('shipyardPrewarehouse.outbound.create.needs.title')}</legend>
              <p className="settings-note">
                {t('shipyardPrewarehouse.outbound.create.needs.hint')}
              </p>
              <div className="prewarehouse-outbound-create-needs-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  data-testid="prewarehouse-outbound-create-needs-toggle"
                  aria-expanded={createNeedsOpen}
                  disabled={createBusy}
                  onClick={toggleCreateNeedsPicker}
                >
                  {createNeedsOpen
                    ? t('shipyardPrewarehouse.outbound.create.needs.toggleClose')
                    : t('shipyardPrewarehouse.outbound.create.needs.toggleOpen')}
                </button>
              </div>
              {selectedNeeds.length > 0 ? (
                <div data-testid="prewarehouse-outbound-create-selected-needs">
                  <strong>
                    {t('shipyardPrewarehouse.outbound.create.needs.selectedTitle', {
                      count: selectedNeeds.length,
                    })}
                  </strong>
                  <ul className="prewarehouse-outbound-selected-needs">
                    {selectedNeeds.map((need) => (
                      <li key={need.id} data-testid={`prewarehouse-outbound-selected-need-${need.id}`}>
                        <span className="mono">{needPairText(need, t)}</span>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={createBusy}
                          aria-label={t('shipyardPrewarehouse.outbound.create.needs.remove', {
                            shipNo: textOrDash(need.ship_no, t),
                            palletNo: textOrDash(need.pallet_no, t),
                          })}
                          onClick={() => removeCreateNeed(need.id)}
                        >
                          {t('shipyardPrewarehouse.outbound.create.needs.removeShort')}
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                <p
                  className="settings-note"
                  data-testid="prewarehouse-outbound-create-selected-empty"
                >
                  {t('shipyardPrewarehouse.outbound.create.needs.selectedEmpty')}
                </p>
              )}
              {createNeedsOpen && (
                <div
                  className="prewarehouse-outbound-need-picker"
                  data-testid="prewarehouse-outbound-create-needs-panel"
                >
                  <label htmlFor="prewarehouse-outbound-needs-search">
                    <span>{t('shipyardPrewarehouse.outbound.create.needs.searchLabel')}</span>
                    <input
                      id="prewarehouse-outbound-needs-search"
                      className="form-input"
                      value={createNeedsQuery}
                      disabled={createBusy}
                      placeholder={t('shipyardPrewarehouse.outbound.create.needs.searchPlaceholder')}
                      onChange={(event) => setCreateNeedsQuery(event.target.value)}
                    />
                  </label>
                  {createNeedsState.status === 'loading' && (
                    <p
                      className="settings-note"
                      role="status"
                      data-testid="prewarehouse-outbound-create-needs-loading"
                    >
                      {t('shipyardPrewarehouse.outbound.create.needs.loading')}
                    </p>
                  )}
                  {createNeedsState.status === 'error' && (
                    <div
                      className="shipyard-notice shipyard-notice-error"
                      role="alert"
                      data-testid="prewarehouse-outbound-create-needs-error"
                    >
                      <span>{t('shipyardPrewarehouse.outbound.create.needs.loadError')}</span>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => loadCreateNeeds()}
                      >
                        {t('shipyardPrewarehouse.outbound.create.needs.retry')}
                      </button>
                    </div>
                  )}
                  {createNeedsState.status === 'success' && visibleCreateNeeds.length === 0 && (
                    <p
                      className="shipyard-notice daily-need-empty"
                      data-testid="prewarehouse-outbound-create-needs-empty"
                    >
                      {createNeedsKeyword
                        ? t('shipyardPrewarehouse.outbound.create.needs.emptyFiltered')
                        : t('shipyardPrewarehouse.outbound.create.needs.empty')}
                    </p>
                  )}
                  {createNeedsState.status === 'success' && visibleCreateNeeds.length > 0 && (
                    <ul
                      className="prewarehouse-outbound-need-candidates"
                      data-testid="prewarehouse-outbound-create-needs-candidates"
                    >
                      {visibleCreateNeeds.map((need) => (
                        <li key={need.id}>
                          <label>
                            <input
                              type="checkbox"
                              checked={selectedNeeds.some((item) => item.id === need.id)}
                              disabled={createBusy}
                              aria-label={t('shipyardPrewarehouse.outbound.create.needs.select', {
                                shipNo: textOrDash(need.ship_no, t),
                                palletNo: textOrDash(need.pallet_no, t),
                              })}
                              data-testid={`prewarehouse-outbound-create-need-${need.id}`}
                              onChange={() => toggleCreateNeed(need)}
                            />
                            <span className="mono">{needPairText(need, t)}</span>
                          </label>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </fieldset>
            <div className="prewarehouse-outbound-create-lines">
              {createLines.map((line, index) => {
                const invalid = createError?.lineIndex === index;
                return (
                  <fieldset
                    key={line.key}
                    className={`prewarehouse-outbound-create-line${invalid ? ' is-invalid' : ''}`}
                    data-testid="prewarehouse-outbound-create-line"
                    aria-invalid={invalid ? 'true' : undefined}
                  >
                    <legend className="prewarehouse-outbound-create-line-head">
                      <span>
                        {t('shipyardPrewarehouse.outbound.create.lineTitle', {
                          index: index + 1,
                        })}
                      </span>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={createBusy || createLines.length <= 1}
                        onClick={() => removeCreateLine(line.key)}
                      >
                        {t('shipyardPrewarehouse.outbound.create.removeLine', {
                          index: index + 1,
                        })}
                      </button>
                    </legend>
                    <div className="prewarehouse-outbound-create-line-grid">
                      <label htmlFor={`prewarehouse-outbound-ship-${line.key}`}>
                        <span>{t('shipyardPrewarehouse.outbound.create.shipNo')}</span>
                        <input
                          id={`prewarehouse-outbound-ship-${line.key}`}
                          className="form-input"
                          value={line.ship_no}
                          disabled={createBusy}
                          aria-invalid={invalid && createError?.field?.endsWith('.ship_no') ? 'true' : undefined}
                          onChange={(event) => updateCreateLine(line.key, 'ship_no', event.target.value)}
                        />
                      </label>
                      <label htmlFor={`prewarehouse-outbound-pallet-${line.key}`}>
                        <span>{t('shipyardPrewarehouse.outbound.create.palletNo')}</span>
                        <input
                          id={`prewarehouse-outbound-pallet-${line.key}`}
                          className="form-input"
                          value={line.pallet_no}
                          disabled={createBusy}
                          onChange={(event) => updateCreateLine(line.key, 'pallet_no', event.target.value)}
                        />
                      </label>
                      <label htmlFor={`prewarehouse-outbound-spec-${line.key}`}>
                        <span>{t('shipyardPrewarehouse.outbound.create.materialSpec')}</span>
                        <input
                          id={`prewarehouse-outbound-spec-${line.key}`}
                          className="form-input"
                          value={line.material_spec}
                          disabled={createBusy}
                          onChange={(event) => updateCreateLine(line.key, 'material_spec', event.target.value)}
                        />
                      </label>
                      <label htmlFor={`prewarehouse-outbound-quantity-${line.key}`}>
                        <span>{t('shipyardPrewarehouse.outbound.create.requestedQuantity')}</span>
                        <input
                          id={`prewarehouse-outbound-quantity-${line.key}`}
                          className="form-input"
                          inputMode="decimal"
                          value={line.requested_quantity}
                          disabled={createBusy}
                          aria-invalid={invalid && createError?.field?.endsWith('.requested_quantity') ? 'true' : undefined}
                          onChange={(event) => updateCreateLine(line.key, 'requested_quantity', event.target.value)}
                        />
                        <span className="settings-note">
                          {t('shipyardPrewarehouse.outbound.create.requestedHint')}
                        </span>
                      </label>
                    </div>
                  </fieldset>
                );
              })}
            </div>
            <button
              type="button"
              className="btn"
              data-testid="prewarehouse-outbound-add-line"
              disabled={createBusy}
              onClick={addCreateLine}
            >
              {t('shipyardPrewarehouse.outbound.create.addLine')}
            </button>
          </form>
        </Modal>
      )}
    </div>
  );
}

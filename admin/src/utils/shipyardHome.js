import { api } from '../api.js';

const PREWAREHOUSE = '/shipyard/prewarehouse';
const PAGE_LIMIT = 200;

export const HOME_STOCK_PATH = `${PREWAREHOUSE}/in-stock-objects`;
export const HOME_DRAWING_NOTES_PATH = `${PREWAREHOUSE}/drawing-counting/delivery-notes`;
export const HOME_INBOUND_EXCEPTIONS_PATH = `${PREWAREHOUSE}/inbound-exceptions`;
export const HOME_OUTBOUND_ORDERS_PATH = `${PREWAREHOUSE}/outbound-orders`;
export const HOME_DAILY_NEEDS_SUMMARY_PATH = `${PREWAREHOUSE}/daily-needs/summary`;

export const HOME_DAILY_NEED_APPLICATION_STATUSES = [
  'DRAFT',
  'PENDING',
  'APPROVED',
  'REJECTED',
];

export const HOME_DAILY_NEED_PROGRESS_STATUSES = [
  'UNLINKED',
  'PENDING',
  'PARTIAL',
  'COMPLETED_NOT_LOADED',
  'COMPLETED_LOADED',
  'COMPLETED_SHIPPED',
  'COMPLETED_HANDED_OVER',
  'COMPLETED_SIGNED',
];

export const HOME_EXCEPTION_TYPES = [
  'NOT_ARRIVED',
  'SHORT',
  'OVER',
  'UNEXPECTED',
];

export const HOME_OUTBOUND_STATUSES = ['PENDING', 'PARTIAL', 'COMPLETED'];

export const HOME_OUTBOUND_LOGISTICS_STATUSES = [
  'NOT_LOADED',
  'LOADED',
  'SHIPPED',
  'HANDED_OVER',
  'SIGNED',
];

function abortError() {
  if (typeof DOMException === 'function') {
    return new DOMException('The request was aborted.', 'AbortError');
  }
  const error = new Error('The request was aborted.');
  error.name = 'AbortError';
  return error;
}

function ensureActive(signal) {
  if (signal?.aborted) throw abortError();
}

function requestOptions(signal) {
  return { signal, cache: 'no-store' };
}

function countFromTotal(value) {
  const total = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(total) || total < 0) {
    throw new Error('The response total is invalid.');
  }
  return total;
}

function readDailyNeedBucket(source, statuses, label) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new Error(`The daily-needs ${label} summary is missing.`);
  }
  return Object.fromEntries(statuses.map((status) => {
    const value = source[status];
    if (!Number.isInteger(value) || value < 0) {
      throw new Error(`The daily-needs ${label} count for ${status} is invalid.`);
    }
    return [status, value];
  }));
}

// B202 exposes the only authoritative daily-needs counts. The home page never
// derives them from the detail list: every field must be a non-negative
// integer, and both documented sums must match before any number is shown.
export async function loadDailyNeedsSummary({ warehouseId, signal }) {
  const params = new URLSearchParams({
    warehouse_id: String(warehouseId),
  });
  ensureActive(signal);
  const response = await api.get(
    `${HOME_DAILY_NEEDS_SUMMARY_PATH}?${params.toString()}`,
    requestOptions(signal),
  );
  ensureActive(signal);
  if (!response?.ok) throw new Error('The daily-needs summary request failed.');
  const payload = await response.json();
  ensureActive(signal);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('The daily-needs summary response is invalid.');
  }
  if (!Number.isInteger(payload.warehouse_id)
    || payload.warehouse_id !== Number(warehouseId)) {
    throw new Error('The daily-needs summary belongs to another warehouse.');
  }
  if (!Number.isInteger(payload.total) || payload.total < 0) {
    throw new Error('The daily-needs summary total is invalid.');
  }

  const applicationStatus = readDailyNeedBucket(
    payload.application_status,
    HOME_DAILY_NEED_APPLICATION_STATUSES,
    'application',
  );
  const approvedOutboundProgress = readDailyNeedBucket(
    payload.approved_outbound_progress,
    HOME_DAILY_NEED_PROGRESS_STATUSES,
    'progress',
  );
  const applicationSum = HOME_DAILY_NEED_APPLICATION_STATUSES
    .reduce((sum, status) => sum + applicationStatus[status], 0);
  const progressSum = HOME_DAILY_NEED_PROGRESS_STATUSES
    .reduce((sum, status) => sum + approvedOutboundProgress[status], 0);
  if (applicationSum !== payload.total) {
    throw new Error('The daily-needs application counts do not match the total.');
  }
  if (progressSum !== applicationStatus.APPROVED) {
    throw new Error('The daily-needs progress counts do not match the approved total.');
  }

  return {
    warehouseId: payload.warehouse_id,
    total: payload.total,
    applicationStatus,
    approvedOutboundProgress,
  };
}

function parseDecimal(value) {
  const text = String(value ?? '').trim();
  if (!/^\d+(?:\.\d+)?$/.test(text)) {
    throw new Error('The response contains an invalid decimal quantity.');
  }
  const [whole, fraction = ''] = text.split('.');
  return {
    digits: BigInt(whole + fraction),
    scale: fraction.length,
  };
}

// Exact decimal-string addition. Quantities from the backend are never
// converted to binary floats: even very large values and four-decimal totals
// stay exact across the summary's page traversal.
export function addDecimalStrings(left, right) {
  const a = parseDecimal(left);
  const b = parseDecimal(right);
  const scale = Math.max(a.scale, b.scale);
  const factor = BigInt(10) ** BigInt(scale);
  const sum = a.digits * (factor / (BigInt(10) ** BigInt(a.scale)))
    + b.digits * (factor / (BigInt(10) ** BigInt(b.scale)));
  if (scale === 0) return sum.toString();
  const digits = sum.toString().padStart(scale + 1, '0');
  return `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

async function fetchAllPages({ warehouseId, path, listKey, extraParams, signal }) {
  const items = [];
  let offset = 0;
  let total = null;

  for (;;) {
    ensureActive(signal);
    const params = new URLSearchParams({
      warehouse_id: String(warehouseId),
    });
    for (const [key, value] of Object.entries(extraParams || {})) {
      if (value !== null && value !== undefined) params.set(key, String(value));
    }
    params.set('limit', String(PAGE_LIMIT));
    params.set('offset', String(offset));

    const response = await api.get(
      `${path}?${params.toString()}`,
      requestOptions(signal),
    );
    ensureActive(signal);
    if (!response?.ok) throw new Error('The summary request failed.');
    const payload = await response.json();
    ensureActive(signal);
    if (!payload || !Array.isArray(payload[listKey])) {
      throw new Error('The summary response is invalid.');
    }

    const page = payload[listKey];
    total = countFromTotal(payload.total);
    for (const item of page) items.push(item);
    offset += page.length;
    if (offset >= total) break;
    if (page.length === 0) {
      throw new Error('The summary response ended before total was reached.');
    }
  }

  return { items, total: total ?? 0 };
}

export async function loadStockSummary({ warehouseId, signal }) {
  const { items, total } = await fetchAllPages({
    warehouseId,
    path: HOME_STOCK_PATH,
    listKey: 'objects',
    signal,
  });

  let bucketCount = 0;
  let actualTotal = '0';
  let remainingTotal = '0';
  for (const object of items) {
    if (Array.isArray(object?.specifications)) {
      bucketCount += object.specifications.length;
    } else if (Number.isInteger(object?.specification_count)) {
      bucketCount += object.specification_count;
    }
    actualTotal = addDecimalStrings(actualTotal, object?.actual_quantity_total);
    remainingTotal = addDecimalStrings(remainingTotal, object?.remaining_quantity_total);
  }
  return {
    objectCount: total,
    bucketCount,
    actualTotal,
    remainingTotal,
  };
}

export async function loadInboundWaiting({ warehouseId, signal }) {
  const { items } = await fetchAllPages({
    warehouseId,
    path: HOME_DRAWING_NOTES_PATH,
    listKey: 'delivery_notes',
    signal,
  });
  let notStarted = 0;
  let open = 0;
  for (const note of items) {
    if (note?.status === 'NOT_STARTED') notStarted += 1;
    else if (note?.status === 'OPEN') open += 1;
  }
  return { pending: notStarted + open, notStarted, open };
}

export async function loadExceptionCount({ warehouseId, type, signal }) {
  const params = new URLSearchParams({
    warehouse_id: String(warehouseId),
    status: 'OPEN',
    type,
    limit: '1',
  });
  const response = await api.get(
    `${HOME_INBOUND_EXCEPTIONS_PATH}?${params.toString()}`,
    requestOptions(signal),
  );
  ensureActive(signal);
  if (!response?.ok) throw new Error('The exception count request failed.');
  const payload = await response.json();
  ensureActive(signal);
  return countFromTotal(payload?.total);
}

export const HOME_EXCEPTION_LOADERS = Object.freeze(Object.fromEntries(
  HOME_EXCEPTION_TYPES.map((type) => [
    type,
    (context) => loadExceptionCount({ ...context, type }),
  ]),
));

async function loadOrderStatusTotal({ warehouseId, status, signal }) {
  const params = new URLSearchParams({
    warehouse_id: String(warehouseId),
    status,
    limit: '1',
    offset: '0',
  });
  const response = await api.get(
    `${HOME_OUTBOUND_ORDERS_PATH}?${params.toString()}`,
    requestOptions(signal),
  );
  ensureActive(signal);
  if (!response?.ok) throw new Error('The outbound count request failed.');
  const payload = await response.json();
  ensureActive(signal);
  return countFromTotal(payload?.total);
}

export async function loadOutboundSummary({ warehouseId, signal }) {
  const [pending, partial, completed] = await Promise.all([
    loadOrderStatusTotal({ warehouseId, status: 'PENDING', signal }),
    loadOrderStatusTotal({ warehouseId, status: 'PARTIAL', signal }),
    fetchAllPages({
      warehouseId,
      path: HOME_OUTBOUND_ORDERS_PATH,
      listKey: 'orders',
      extraParams: { status: 'COMPLETED' },
      signal,
    }),
  ]);

  const logistics = Object.fromEntries(
    HOME_OUTBOUND_LOGISTICS_STATUSES.map((status) => [status, 0]),
  );
  for (const order of completed.items) {
    // The backend field is authoritative. loading_status is deliberately not
    // consulted: a loaded truck is not the same thing as awaiting dispatch.
    const status = String(order?.logistics_status || '').toUpperCase();
    if (Object.prototype.hasOwnProperty.call(logistics, status)) {
      logistics[status] += 1;
    }
  }
  return { pending, partial, logistics };
}

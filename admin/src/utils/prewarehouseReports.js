import { api } from '../api.js';

// B219 exposes one read-only, authoritative overview snapshot. Every value is
// validated as-is and never rounded, recalculated or defaulted by the client.
export const PREWAREHOUSE_REPORT_OVERVIEW_PATH = '/shipyard/prewarehouse/reports/overview';

export const PREWAREHOUSE_REPORT_EXCEPTION_TYPES = [
  'NOT_ARRIVED',
  'SHORT',
  'OVER',
  'UNEXPECTED',
];

const REPORT_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const GENERATED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const QUANTITY_PATTERN = /^\d+(?:\.\d+)?$/;
const SIGNED_QUANTITY_PATTERN = /^-?\d+(?:\.\d+)?$/;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fail(message) {
  throw new Error(message);
}

function abortError() {
  if (typeof DOMException === 'function') {
    return new DOMException('The request was aborted.', 'AbortError');
  }
  const error = new Error('The request was aborted.');
  error.name = 'AbortError';
  return error;
}

export function parsePrewarehouseReportDate(value) {
  if (typeof value !== 'string') return null;
  const match = REPORT_DATE_PATTERN.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) return null;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day > days[month - 1]) return null;
  return value;
}

function requireObject(value, label) {
  if (!isObject(value)) fail(`${label} is invalid.`);
  return value;
}

function requireCount(source, key, label) {
  const value = source[key];
  if (!Number.isInteger(value) || value < 0) fail(`${label}.${key} is invalid.`);
  return value;
}

function requireQuantity(source, key, label, { signed = false } = {}) {
  const value = source[key];
  if (typeof value !== 'string') fail(`${label}.${key} is invalid.`);
  if (!(signed ? SIGNED_QUANTITY_PATTERN : QUANTITY_PATTERN).test(value)) {
    fail(`${label}.${key} is invalid.`);
  }
  return value;
}

function requireName(source, key, label) {
  const value = source[key];
  if (value !== null && typeof value !== 'string') fail(`${label}.${key} is invalid.`);
  return value;
}

function validateToday(today) {
  requireObject(today, 'today');
  const inbound = requireObject(today.inbound, 'today.inbound');
  requireCount(inbound, 'receipt_count', 'today.inbound');
  requireCount(inbound, 'object_count', 'today.inbound');
  requireQuantity(inbound, 'actual_quantity_total', 'today.inbound');

  const counting = requireObject(today.counting, 'today.counting');
  requireCount(counting, 'closed_session_count', 'today.counting');
  requireCount(counting, 'event_count', 'today.counting');

  const outbound = requireObject(today.outbound, 'today.outbound');
  requireCount(outbound, 'confirmed_order_count', 'today.outbound');
  requireQuantity(outbound, 'confirmed_quantity_total', 'today.outbound');
  requireQuantity(outbound, 'withdrawn_quantity_total', 'today.outbound');
  requireQuantity(outbound, 'net_quantity_total', 'today.outbound', { signed: true });

  const signed = requireObject(today.signed, 'today.signed');
  requireCount(signed, 'signed_order_count', 'today.signed');
}

function validateStockByShip(value) {
  if (!Array.isArray(value)) fail('stock_by_ship is invalid.');
  value.forEach((row, index) => {
    const label = `stock_by_ship[${index}]`;
    requireObject(row, label);
    requireName(row, 'ship_no', label);
    requireCount(row, 'object_count', label);
    requireQuantity(row, 'actual_quantity_total', label);
    requireQuantity(row, 'outbound_quantity_total', label);
    requireQuantity(row, 'withdrawn_quantity_total', label);
    requireQuantity(row, 'remaining_quantity_total', label);
  });
}

function validateLocations(value) {
  if (!Array.isArray(value)) fail('locations is invalid.');
  value.forEach((row, index) => {
    const label = `locations[${index}]`;
    requireObject(row, label);
    requireName(row, 'actual_storage_location', label);
    requireCount(row, 'object_count', label);
    requireCount(row, 'item_count', label);
    requireQuantity(row, 'actual_quantity_total', label);
  });
}

function validateInboundExceptions(value) {
  const summary = requireObject(value, 'inbound_exceptions');
  requireCount(summary, 'total', 'inbound_exceptions');
  requireCount(summary, 'open_count', 'inbound_exceptions');
  requireCount(summary, 'processed_count', 'inbound_exceptions');
  const byType = requireObject(summary.by_type, 'inbound_exceptions.by_type');
  PREWAREHOUSE_REPORT_EXCEPTION_TYPES.forEach((type) => {
    const label = `inbound_exceptions.by_type.${type}`;
    const bucket = requireObject(byType[type], label);
    requireCount(bucket, 'total', label);
    requireCount(bucket, 'open_count', label);
    requireCount(bucket, 'processed_count', label);
  });
}

export function validatePrewarehouseReportOverview(payload, { warehouseId, date = '' }) {
  requireObject(payload, 'overview');
  if (!Number.isInteger(payload.warehouse_id) || payload.warehouse_id !== Number(warehouseId)) {
    fail('overview.warehouse_id is invalid.');
  }
  if (!parsePrewarehouseReportDate(payload.date)) fail('overview.date is invalid.');
  if (date && payload.date !== date) fail('overview.date does not match the request.');
  if (typeof payload.generated_at !== 'string'
    || !GENERATED_AT_PATTERN.test(payload.generated_at)
    || Number.isNaN(Date.parse(payload.generated_at))) {
    fail('overview.generated_at is invalid.');
  }
  validateToday(payload.today);
  validateStockByShip(payload.stock_by_ship);
  validateLocations(payload.locations);
  validateInboundExceptions(payload.inbound_exceptions);
  return payload;
}

export async function loadPrewarehouseReportOverview({ warehouseId, date = '', signal }) {
  const requestedDate = date === null || date === undefined || date === '' ? '' : date;
  if (requestedDate && !parsePrewarehouseReportDate(requestedDate)) {
    fail('The report date is invalid.');
  }
  const params = new URLSearchParams({ warehouse_id: String(warehouseId) });
  if (requestedDate) params.set('date', requestedDate);
  if (signal?.aborted) throw abortError();
  const response = await api.get(
    `${PREWAREHOUSE_REPORT_OVERVIEW_PATH}?${params.toString()}`,
    { signal, cache: 'no-store' },
  );
  if (signal?.aborted) throw abortError();
  if (!response?.ok) fail('The report overview request failed.');
  const payload = await response.json();
  if (signal?.aborted) throw abortError();
  return validatePrewarehouseReportOverview(payload, {
    warehouseId,
    date: requestedDate,
  });
}

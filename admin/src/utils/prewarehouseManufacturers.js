import { api } from '../api.js';

// B221 exposes company-wide manufacturer master data (not per warehouse).
// Every value is validated as-is; the client never invents fallback rows.
export const PREWAREHOUSE_MANUFACTURERS_PATH = '/shipyard/prewarehouse/manufacturers';
export const MANUFACTURER_PAGE_KEY = 'shipyard-settings';
export const MANUFACTURER_WRITE_ROLES = ['ADMIN', 'SHIPYARD_MANAGER'];
export const MANUFACTURER_FIELDS = ['name', 'contact_name', 'phone', 'address'];
export const MANUFACTURER_OPTIONAL_FIELDS = ['contact_name', 'phone', 'address'];
export const MANUFACTURER_LIMITS = Object.freeze({
  name: 255,
  contact_name: 100,
  phone: 50,
  address: 500,
});

const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNullableString(value) {
  return value === null || typeof value === 'string';
}

function isIsoTimestamp(value) {
  return typeof value === 'string'
    && ISO_PATTERN.test(value)
    && Number.isFinite(Date.parse(value));
}

function abortError() {
  if (typeof DOMException === 'function') {
    return new DOMException('The request was aborted.', 'AbortError');
  }
  const error = new Error('The request was aborted.');
  error.name = 'AbortError';
  return error;
}

export class ManufacturerRequestError extends Error {
  constructor(status, reason = null, field = null) {
    super('The manufacturer request failed.');
    this.name = 'ManufacturerRequestError';
    this.status = status;
    this.reason = reason;
    this.field = field;
  }
}

export function canReadManufacturers(user) {
  if (!user) return false;
  if (user.role === 'ADMIN') return true;
  return Array.isArray(user.allowed_pages)
    && user.allowed_pages.includes(MANUFACTURER_PAGE_KEY);
}

export function canWriteManufacturers(user) {
  return MANUFACTURER_WRITE_ROLES.includes(user?.role);
}

export function isValidManufacturerRecord(item) {
  if (!isObject(item)) return false;
  if (typeof item.manufacturer_id !== 'string' || item.manufacturer_id.trim() === '') {
    return false;
  }
  if (typeof item.name !== 'string' || item.name.trim() === '') return false;
  if (!isNullableString(item.contact_name)) return false;
  if (!isNullableString(item.phone)) return false;
  if (!isNullableString(item.address)) return false;
  if (typeof item.is_active !== 'boolean') return false;
  if (!isIsoTimestamp(item.created_at)) return false;
  if (!isIsoTimestamp(item.updated_at)) return false;
  return true;
}

export function validateManufacturerList(payload) {
  if (!isObject(payload) || !Array.isArray(payload.items)) {
    throw new Error('The manufacturer list response is invalid.');
  }
  const { items, total } = payload;
  if (!Number.isInteger(total) || total < 0 || total !== items.length) {
    throw new Error('The manufacturer list response is invalid.');
  }
  const ids = new Set();
  for (const item of items) {
    if (!isValidManufacturerRecord(item)) {
      throw new Error('The manufacturer list response is invalid.');
    }
    if (ids.has(item.manufacturer_id)) {
      throw new Error('The manufacturer list response is invalid.');
    }
    ids.add(item.manufacturer_id);
  }
  return payload;
}

export async function readManufacturerErrorDetails(response) {
  try {
    const body = await response?.json?.();
    if (isObject(body)) {
      return {
        reason: typeof body.reason === 'string' ? body.reason : null,
        field: typeof body.field === 'string' ? body.field : null,
      };
    }
  } catch {
    // Only the status / reason / field drive local copy; the server message
    // is never shown and a non-JSON error body is still a plain failure.
  }
  return { reason: null, field: null };
}

export async function loadManufacturers({ includeInactive = false, q = '', signal } = {}) {
  const params = new URLSearchParams();
  if (includeInactive) params.set('include_inactive', '1');
  const keyword = typeof q === 'string' ? q.trim() : '';
  if (keyword) params.set('q', keyword);
  const query = params.toString();
  const response = await api.get(
    `${PREWAREHOUSE_MANUFACTURERS_PATH}${query ? `?${query}` : ''}`,
    { signal, cache: 'no-store' },
  );
  if (signal?.aborted) throw abortError();
  if (!response?.ok) {
    const details = await readManufacturerErrorDetails(response);
    throw new ManufacturerRequestError(response?.status ?? 0, details.reason, details.field);
  }
  const payload = await response.json();
  if (signal?.aborted) throw abortError();
  return validateManufacturerList(payload);
}

export function buildManufacturerValues(source = {}) {
  return {
    name: typeof source?.name === 'string' ? source.name : '',
    contact_name: typeof source?.contact_name === 'string' ? source.contact_name : '',
    phone: typeof source?.phone === 'string' ? source.phone : '',
    address: typeof source?.address === 'string' ? source.address : '',
    is_active: source?.is_active !== false,
  };
}

// Validates the editable fields locally and builds the exact request body.
// Create may omit empty optional fields; edit only sends changed fields.
export function validateManufacturerValues(values, { mode = 'create', original = null } = {}) {
  const errors = {};
  const normalized = {};

  for (const field of MANUFACTURER_FIELDS) {
    const raw = typeof values?.[field] === 'string' ? values[field] : '';
    if (raw.includes('\u0000')) {
      errors[field] = 'nul';
      continue;
    }
    const trimmed = raw.trim();
    if (field === 'name') {
      if (trimmed === '') errors[field] = 'required';
      else if (trimmed.length > MANUFACTURER_LIMITS.name) errors[field] = 'tooLong';
      normalized.name = trimmed;
    } else {
      if (trimmed.length > MANUFACTURER_LIMITS[field]) errors[field] = 'tooLong';
      normalized[field] = trimmed === '' ? null : trimmed;
    }
  }
  normalized.is_active = values?.is_active !== false;
  if (Object.keys(errors).length > 0) return { ok: false, errors, payload: null, changed: false };

  if (mode === 'edit') {
    const base = {
      name: typeof original?.name === 'string' ? original.name.trim() : '',
      contact_name: typeof original?.contact_name === 'string' && original.contact_name !== ''
        ? original.contact_name
        : null,
      phone: typeof original?.phone === 'string' && original.phone !== ''
        ? original.phone
        : null,
      address: typeof original?.address === 'string' && original.address !== ''
        ? original.address
        : null,
      is_active: original?.is_active !== false,
    };
    const payload = {};
    if (normalized.name !== base.name) payload.name = normalized.name;
    for (const field of MANUFACTURER_OPTIONAL_FIELDS) {
      if (normalized[field] !== base[field]) payload[field] = normalized[field];
    }
    if (normalized.is_active !== base.is_active) payload.is_active = normalized.is_active;
    return {
      ok: true,
      errors: {},
      payload,
      changed: Object.keys(payload).length > 0,
    };
  }

  const payload = { name: normalized.name, is_active: normalized.is_active };
  for (const field of MANUFACTURER_OPTIONAL_FIELDS) {
    if (normalized[field] !== null) payload[field] = normalized[field];
  }
  return { ok: true, errors: {}, payload, changed: true };
}

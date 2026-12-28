export const DAILY_NEED_STATUSES = ['DRAFT', 'PENDING', 'APPROVED', 'REJECTED'];
export const DAILY_NEED_WRITE_ROLES = ['ADMIN', 'SHIPYARD_MANAGER', 'OUTBOUND'];

export const DAILY_CONTENT_FIELDS = [
  'ship_no',
  'pallet_no',
  'section_no',
  'pallet_name',
  'work_order_status',
  'applicant_name',
  'department',
  'delivery_address',
  'contact_name',
  'contact_phone',
  'demand_window_text',
  'arrival_status',
  'confirmation_status',
  'confirmed_by',
  'completed_at',
];

export const DAILY_SITE_FIELDS = [
  'work_order_status',
  'arrival_status',
  'confirmation_status',
  'confirmed_by',
  'completed_at',
];

export const DAILY_CONTENT_FIELD_MAX = {
  ship_no: 255,
  pallet_no: 255,
  section_no: 255,
  pallet_name: 255,
  work_order_status: 100,
  applicant_name: 100,
  department: 255,
  delivery_address: 500,
  contact_name: 100,
  contact_phone: 100,
  demand_window_text: 255,
  arrival_status: 100,
  confirmation_status: 100,
  confirmed_by: 100,
  completed_at: 64,
};

export const MASTER_NAME_MAX = 100;
export const MASTER_REMARK_MAX = 500;
export const REJECTION_REASON_MAX = 500;
export const APPROVAL_NOTE_MAX = 500;
export const DAILY_NEED_PAGE_SIZE = 20;

export function canUseDailyNeeds(user) {
  if (user?.role === 'ADMIN') return true;
  return Array.isArray(user?.allowed_pages) && user.allowed_pages.includes('shipyard-outbound');
}

export function canWriteDailyNeeds(user) {
  return DAILY_NEED_WRITE_ROLES.includes(user?.role);
}

export function textValue(value) {
  if (value === null || value === undefined) return '';
  return String(value);
}

export function optionalTrimmed(value) {
  const trimmed = String(value ?? '').trim();
  return trimmed === '' ? null : trimmed;
}

export function isValidZonedDateTime(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return true;
  if (raw.length > DAILY_CONTENT_FIELD_MAX.completed_at) return false;
  const pattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:[zZ]|[+-]\d{2}:?\d{2})$/;
  if (!pattern.test(raw)) return false;
  return !Number.isNaN(Date.parse(raw));
}

function validateField(field, raw) {
  const value = String(raw ?? '').trim();
  if (field === 'completed_at') {
    if (!isValidZonedDateTime(value)) return { field, code: 'completedAtInvalid' };
    return null;
  }
  if (value.includes('\0')) return { field, code: 'invalidCharacter' };
  if ((field === 'ship_no' || field === 'pallet_no') && !value) {
    return { field, code: 'required' };
  }
  if (value.length > DAILY_CONTENT_FIELD_MAX[field]) {
    return {
      field,
      code: 'tooLong',
      max: DAILY_CONTENT_FIELD_MAX[field],
    };
  }
  return null;
}

function normalizedField(field, raw) {
  const value = String(raw ?? '').trim();
  return value || null;
}

export function buildContentPayload(values) {
  const payload = {};
  for (const field of DAILY_CONTENT_FIELDS) {
    const error = validateField(field, values?.[field]);
    if (error) return { payload: null, error };
    payload[field] = normalizedField(field, values?.[field]);
  }
  return { payload, error: null };
}

export function buildSiteStatusPayload(values) {
  const payload = {};
  for (const field of DAILY_SITE_FIELDS) {
    const error = validateField(field, values?.[field]);
    if (error) return { payload: null, error };
    payload[field] = normalizedField(field, values?.[field]);
  }
  return { payload, error: null };
}

export function errorCodeFromStatus(status) {
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'notFound';
  if (status === 409) return 'conflict';
  if (status === 422 || status === 400) return 'invalid';
  return 'unknown';
}

export function errorCodeFromException(error) {
  if (error?.name === 'AbortError') return 'aborted';
  if (Number.isInteger(error?.status)) return errorCodeFromStatus(error.status);
  return 'network';
}

export function isDailyNeedPayload(value) {
  return Boolean(value && typeof value === 'object' && value.id);
}

export function statusLabel(t, status) {
  if (!status) return '—';
  return t(`shipyardPrewarehouse.dailyNeeds.statuses.${status}`, {
    defaultValue: String(status),
  });
}

export function fieldLabel(t, field) {
  return t(`shipyardPrewarehouse.dailyNeeds.fields.${field}`, {
    defaultValue: String(field),
  });
}

export function errorText(t, code, max) {
  return t(`shipyardPrewarehouse.dailyNeeds.errors.${code || 'unknown'}`, {
    max,
  });
}

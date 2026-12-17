// Presentation helpers for the audit-log page. Audit rows are written by
// many modules, so this file keeps the action/entity vocabulary in one place
// without changing the API or the stored payload.

// Action-type categorization drives the badge color in the table and modal
// header. Categories map to existing tag-* classes in App.css so the audit
// log shares a vocabulary with the rest of the admin (status chips, etc.).
export const ACTION_CATEGORY = {
  RECEIVE: 'lifecycle', PUTAWAY: 'lifecycle', PICK: 'lifecycle',
  PACK: 'lifecycle', SHIP: 'lifecycle', TRANSFER: 'lifecycle',
  COUNT: 'success', ADJUST: 'warning',
  RECEIVE_CANCEL: 'warning', SHIP_VOID: 'warning', CANCEL: 'warning',
  TOKEN_ISSUE: 'security', TOKEN_ROTATE: 'security',
  TOKEN_REVOKE: 'security', TOKEN_DELETE: 'danger',
  WEBHOOK_SUBSCRIPTION_CREATE: 'config',
  WEBHOOK_SUBSCRIPTION_UPDATE: 'config',
  WEBHOOK_SUBSCRIPTION_DELETE_SOFT: 'warning',
  WEBHOOK_SUBSCRIPTION_DELETE_HARD: 'danger',
  WEBHOOK_SUBSCRIPTION_AUTO_PAUSE: 'warning',
  WEBHOOK_SECRET_ROTATE: 'security',
  WEBHOOK_DELIVERY_REPLAY_SINGLE: 'config',
  WEBHOOK_DELIVERY_REPLAY_BATCH: 'config',
  CONNECTOR_REGISTRY_CREATE: 'config',
  CONNECTOR_REGISTRY_UPDATE: 'config',
  CONNECTOR_REGISTRY_DELETE: 'warning',
  CONSUMER_GROUP_CREATE: 'config',
  CONSUMER_GROUP_UPDATE: 'config',
  CONSUMER_GROUP_DELETE: 'warning',
  SO_ADDRESS_EDITED: 'config',
  TO_CREATED: 'lifecycle', TO_LINE_PICKED: 'lifecycle',
  TO_SUBMITTED: 'lifecycle', TO_APPROVED: 'success',
  TO_REJECTED: 'warning', TO_LINE_SHORT_CLOSED: 'warning',
  TO_CANCELLED: 'warning', TO_DELETED: 'warning',
  TO_CLOSED: 'success',

  SHIPYARD_PROJECT_BINDING_CREATED: 'config',
  SHIPYARD_PROJECT_BINDING_UPDATED: 'config',
  SHIPYARD_ZONE_SHIP_MAPPING_CREATED: 'config',
  SHIPYARD_ZONE_SHIP_MAPPING_UPDATED: 'config',
  SHIPYARD_INBOUND_MANIFEST_PARSED: 'lifecycle',
  SHIPYARD_INBOUND_MANIFEST_CONFIRMED: 'lifecycle',
  SHIPYARD_INBOUND_MANIFEST_VOIDED: 'warning',
  SHIPYARD_TICKET_RECEIVED: 'lifecycle',
  SHIPYARD_TICKET_SPLIT: 'lifecycle',
  SHIPYARD_SHORTAGE_UPDATED: 'warning',
  SHIPYARD_OUTBOUND_MANIFEST_PARSED: 'lifecycle',
  SHIPYARD_OUTBOUND_MANIFEST_MANUAL: 'lifecycle',
  SHIPYARD_OUTBOUND_MANIFEST_CONFIRMED: 'lifecycle',
  SHIPYARD_OUTBOUND_MANIFEST_VOIDED: 'warning',
  SHIPYARD_OUTBOUND_MANIFEST_CHANGED: 'config',
  SHIPYARD_TICKET_OUTBOUND: 'success',
  SHIPYARD_TICKET_PALLET_PLAN_UPDATED: 'config',
  SHIPYARD_TICKET_RETURNED: 'warning',
  SHIPYARD_OUTBOUND_EXCEPTION: 'warning',
  SHIPYARD_TICKET_MOVED: 'lifecycle',
  SHIPYARD_OUTBOUND_REVERSED: 'warning',
  SHIPYARD_OUTBOUND_REVERSAL_RESTOCKED: 'warning',
  SHIPYARD_OUTBOUND_REVERSAL_RETURNED: 'warning',
  SHIPYARD_OUTBOUND_LOADED: 'success',
  SHIPYARD_OUTBOUND_UNLOADED: 'warning',
  SHIPYARD_OUTBOUND_HANDOVER: 'success',
  SHIPYARD_ACCEPTANCE_SHEET_REVISED: 'warning',
  SHIPYARD_COUNT_CREATED: 'lifecycle',
  SHIPYARD_COUNT_SUBMITTED: 'lifecycle',
  SHIPYARD_COUNT_APPROVED: 'success',
  SHIPYARD_COUNT_CANCELLED: 'warning',
  SHIPYARD_RECEIPT_EXCEPTION_CREATED: 'warning',
  SHIPYARD_RECEIPT_EXCEPTION_UPDATED: 'warning',
  SHIPYARD_RECEIPT_EXCEPTION_CLOSED: 'success',
  SHIPYARD_LABEL_MISMATCHED: 'danger',
  SHIPYARD_PHOTO_PURGED: 'danger',
  SHIPYARD_PHOTO_VOIDED: 'warning',
  SHIPYARD_TICKET_QUARANTINED: 'warning',
  SHIPYARD_TICKET_QUARANTINE_RESOLVED: 'success',
  SHIPYARD_RECEIPT_EXCEPTION_LINE_UPDATED: 'warning',
};

export const CATEGORY_TAG_CLASS = {
  lifecycle: 'tag-info',
  security: 'tag-purple',
  config: 'tag-gray',
  warning: 'tag-warning',
  danger: 'tag-danger',
  success: 'tag-success',
};

// Every SHIPYARD_* action constant written by the API (api/constants.py).
// Unknown future actions still render their raw code rather than being hidden.
export const SHIPYARD_ACTION_VALUES = [
  'SHIPYARD_ACCEPTANCE_SHEET_REVISED',
  'SHIPYARD_COUNT_APPROVED',
  'SHIPYARD_COUNT_CANCELLED',
  'SHIPYARD_COUNT_CREATED',
  'SHIPYARD_COUNT_SUBMITTED',
  'SHIPYARD_INBOUND_MANIFEST_CONFIRMED',
  'SHIPYARD_INBOUND_MANIFEST_PARSED',
  'SHIPYARD_INBOUND_MANIFEST_VOIDED',
  'SHIPYARD_LABEL_MISMATCHED',
  'SHIPYARD_OUTBOUND_EXCEPTION',
  'SHIPYARD_OUTBOUND_HANDOVER',
  'SHIPYARD_OUTBOUND_LOADED',
  'SHIPYARD_OUTBOUND_MANIFEST_CHANGED',
  'SHIPYARD_OUTBOUND_MANIFEST_CONFIRMED',
  'SHIPYARD_OUTBOUND_MANIFEST_MANUAL',
  'SHIPYARD_OUTBOUND_MANIFEST_PARSED',
  'SHIPYARD_OUTBOUND_MANIFEST_VOIDED',
  'SHIPYARD_OUTBOUND_REVERSAL_RESTOCKED',
  'SHIPYARD_OUTBOUND_REVERSAL_RETURNED',
  'SHIPYARD_OUTBOUND_REVERSED',
  'SHIPYARD_OUTBOUND_UNLOADED',
  'SHIPYARD_PHOTO_PURGED',
  'SHIPYARD_PHOTO_VOIDED',
  'SHIPYARD_PROJECT_BINDING_CREATED',
  'SHIPYARD_PROJECT_BINDING_UPDATED',
  'SHIPYARD_RECEIPT_EXCEPTION_CLOSED',
  'SHIPYARD_RECEIPT_EXCEPTION_CREATED',
  'SHIPYARD_RECEIPT_EXCEPTION_LINE_UPDATED',
  'SHIPYARD_RECEIPT_EXCEPTION_UPDATED',
  'SHIPYARD_SHORTAGE_UPDATED',
  'SHIPYARD_TICKET_MOVED',
  'SHIPYARD_TICKET_OUTBOUND',
  'SHIPYARD_TICKET_PALLET_PLAN_UPDATED',
  'SHIPYARD_TICKET_QUARANTINE_RESOLVED',
  'SHIPYARD_TICKET_QUARANTINED',
  'SHIPYARD_TICKET_RECEIVED',
  'SHIPYARD_TICKET_RETURNED',
  'SHIPYARD_TICKET_SPLIT',
  'SHIPYARD_ZONE_SHIP_MAPPING_CREATED',
  'SHIPYARD_ZONE_SHIP_MAPPING_UPDATED',
];

export const ACTION_VALUES = Object.keys(ACTION_CATEGORY).sort();
const SHIPYARD_ACTION_SET = new Set(SHIPYARD_ACTION_VALUES);
export const LEGACY_ACTION_VALUES = ACTION_VALUES.filter(
  (action) => !SHIPYARD_ACTION_SET.has(action),
);

export const AUDIT_ENTITY_TYPES = [
  'shipyard_acceptance_sheet',
  'shipyard_cargo_ticket',
  'shipyard_count',
  'shipyard_inbound_manifest',
  'shipyard_outbound_manifest',
  'shipyard_outbound_order',
  'shipyard_outbound_reversal',
  'shipyard_outbound_task',
  'shipyard_project_binding',
  'shipyard_receipt_exception',
  'shipyard_zone_ship_mapping',
];

export function auditActionCategory(action) {
  return ACTION_CATEGORY[action] || 'config';
}

export function auditActionTagClass(action) {
  return CATEGORY_TAG_CLASS[auditActionCategory(action)] || 'tag-gray';
}

export function parseAuditDetails(raw) {
  if (!raw) return null;
  try {
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
}

// Ordered by how useful each identifier is to an operator reading the table.
// Ticket/manifest/order numbers come first; config rows fall back to ship_no.
const BUSINESS_IDENTIFIER_KEYS = [
  'ticket_no', 'new_ticket_no', 'source_ticket_no',
  'manifest_no', 'child_manifest_no', 'parent_manifest_no',
  'outbound_order_no', 'order_no', 'task_no',
  'ship_no', 'material_code', 'acceptance_no', 'delivery_note_no',
  'factory_shipment_no', 'zone_code',
];

const MAX_IDENTIFIER_DEPTH = 4;

function findIdentifierValue(value, key, depth) {
  if (!value || typeof value !== 'object' || depth > MAX_IDENTIFIER_DEPTH) {
    return null;
  }
  if (!Array.isArray(value)) {
    const direct = value[key];
    if (typeof direct === 'string' && direct.trim()) return direct.trim();
    if (typeof direct === 'number' && Number.isFinite(direct)) return String(direct);
  }
  for (const child of Object.values(value)) {
    if (!child || typeof child !== 'object') continue;
    const found = findIdentifierValue(child, key, depth + 1);
    if (found !== null) return found;
  }
  return null;
}

/**
 * Pull the human-readable business identifier out of an audit row's details
 * JSON. Shipyard rows usually carry entity_id=0, so the identifier must come
 * from details (sometimes nested under `after`, `before` or `applied`).
 */
export function extractAuditBusinessId(details) {
  const parsed = parseAuditDetails(details);
  if (!parsed || typeof parsed !== 'object') return null;
  for (const key of BUSINESS_IDENTIFIER_KEYS) {
    const found = findIdentifierValue(parsed, key, 0);
    if (found !== null) return found;
  }
  return null;
}

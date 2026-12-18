const { formatQuantity } = require('./quantity');
const {
  expectedSuffixText,
  remainingQuantity,
  scanProgress,
} = require('./receipt');

const STATUS_LABELS = {
  PARSED: '待确认',
  CONFIRMED: '待收货',
  PARTIAL: '部分到货',
  CLOSED: '已到齐',
  VOID: '已作废',
  PENDING: '待收货',
  RECEIVED: '已到货',
  EXPECTED: '待收货',
  IN_STOCK: '已入库',
  OUTBOUND: '已出库',
  EXCEPTION: '异常',
};

const CATEGORY_STATUS = {
  confirmed: 'CONFIRMED',
  partial: 'PARTIAL',
  parsed: 'PARSED',
  closed: 'CLOSED',
  void: 'VOID',
};

function manifestTimestamp(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const text = String(value).trim();
  if (!text) return null;
  const normalized = text.includes('T') ? text : text.replace(' ', 'T');
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function compareManifests(left, right) {
  const leftTime = manifestTimestamp(left?.created_at);
  const rightTime = manifestTimestamp(right?.created_at);
  if (leftTime === null && rightTime === null) {
    // fall through to the manifest_id tiebreaker
  } else if (leftTime === null) {
    return 1;
  } else if (rightTime === null) {
    return -1;
  } else if (leftTime !== rightTime) {
    return rightTime - leftTime;
  }
  const leftId = String(left?.manifest_id || '');
  const rightId = String(right?.manifest_id || '');
  if (leftId < rightId) return -1;
  if (leftId > rightId) return 1;
  return 0;
}

function visibleManifestsFor(manifests, category) {
  const status = CATEGORY_STATUS[category];
  if (!status) return [];
  return (Array.isArray(manifests) ? manifests : [])
    .filter((item) => item && item.status === status)
    .sort(compareManifests);
}

function statusClass(status) {
  if (['CLOSED', 'RECEIVED', 'IN_STOCK'].includes(status)) return 'chip-success';
  if (['PARTIAL', 'EXCEPTION'].includes(status)) return 'chip-warning';
  return '';
}

const SHORTAGE_LABELS = {
  PENDING_REPORT: '待报工厂',
  REPORTED: '已报工厂',
  IN_TRANSIT: '补货在途',
  PARTIAL_REPLENISHMENT: '部分补货',
  REPLENISHED: '已补全',
};

const SHORTAGE_CLASSES = {
  PENDING_REPORT: 'chip-warning',
  REPORTED: 'chip-warning',
  IN_TRANSIT: 'chip-warning',
  PARTIAL_REPLENISHMENT: 'chip-warning',
  REPLENISHED: 'chip-success',
};

// The mini program may only move a shortage to REPORTED / IN_TRANSIT; later
// states belong to the admin replenishment flow.
const SHORTAGE_ACTIONS = {
  PENDING_REPORT: { status: 'REPORTED', label: '报工厂' },
  REPORTED: { status: 'IN_TRANSIT', label: '补货在途' },
};

const SHORTAGE_NOTE_LIMIT = 500;

function shortageView(ticket) {
  const status = ticket.shortage_status || '';
  const label = SHORTAGE_LABELS[status] || '';
  const action = SHORTAGE_ACTIONS[status];
  const quantity = Number(ticket.short_quantity || 0);
  return {
    shortage_label: label,
    shortage_class: SHORTAGE_CLASSES[status] || '',
    shortage_quantity_text: label && quantity > 0
      ? formatQuantity(quantity, '')
      : '',
    shortage_action: action ? action.status : '',
    shortage_action_label: action ? action.label : '',
  };
}

function shortageErrorText(error) {
  if (error?.statusCode === 403) return '没有报送缺件的权限，请联系主管';
  if (error?.statusCode === 404) return '票货不存在，请刷新后重试';
  if (error?.statusCode === 409) return '票货状态已变化，请刷新后重试';
  if (!error?.statusCode) return '网络连接失败，请稍后重试';
  return '报送失败，请稍后重试';
}

function summaryView(payload) {
  return {
    as_of: payload.as_of || '',
    pending_ticket_count: formatQuantity(payload.pending_ticket_count),
    pending_quantity: formatQuantity(payload.pending_quantity),
    partial_line_count: formatQuantity(payload.partial_line_count),
    overdue_ticket_count: formatQuantity(payload.overdue_ticket_count),
    overdue: Number(payload.overdue_ticket_count || 0) > 0,
  };
}

function decorateTicket(ticket) {
  return {
    ...ticket,
    ...shortageView(ticket),
    status_label: STATUS_LABELS[ticket.status] || ticket.status,
    status_class: statusClass(ticket.status),
    declared_quantity_text: formatQuantity(ticket.declared_quantity),
    received_quantity_text: formatQuantity(ticket.received_quantity),
    short_quantity_text: formatQuantity(ticket.short_quantity),
    remaining_quantity_text: formatQuantity(remainingQuantity(ticket)),
    pallet_progress_text: scanProgress(ticket, []).text,
    expected_suffix_text: expectedSuffixText(ticket),
    can_receive: ['EXPECTED', 'PARTIAL'].includes(ticket.status),
  };
}

function receiptDraftScope(session, warehouseId) {
  return `receipt:${session.user.username}:${warehouseId}`;
}

function receiptSubmissionScope(session, ticketId) {
  return `receipt-submit:${session.user.username}:${ticketId}`;
}

module.exports = {
  CATEGORY_STATUS,
  SHORTAGE_ACTIONS,
  SHORTAGE_CLASSES,
  SHORTAGE_LABELS,
  SHORTAGE_NOTE_LIMIT,
  STATUS_LABELS,
  compareManifests,
  decorateTicket,
  manifestTimestamp,
  receiptDraftScope,
  receiptSubmissionScope,
  shortageErrorText,
  shortageView,
  statusClass,
  summaryView,
  visibleManifestsFor,
};

const {
  buildOutboundOrderPath,
  buildOutboundOrdersPath,
  decorateOutboundOrder,
  errorStatus,
  generateClientRequestId,
  hasPrewarehouseOutboundAccess,
  isAmbiguousOutboundSubmitError,
  normalizeOutboundOrderPage,
  outboundConflictReason,
  outboundErrorData,
} = require('./prewarehouse-outbound');
const { formatBeijing } = require('./time');

const LIST_PAGE_LIMIT = 200;

const LOGISTICS_STATUS_LABELS = Object.freeze({
  NOT_LOADED: '待装车',
  LOADED: '待发运',
  SHIPPED: '待交接',
  HANDED_OVER: '待签收',
  SIGNED: '已签收',
});

const FILTER_DEFINITIONS = Object.freeze([
  { value: '', label: '全部' },
  { value: 'NOT_LOADED', label: '待装车' },
  { value: 'LOADED', label: '待发运' },
  { value: 'SHIPPED', label: '待交接' },
  { value: 'HANDED_OVER', label: '待签收' },
  { value: 'SIGNED', label: '已签收' },
]);

const ACTION_DEFINITIONS = Object.freeze({
  loading: {
    kind: 'create',
    path: 'loading',
    title: '确认装车',
    submitLabel: '确认装车',
    successMessage: '装车已确认，已刷新当前详情和完整列表。',
  },
  shipment: {
    kind: 'create',
    path: 'shipment',
    title: '确认发运',
    submitLabel: '确认发运',
    successMessage: '发运已确认，已刷新当前详情和完整列表。',
  },
  handover: {
    kind: 'create',
    path: 'handover',
    title: '登记交接',
    submitLabel: '登记交接',
    needsCounterparty: true,
    successMessage: '交接已登记，已刷新当前详情和完整列表。',
  },
  signoff: {
    kind: 'create',
    path: 'signoff',
    title: '登记签收',
    submitLabel: '登记签收',
    needsCounterparty: true,
    successMessage: '签收已登记，已刷新当前详情和完整列表。',
  },
  unload: {
    kind: 'void',
    path: 'unload',
    title: '撤销装车',
    submitLabel: '确认撤销装车',
    successMessage: '装车已撤销，已刷新当前详情和完整列表。',
  },
  'void-shipment': {
    kind: 'void',
    path: 'shipment/void',
    title: '撤销发运',
    submitLabel: '确认撤销发运',
    successMessage: '发运已撤销，已刷新当前详情和完整列表。',
  },
  'void-handover': {
    kind: 'void',
    path: 'handover/void',
    title: '撤销交接',
    submitLabel: '确认撤销交接',
    successMessage: '交接已撤销，已刷新当前详情和完整列表。',
  },
  'void-signoff': {
    kind: 'void',
    path: 'signoff/void',
    title: '撤销签收',
    submitLabel: '确认撤销签收',
    successMessage: '签收已撤销，已刷新当前详情和完整列表。',
  },
});

const ACTION_FLAGS = Object.freeze({
  loading: 'canConfirmLoading',
  shipment: 'canConfirmShipment',
  unload: 'canVoidLoading',
  handover: 'canRegisterHandover',
  'void-shipment': 'canVoidShipment',
  signoff: 'canRegisterSignoff',
  'void-handover': 'canVoidHandover',
  'void-signoff': 'canVoidSignoff',
});

function cleanText(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function dashText(value) {
  return cleanText(value) || '—';
}

function normalizeLogisticsStatus(value) {
  const status = cleanText(value).toUpperCase();
  return Object.prototype.hasOwnProperty.call(LOGISTICS_STATUS_LABELS, status)
    ? status
    : '';
}

function logisticsStatusLabel(value) {
  return LOGISTICS_STATUS_LABELS[normalizeLogisticsStatus(value)] || '—';
}

function logisticsStatusClass(value) {
  const status = normalizeLogisticsStatus(value);
  return `logistics-status-${status ? status.toLowerCase() : 'unknown'}`;
}

function normalizeLogisticsFilter(value) {
  const status = cleanText(value).toUpperCase();
  return Object.prototype.hasOwnProperty.call(LOGISTICS_STATUS_LABELS, status)
    ? status
    : '';
}

function decorateLoadingRecord(raw) {
  const source = raw || {};
  const voided = Boolean(cleanText(source.voided_at));
  return {
    ...source,
    loading_id: cleanText(source.loading_id),
    client_request_id: cleanText(source.client_request_id),
    notes_text: dashText(source.notes),
    loaded_by_text: dashText(source.loaded_by),
    loaded_at_text: formatBeijing(source.loaded_at) || '—',
    voided_by_text: dashText(source.voided_by),
    voided_at_text: formatBeijing(source.voided_at) || '—',
    void_reason_text: dashText(source.void_reason),
    is_voided: voided,
    state_text: voided ? '已作废' : '当前有效',
  };
}

function decorateLogisticsRecord(raw) {
  const source = raw || {};
  const voided = Boolean(cleanText(source.voided_at));
  return {
    ...source,
    logistics_id: cleanText(source.logistics_id),
    stage: cleanText(source.stage).toUpperCase(),
    client_request_id: cleanText(source.client_request_id),
    counterparty_text: dashText(source.counterparty),
    notes_text: dashText(source.notes),
    confirmed_by_text: dashText(source.confirmed_by),
    confirmed_at_text: formatBeijing(source.confirmed_at) || '—',
    voided_by_text: dashText(source.voided_by),
    voided_at_text: formatBeijing(source.voided_at) || '—',
    void_reason_text: dashText(source.void_reason),
    is_voided: voided,
    state_text: voided ? '已作废' : '当前有效',
  };
}

// The server history is ascending. The mini-program follows the existing
// admin presentation: newest timestamp first, then larger immutable id first.
// Sorting a copy keeps every earlier round and never mutates the response.
function newestHistory(history, timeKey, idKey) {
  if (!Array.isArray(history)) return [];
  return history.filter((item) => item && typeof item === 'object')
    .sort((left, right) => {
      const leftTime = cleanText(left[timeKey]);
      const rightTime = cleanText(right[timeKey]);
      if (leftTime !== rightTime) return leftTime < rightTime ? 1 : -1;
      const leftId = cleanText(left[idKey]);
      const rightId = cleanText(right[idKey]);
      if (leftId === rightId) return 0;
      return leftId < rightId ? 1 : -1;
    });
}

function currentLogisticsRecord(order) {
  const status = normalizeLogisticsStatus(order?.logistics_status);
  if (status === 'LOADED') return order.loading || null;
  if (status === 'SHIPPED') return order.shipment || null;
  if (status === 'HANDED_OVER') return order.handover || null;
  if (status === 'SIGNED') return order.signoff || null;
  return null;
}

function decorateLogisticsOrder(raw) {
  const source = raw || {};
  const base = decorateOutboundOrder(source);
  const status = normalizeLogisticsStatus(source.logistics_status);
  const loading = source.loading ? decorateLoadingRecord(source.loading) : null;
  const shipment = source.shipment
    ? decorateLogisticsRecord(source.shipment) : null;
  const handover = source.handover
    ? decorateLogisticsRecord(source.handover) : null;
  const signoff = source.signoff
    ? decorateLogisticsRecord(source.signoff) : null;
  const order = {
    ...base,
    logistics_status: status,
    logistics_status_text: status
      ? LOGISTICS_STATUS_LABELS[status] : '—',
    logistics_status_class: logisticsStatusClass(status),
    loading,
    shipment,
    handover,
    signoff,
  };
  const current = currentLogisticsRecord(order);
  const confirmedBy = current
    ? (status === 'LOADED' ? current.loaded_by : current.confirmed_by)
    : '';
  const confirmedAt = current
    ? (status === 'LOADED' ? current.loaded_at : current.confirmed_at)
    : '';
  return {
    ...order,
    current_confirmed_by_text: dashText(confirmedBy),
    current_counterparty_text: current ? dashText(current.counterparty) : '—',
    current_time_text: formatBeijing(confirmedAt) || '—',
  };
}

function decorateLogisticsDetail(raw) {
  const source = raw || {};
  const order = decorateLogisticsOrder(source);
  const detail = {
    ...order,
    loading_history: newestHistory(
      source.loading_history, 'loaded_at', 'loading_id',
    ).map(decorateLoadingRecord),
    shipment_history: newestHistory(
      source.shipment_history, 'confirmed_at', 'logistics_id',
    ).map(decorateLogisticsRecord),
    handover_history: newestHistory(
      source.handover_history, 'confirmed_at', 'logistics_id',
    ).map(decorateLogisticsRecord),
    signoff_history: newestHistory(
      source.signoff_history, 'confirmed_at', 'logistics_id',
    ).map(decorateLogisticsRecord),
  };
  detail.logistics_sections = [
    {
      key: 'shipment',
      title: '发运记录',
      stage: 'SHIPPED',
      current: detail.shipment,
      history: detail.shipment_history,
      currentEmpty: '暂无有效发运记录',
      historyEmpty: '暂无发运历史',
    },
    {
      key: 'handover',
      title: '交接记录',
      stage: 'HANDED_OVER',
      current: detail.handover,
      history: detail.handover_history,
      currentEmpty: '暂无有效交接记录',
      historyEmpty: '暂无交接历史',
    },
    {
      key: 'signoff',
      title: '签收记录',
      stage: 'SIGNED',
      current: detail.signoff,
      history: detail.signoff_history,
      currentEmpty: '暂无有效签收记录',
      historyEmpty: '暂无签收历史',
    },
  ];
  return detail;
}

function normalizeLogisticsListPage(payload, requestedOffset = 0) {
  const source = payload || {};
  if (!Array.isArray(source.orders)
    || !Number.isFinite(Number(source.total))
    || Number(source.total) < 0) {
    throw new Error('出库单列表返回格式不完整，请重试');
  }
  return normalizeOutboundOrderPage(source, requestedOffset);
}

function filterLogisticsOrders(orders, status) {
  const list = Array.isArray(orders) ? orders : [];
  const filter = normalizeLogisticsFilter(status);
  if (!filter) return list.slice();
  return list.filter((order) => normalizeLogisticsStatus(
    order?.logistics_status,
  ) === filter);
}

function buildLogisticsFilterOptions(orders, activeFilter) {
  const list = Array.isArray(orders) ? orders : [];
  const active = normalizeLogisticsFilter(activeFilter);
  return FILTER_DEFINITIONS.map((definition) => ({
    ...definition,
    count: filterLogisticsOrders(list, definition.value).length,
    active: definition.value === active,
  }));
}

function deriveLogisticsActions(detail, canWrite, blocked = false) {
  const available = Boolean(
    canWrite
    && detail
    && detail.status === 'COMPLETED'
    && !blocked,
  );
  const status = normalizeLogisticsStatus(detail?.logistics_status);
  return {
    canWriteActions: available,
    canConfirmLoading: available && status === 'NOT_LOADED',
    canConfirmShipment: available && status === 'LOADED',
    canVoidLoading: available && status === 'LOADED',
    canRegisterHandover: available && status === 'SHIPPED',
    canVoidShipment: available && status === 'SHIPPED',
    canRegisterSignoff: available && status === 'HANDED_OVER',
    canVoidHandover: available && status === 'HANDED_OVER',
    canVoidSignoff: available && status === 'SIGNED',
  };
}

function isLogisticsActionAvailable(action, detail, canWrite, blocked = false) {
  const flag = ACTION_FLAGS[action];
  if (!flag) return false;
  return Boolean(deriveLogisticsActions(detail, canWrite, blocked)[flag]);
}

function buildLogisticsActionPath(orderId, action) {
  const definition = ACTION_DEFINITIONS[action];
  if (!definition) return '';
  return `${buildOutboundOrderPath(orderId)}/${definition.path}`;
}

function buildLogisticsActionPayload(action, input = {}, clientRequestId = '') {
  const definition = ACTION_DEFINITIONS[action];
  if (!definition) return { payload: null, error: '不支持当前操作' };
  if (definition.kind === 'void') {
    const reason = cleanText(input.reason);
    if (!reason) return { payload: null, error: '请填写撤销原因' };
    if (reason.length > 500) {
      return { payload: null, error: '撤销原因不能超过 500 个字符' };
    }
    return { payload: { reason }, error: '' };
  }
  const key = cleanText(clientRequestId);
  if (!key) return { payload: null, error: '缺少本次请求号，请重试' };
  if (key.length > 255) {
    return { payload: null, error: '请求号不能超过 255 个字符' };
  }
  const payload = { client_request_id: key };
  if (definition.needsCounterparty) {
    const counterparty = cleanText(input.counterparty);
    if (!counterparty) return { payload: null, error: '请填写对方单位或姓名' };
    if (counterparty.length > 100) {
      return { payload: null, error: '对方单位或姓名不能超过 100 个字符' };
    }
    payload.counterparty = counterparty;
  }
  const notes = cleanText(input.notes);
  if (notes.length > 500) {
    return { payload: null, error: '备注不能超过 500 个字符' };
  }
  if (notes) payload.notes = notes;
  return { payload, error: '' };
}

function describeLogisticsError(error, fallback = '操作失败，请刷新后重试') {
  const status = errorStatus(error);
  const reason = outboundConflictReason(error);
  const messages = {
    ALREADY_LOADED: '该出库单已装车，已刷新最新状态。',
    ORDER_ALREADY_SHIPPED: '已有发运、交接或签收记录，不能直接撤销装车；已刷新最新状态。',
    ALREADY_SHIPPED: '该出库单已发运，已刷新最新状态。',
    ALREADY_HANDED_OVER: '该出库单已登记交接，已刷新最新状态。',
    ALREADY_SIGNED: '该出库单已签收，已刷新最新状态。',
    NOT_LOADED: '当前没有可撤销的装车确认，已刷新最新状态。',
    NOT_SHIPPED: '当前没有可撤销的发运记录，已刷新最新状态。',
    NOT_HANDED_OVER: '当前没有可撤销的交接记录，已刷新最新状态。',
    NOT_SIGNED: '当前没有可撤销的签收记录，已刷新最新状态。',
    SHIPMENT_REQUIRES_LOADING: '需先确认装车，才能确认发运；已刷新最新状态。',
    HANDOVER_REQUIRES_SHIPMENT: '需先确认发运，才能登记交接；已刷新最新状态。',
    SIGNOFF_REQUIRES_HANDOVER: '需先登记交接，才能登记签收；已刷新最新状态。',
    LATER_LOGISTICS_STAGE_EXISTS: '只能撤销当前最后一步，请先撤销后续物流环节；已刷新最新状态。',
    IDEMPOTENCY_KEY_REUSED: '该请求号已被用于不同内容，已刷新最新状态；请核对后重新操作。',
  };
  if (status === 409 && messages[reason]) return messages[reason];
  if (status === 403) return '当前账号没有该作业权限';
  if (status === 404) {
    return cleanText(error?.message) || '出库单不存在，已刷新列表，请重试';
  }
  const message = cleanText(error?.message)
    || cleanText(outboundErrorData(error).message);
  if (message) return message;
  return fallback;
}

function historyKeyForAction(action) {
  if (action === 'loading') return 'loading_history';
  if (action === 'shipment') return 'shipment_history';
  if (action === 'handover') return 'handover_history';
  if (action === 'signoff') return 'signoff_history';
  return '';
}

function liveRecordForAction(action, detail) {
  if (action === 'unload') return detail?.loading || null;
  if (action === 'void-shipment') return detail?.shipment || null;
  if (action === 'void-handover') return detail?.handover || null;
  if (action === 'void-signoff') return detail?.signoff || null;
  return null;
}

function historyForVoidAction(action, detail) {
  if (action === 'unload') return detail?.loading_history || [];
  if (action === 'void-shipment') return detail?.shipment_history || [];
  if (action === 'void-handover') return detail?.handover_history || [];
  if (action === 'void-signoff') return detail?.signoff_history || [];
  return [];
}

// A definitive GET must not make us silently resend an ambiguous write. This
// only recognises the original key or a known current record that is now
// voided (or any newer server state), then lets the caller clear the pending
// retry and trust the returned detail.
function reconcilePendingAction(pending, detail) {
  if (!pending || !detail) return 'pending';
  if (cleanText(pending.orderId) !== cleanText(detail.order_id)
    || cleanText(pending.warehouseId) !== cleanText(detail.warehouse_id)) {
    return 'pending';
  }
  if (pending.kind === 'create') {
    const history = detail[historyKeyForAction(pending.action)] || [];
    if (history.some((item) => cleanText(item.client_request_id)
      === cleanText(pending.payload?.client_request_id))) {
      return 'success';
    }
  } else if (pending.kind === 'void') {
    const history = historyForVoidAction(pending.action, detail);
    const id = cleanText(pending.beforeRecordId);
    if (id && history.some((item) => (
      (cleanText(item.loading_id) || cleanText(item.logistics_id)) === id
      && Boolean(cleanText(item.voided_at))
    ))) {
      return 'success';
    }
  }
  if (normalizeLogisticsStatus(detail.logistics_status)
    !== normalizeLogisticsStatus(pending.beforeStatus)) {
    return 'changed';
  }
  return 'pending';
}

function makePendingAction({
  action,
  orderId,
  warehouseId,
  payload,
  detail,
}) {
  const definition = ACTION_DEFINITIONS[action];
  if (!definition) return null;
  const beforeStatus = normalizeLogisticsStatus(detail?.logistics_status);
  const beforeRecord = liveRecordForAction(action, detail);
  return {
    action,
    kind: definition.kind,
    title: definition.title,
    orderId: cleanText(orderId),
    warehouseId: cleanText(warehouseId),
    beforeStatus,
    beforeRecordId: beforeRecord
      ? cleanText(beforeRecord.loading_id || beforeRecord.logistics_id)
      : '',
    payload: JSON.parse(JSON.stringify(payload)),
    path: buildLogisticsActionPath(orderId, action),
  };
}

module.exports = {
  ACTION_DEFINITIONS,
  ACTION_FLAGS,
  FILTER_DEFINITIONS,
  LIST_PAGE_LIMIT,
  LOGISTICS_STATUS_LABELS,
  buildLogisticsActionPath,
  buildLogisticsActionPayload,
  buildLogisticsFilterOptions,
  buildOutboundOrdersPath,
  cleanText,
  currentLogisticsRecord,
  decorateLoadingRecord,
  decorateLogisticsDetail,
  decorateLogisticsOrder,
  decorateLogisticsRecord,
  deriveLogisticsActions,
  describeLogisticsError,
  filterLogisticsOrders,
  generateClientRequestId,
  hasPrewarehouseOutboundAccess,
  isAmbiguousOutboundSubmitError,
  isLogisticsActionAvailable,
  logisticsStatusClass,
  logisticsStatusLabel,
  makePendingAction,
  newestHistory,
  normalizeLogisticsFilter,
  normalizeLogisticsListPage,
  normalizeLogisticsStatus,
  reconcilePendingAction,
};

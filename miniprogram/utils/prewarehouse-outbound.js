const { formatQuantity } = require('./quantity');
const { formatBeijing } = require('./time');

const ORDERS_PATH = '/shipyard/prewarehouse/outbound-orders';
const LIST_LIMIT = 50;
const OUTBOUND_PAGE = 'shipyard-outbound';
const WRITE_ROLES = ['ADMIN', 'SHIPYARD_MANAGER', 'OUTBOUND'];
const STATUS_LABELS = {
  PENDING: '待出库',
  PARTIAL: '部分出库',
  COMPLETED: '已出库',
};
const MODE_LABELS = {
  PALLET: '整托出库',
  SPEC: '按规格出库',
};
const OBJECT_TYPE_LABELS = {
  PALLET: '托盘',
  DRAWING: '无托盘图号',
  MANUAL: '无图号/无托盘物资',
};
const OBJECT_IDENTITY_LABELS = {
  PALLET: '托盘号',
  DRAWING: '图号',
  MANUAL: '物资名称',
};
const STOCK_STATUS_LABELS = {
  IN_STOCK: '在库',
  PARTIAL_OUT: '部分已出',
  OUTBOUND: '已出库',
};
const QUANTITY_MAX_TEXT = '99999999999999.9999';
const QUANTITY_MAX_INTEGER = '99999999999999';
const QUANTITY_PATTERN = /^(?:\d+(?:\.\d{1,4})?|\.\d{1,4})$/;
let requestSequence = 0;

function text(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function optionalText(value, fallback = '—') {
  const normalized = text(value);
  return normalized || fallback;
}

function hasWarehouseId(value) {
  const warehouseId = text(value);
  return Boolean(warehouseId) && warehouseId !== '0';
}

function hasOutboundPage(session) {
  const pages = session?.user?.allowed_pages;
  return Array.isArray(pages) && pages.includes(OUTBOUND_PAGE);
}

function hasPrewarehouseOutboundAccess(session) {
  return hasWarehouseId(session?.warehouseId)
    && Boolean(session?.user)
    && Array.isArray(session.user.allowed_pages)
    && session.user.allowed_pages.includes(OUTBOUND_PAGE);
}

function needsPrewarehouseOutboundPermission(session) {
  return Boolean(session)
    && hasWarehouseId(session.warehouseId)
    && Boolean(session.user)
    && !Array.isArray(session.user.allowed_pages);
}

function canWritePrewarehouseOutbound(session) {
  return hasPrewarehouseOutboundAccess(session)
    && WRITE_ROLES.includes(text(session?.user?.role).toUpperCase());
}

function appendParam(parts, key, value) {
  parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
}

function normalizeListStatus(status) {
  const normalized = text(status).toUpperCase();
  return Object.prototype.hasOwnProperty.call(STATUS_LABELS, normalized)
    ? normalized
    : '';
}

function buildOutboundOrdersPath({
  warehouseId,
  status = '',
  limit = LIST_LIMIT,
  offset = 0,
} = {}) {
  const parts = [];
  appendParam(parts, 'warehouse_id', text(warehouseId));
  const normalizedStatus = normalizeListStatus(status);
  if (normalizedStatus) appendParam(parts, 'status', normalizedStatus);
  appendParam(parts, 'limit', limit);
  appendParam(parts, 'offset', offset);
  return `${ORDERS_PATH}?${parts.join('&')}`;
}

function buildOutboundOrderPath(orderId) {
  return `${ORDERS_PATH}/${encodeURIComponent(text(orderId))}`;
}

function buildOutboundCandidatesPath(orderId, lineId) {
  return `${buildOutboundOrderPath(orderId)}/lines/${encodeURIComponent(text(lineId))}/candidates`;
}

function buildOutboundConfirmationPath(orderId, lineId) {
  return `${buildOutboundOrderPath(orderId)}/lines/${encodeURIComponent(text(lineId))}/confirmations`;
}

function buildOutboundLabelPhotoUploadPath(orderId) {
  return `${buildOutboundOrderPath(orderId)}/label-photos`;
}

function statusClass(status) {
  if (status === 'PENDING') return 'status-pending';
  if (status === 'PARTIAL') return 'status-partial';
  if (status === 'COMPLETED') return 'status-completed';
  return '';
}

function statusLabel(status) {
  const normalized = text(status).toUpperCase();
  return STATUS_LABELS[normalized] || normalized || '—';
}

function modeLabel(mode) {
  const normalized = text(mode).toUpperCase();
  return MODE_LABELS[normalized] || normalized || '—';
}

function stockStatusLabel(status) {
  const normalized = text(status).toUpperCase();
  return STOCK_STATUS_LABELS[normalized] || normalized || '—';
}

function quantityUnitsText(value) {
  return formatQuantity(value, '—');
}

function ratioText(remaining, actual) {
  return `${formatQuantity(remaining)}/${formatQuantity(actual)}`;
}

function emptySpecText(value) {
  return text(value) || '未填规格';
}

function objectTypeText(value) {
  const normalized = text(value).toUpperCase();
  return OBJECT_TYPE_LABELS[normalized] || normalized || '—';
}

function objectIdentity(raw) {
  const type = text(raw?.object_type).toUpperCase();
  let value = '';
  if (type === 'PALLET') value = text(raw?.pallet_no);
  else if (type === 'DRAWING') value = text(raw?.drawing_no);
  else if (type === 'MANUAL') value = text(raw?.item_name);
  return {
    label: OBJECT_IDENTITY_LABELS[type] || '对象标识',
    text: value || '—',
  };
}

function decorateOutboundLine(raw) {
  const source = raw || {};
  const status = text(source.status).toUpperCase();
  return {
    ...source,
    line_id: text(source.line_id),
    line_no_text: optionalText(source.line_no),
    ship_no_text: optionalText(source.ship_no),
    pallet_no_text: text(source.pallet_no) || '未填托盘号',
    material_spec_text: emptySpecText(source.material_spec),
    requested_quantity_text: formatQuantity(source.requested_quantity),
    fulfilled_quantity_text: formatQuantity(source.fulfilled_quantity),
    remaining_quantity_text: formatQuantity(source.remaining_quantity),
    requested_quantity_units: quantityToUnits(source.requested_quantity),
    fulfilled_quantity_units: quantityToUnits(source.fulfilled_quantity),
    remaining_quantity_units: quantityToUnits(source.remaining_quantity),
    status,
    status_text: statusLabel(status),
    status_class: statusClass(status),
  };
}

function decorateOutboundPhoto(raw) {
  const source = raw || {};
  return {
    ...source,
    photo_id: text(source.photo_id),
    file_name: optionalText(source.file_name, '未命名照片'),
    uploaded_by_text: optionalText(source.uploaded_by),
    created_at_text: formatBeijing(source.created_at) || '—',
  };
}

function decorateOutboundAllocation(raw) {
  const source = raw || {};
  const type = text(source.object_type).toUpperCase();
  const identity = objectIdentity({ ...source, object_type: type });
  return {
    ...source,
    object_type: type,
    object_type_text: objectTypeText(type),
    object_identity_label: identity.label,
    object_identity_text: identity.text,
    material_spec_text: emptySpecText(source.material_spec),
    quantity_text: formatQuantity(source.quantity),
    delivery_note_no_text: optionalText(source.delivery_note_no),
    ship_no_text: optionalText(source.ship_no),
  };
}

function decorateOutboundConfirmation(raw) {
  const source = raw || {};
  const allocations = Array.isArray(source.allocations)
    ? source.allocations.map(decorateOutboundAllocation)
    : [];
  const photos = Array.isArray(source.photos)
    ? source.photos.map(decorateOutboundPhoto)
    : [];
  const photoNames = photos.map((photo) => photo.file_name).filter(Boolean);
  const mode = text(source.mode).toUpperCase();
  return {
    ...source,
    record_id: text(source.record_id),
    mode,
    mode_text: modeLabel(mode),
    created_by_text: optionalText(source.created_by),
    created_at_text: formatBeijing(source.created_at) || '—',
    allocations,
    photos,
    photo_names_text: photoNames.length ? photoNames.join('、') : '无照片名',
  };
}

function decorateOutboundOrder(raw) {
  const source = raw || {};
  const status = text(source.status).toUpperCase();
  const lines = Array.isArray(source.lines)
    ? source.lines.map(decorateOutboundLine)
    : [];
  const confirmations = Array.isArray(source.confirmations)
    ? source.confirmations.map(decorateOutboundConfirmation)
    : [];
  return {
    ...source,
    order_id: text(source.order_id),
    order_id_text: optionalText(source.order_id),
    warehouse_id: source.warehouse_id,
    source_document_no_text: optionalText(source.source_document_no),
    status,
    status_text: statusLabel(status),
    status_class: statusClass(status),
    withdrawn: source.withdrawn === true,
    withdrawn_at_text: formatBeijing(source.withdrawn_at) || '—',
    withdrawn_by_text: optionalText(source.withdrawn_by),
    withdraw_reason_text: optionalText(source.withdraw_reason),
    requested_quantity_total_text: formatQuantity(source.requested_quantity_total),
    fulfilled_quantity_total_text: formatQuantity(source.fulfilled_quantity_total),
    remaining_quantity_total_text: formatQuantity(source.remaining_quantity_total),
    created_by_text: optionalText(source.created_by),
    created_at_text: formatBeijing(source.created_at) || '—',
    lines,
    confirmations,
  };
}

function normalizeOutboundOrderPage(payload, requestedOffset = 0) {
  const source = payload || {};
  const rawOrders = Array.isArray(source.orders) ? source.orders : [];
  const rawOffset = Number(source.offset);
  const offset = Number.isFinite(rawOffset) && rawOffset >= 0
    ? rawOffset
    : requestedOffset;
  const rawTotal = Number(source.total);
  const total = Number.isFinite(rawTotal) && rawTotal >= 0
    ? rawTotal
    : rawOrders.length;
  return {
    orders: rawOrders,
    total,
    offset,
    limit: LIST_LIMIT,
  };
}

function mergeUniqueOutboundOrders(existing, incoming) {
  const seen = new Set();
  const result = [];
  for (const value of [
    ...(Array.isArray(existing) ? existing : []),
    ...(Array.isArray(incoming) ? incoming : []),
  ]) {
    const orderId = text(value?.order_id);
    if (!orderId || seen.has(orderId)) continue;
    seen.add(orderId);
    result.push(value);
  }
  return result;
}

function normalizeUnsignedInteger(value) {
  return String(value || '0').replace(/^0+(?=\d)/, '') || '0';
}

function compareUnsignedIntegers(left, right) {
  const a = normalizeUnsignedInteger(left);
  const b = normalizeUnsignedInteger(right);
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function addUnsignedIntegers(left, right) {
  let a = normalizeUnsignedInteger(left);
  let b = normalizeUnsignedInteger(right);
  let carry = 0;
  let result = '';
  while (a.length || b.length || carry) {
    const digitA = a.length ? Number(a[a.length - 1]) : 0;
    const digitB = b.length ? Number(b[b.length - 1]) : 0;
    const total = digitA + digitB + carry;
    result = String(total % 10) + result;
    carry = Math.floor(total / 10);
    a = a.slice(0, -1);
    b = b.slice(0, -1);
  }
  return normalizeUnsignedInteger(result);
}

function quantityInputText(value) {
  if (value === null || value === undefined) return '';
  const raw = String(value);
  const normalized = typeof raw.normalize === 'function'
    ? raw.normalize('NFKC')
    : raw;
  return normalized.trim().replace(/^\+/, '');
}

function isValidQuantity(value) {
  const raw = quantityInputText(value);
  if (!QUANTITY_PATTERN.test(raw)) return false;
  const integerPart = normalizeUnsignedInteger(raw.split('.')[0] || '0');
  if (integerPart.length > QUANTITY_MAX_INTEGER.length) return false;
  if (integerPart.length === QUANTITY_MAX_INTEGER.length
    && integerPart > QUANTITY_MAX_INTEGER) return false;
  return true;
}

// Fixed-point strings keep all 14+4 digits exact without relying on Number or
// BigInt support in older mini-program engines.
function quantityToUnits(value) {
  if (!isValidQuantity(value)) return null;
  const raw = quantityInputText(value);
  const [whole, fraction = ''] = raw.split('.');
  return normalizeUnsignedInteger(
    `${normalizeUnsignedInteger(whole || '0')}${`${fraction}0000`.slice(0, 4)}`,
  );
}

function positiveQuantityToUnits(value) {
  const units = quantityToUnits(value);
  return units === null || units === '0' ? null : units;
}

function unitsToQuantityText(units) {
  const padded = normalizeUnsignedInteger(units).padStart(5, '0');
  const whole = normalizeUnsignedInteger(padded.slice(0, -4));
  const fraction = padded.slice(-4).replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole;
}

function sumQuantityUnits(values) {
  let total = '0';
  for (const value of values) {
    const units = quantityToUnits(value);
    if (units === null) return null;
    total = addUnsignedIntegers(total, units);
  }
  return total;
}

function candidateKey(candidate) {
  const objectId = text(candidate?.object_id);
  const spec = candidate?.material_spec === null || candidate?.material_spec === undefined
    ? '__NULL_SPEC__'
    : text(candidate.material_spec);
  return `${objectId}::${spec}`;
}

function decorateSpecCandidate(raw) {
  const source = raw || {};
  const type = text(source.object_type).toUpperCase();
  const identity = objectIdentity({ ...source, object_type: type });
  const remainingUnits = quantityToUnits(source.remaining_quantity);
  return {
    ...source,
    key: candidateKey(source),
    object_id: text(source.object_id),
    object_type: type,
    object_type_text: objectTypeText(type),
    object_identity_label: identity.label,
    object_identity_text: identity.text,
    ship_no_text: optionalText(source.ship_no),
    material_spec: source.material_spec,
    material_spec_text: emptySpecText(source.material_spec),
    actual_quantity_text: formatQuantity(source.actual_quantity),
    outbound_quantity_text: formatQuantity(source.outbound_quantity),
    remaining_quantity_text: formatQuantity(source.remaining_quantity),
    ratio_text: ratioText(source.remaining_quantity, source.actual_quantity),
    remaining_units: remainingUnits,
    remaining_positive: remainingUnits !== null && remainingUnits !== '0',
    selected: false,
    quantity: '',
    quantity_error: '',
  };
}

function decoratePalletSpec(raw) {
  const source = raw || {};
  return {
    ...source,
    key: source.material_spec === null || source.material_spec === undefined
      ? '__NULL_SPEC__'
      : text(source.material_spec),
    material_spec_text: emptySpecText(source.material_spec),
    actual_quantity_text: formatQuantity(source.actual_quantity),
    outbound_quantity_text: formatQuantity(source.outbound_quantity),
    remaining_quantity_text: formatQuantity(source.remaining_quantity),
    ratio_text: ratioText(source.remaining_quantity, source.actual_quantity),
    stock_status_text: stockStatusLabel(source.stock_status),
  };
}

function decorateOutboundCandidate(raw) {
  const source = raw || {};
  const mode = text(source.mode).toUpperCase();
  if (mode === 'PALLET') {
    const availableUnits = quantityToUnits(source.available_quantity);
    return {
      ...source,
      mode,
      mode_text: modeLabel(mode),
      ship_no_text: optionalText(source.ship_no),
      pallet_no_text: optionalText(source.pallet_no),
      available_quantity_text: formatQuantity(source.available_quantity),
      available_units: availableUnits,
      has_stock: availableUnits !== null && availableUnits !== '0',
      specifications: Array.isArray(source.specifications)
        ? source.specifications.map(decoratePalletSpec)
        : [],
      candidates: [],
    };
  }
  const candidates = Array.isArray(source.candidates)
    ? source.candidates.map(decorateSpecCandidate)
    : [];
  return {
    ...source,
    mode,
    mode_text: modeLabel(mode),
    available_quantity_text: '—',
    available_units: null,
    has_stock: candidates.some((candidate) => candidate.remaining_positive),
    specifications: [],
    candidates,
  };
}

function allocationSelectionSummary(candidates) {
  const rows = Array.isArray(candidates) ? candidates : [];
  let selectedCount = 0;
  let total = '0';
  let allValid = true;
  for (const row of rows) {
    if (!row?.selected) continue;
    selectedCount += 1;
    const units = positiveQuantityToUnits(row.quantity);
    if (units === null) {
      allValid = false;
      continue;
    }
    total = addUnsignedIntegers(total, units);
  }
  return {
    selectedCount,
    totalText: selectedCount > 0 && allValid ? unitsToQuantityText(total) : '—',
  };
}

function validateSpecAllocations(candidates, lineRemainingQuantity) {
  const rows = Array.isArray(candidates) ? candidates : [];
  const errors = [];
  const allocations = [];
  let selectedCount = 0;
  let total = '0';
  let allQuantitiesValid = true;
  for (const row of rows) {
    if (!row?.selected) continue;
    selectedCount += 1;
    const raw = quantityInputText(row.quantity);
    const units = positiveQuantityToUnits(raw);
    if (!raw) {
      allQuantitiesValid = false;
      errors.push({
        field: 'candidate_quantity',
        key: row.key,
        message: '请填写本次数量',
      });
      continue;
    }
    if (units === null) {
      allQuantitiesValid = false;
      errors.push({
        field: 'candidate_quantity',
        key: row.key,
        message: `本次数量须大于 0，最多 4 位小数，且不超过 ${QUANTITY_MAX_TEXT}`,
      });
      continue;
    }
    if (row.remaining_units === null || row.remaining_units === undefined) {
      allQuantitiesValid = false;
      errors.push({
        field: 'candidate_quantity',
        key: row.key,
        message: '候选剩余数量无效，请重新加载候选',
      });
      continue;
    }
    if (compareUnsignedIntegers(units, row.remaining_units) > 0) {
      allQuantitiesValid = false;
      errors.push({
        field: 'candidate_quantity',
        key: row.key,
        message: `本次数量不能超过该候选剩余 ${formatQuantity(row.remaining_quantity)}`,
      });
      continue;
    }
    total = addUnsignedIntegers(total, units);
    allocations.push({
      object_id: row.object_id,
      material_spec: row.material_spec,
      quantity: unitsToQuantityText(units),
    });
  }
  if (selectedCount === 0) {
    errors.push({
      field: 'allocations',
      message: '请至少勾选一项候选并填写本次数量',
    });
  }
  const lineUnits = quantityToUnits(lineRemainingQuantity);
  if (selectedCount > 0
    && allQuantitiesValid
    && lineUnits !== null
    && compareUnsignedIntegers(total, lineUnits) > 0) {
    errors.push({
      field: 'demand',
      message: `本次数量合计不能超过本行需求剩余 ${formatQuantity(lineRemainingQuantity)}`,
    });
  }
  return {
    ok: errors.length === 0,
    errors,
    allocations,
    total_units: total,
    total_text: unitsToQuantityText(total),
  };
}

function buildConfirmationPayload({
  mode,
  clientRequestId,
  labelPhotoIds = [],
  allocations = [],
} = {}) {
  const normalizedMode = text(mode).toUpperCase();
  const photoIds = Array.from(new Set(
    (Array.isArray(labelPhotoIds) ? labelPhotoIds : [])
      .map(text)
      .filter(Boolean),
  ));
  const payload = {
    client_request_id: text(clientRequestId),
    mode: normalizedMode,
    label_photo_ids: photoIds,
  };
  if (normalizedMode === 'SPEC') {
    payload.allocations = (Array.isArray(allocations) ? allocations : []).map((item) => ({
      object_id: text(item.object_id),
      material_spec: item.material_spec === null || item.material_spec === undefined
        ? null
        : text(item.material_spec),
      quantity: quantityInputText(item.quantity),
    }));
  }
  return payload;
}

function generateClientRequestId() {
  requestSequence = (requestSequence + 1) % 1679616;
  const now = Date.now().toString(36);
  const sequence = requestSequence.toString(36);
  const random = Math.random().toString(36).slice(2, 12).padEnd(10, '0');
  return `mp-out-${now}-${sequence}-${random}`.slice(0, 255);
}

function errorStatus(error) {
  const status = Number(error?.statusCode ?? error?.response?.statusCode);
  return Number.isFinite(status) ? status : 0;
}

function outboundErrorData(error) {
  return error?.response?.data || {};
}

function outboundConflictReason(error) {
  return text(outboundErrorData(error).reason).toUpperCase();
}

function describeOutboundError(error, fallback = '操作失败，请稍后重试') {
  const status = errorStatus(error);
  const message = text(error?.message) || text(outboundErrorData(error).message);
  if (status === 403) return '当前账号没有该作业权限';
  if (status === 404) return message || '出库单或出库行不存在，请刷新后重试';
  if (message) return message;
  return fallback;
}

function describeOutboundConflict(reason) {
  const messages = {
    LINE_COMPLETED: '该出库行已完成，不能重复确认；已刷新最新单据和候选。',
    PALLET_EXHAUSTED: '该托盘当前已无剩余可出数量；已刷新最新候选。',
    CANDIDATE_MODE_CHANGED: '候选模式已变化，已按最新候选重新展示，请重新核对。',
    INSUFFICIENT_STOCK: '库存不足：候选剩余数量已减少，已刷新候选，请重新选择并填写数量。',
    DEMAND_EXCEEDED: '本次分配合计超过该行需求剩余，已刷新最新单据和候选。',
    PHOTO_UNAVAILABLE: '有照片已不可用或已被绑定，已从本次草稿移除；请重新拍照上传后再确认。',
    NOT_A_CANDIDATE: '所选候选已不在当前允许范围，已刷新候选，请重新选择。',
    IDEMPOTENCY_KEY_REUSED: '该确认请求号已被用于不同内容，已刷新最新状态；请核对后重新出库。',
    ORDER_WITHDRAWN: '该出库单已撤回入库，不能继续办理；已刷新最新状态。',
  };
  return messages[reason] || '出库状态已变化，已刷新最新单据和候选，请重新核对后再操作。';
}

function isAmbiguousOutboundSubmitError(error) {
  const status = errorStatus(error);
  return status === 0 || status >= 500;
}

module.exports = {
  LIST_LIMIT,
  MODE_LABELS,
  OBJECT_IDENTITY_LABELS,
  OBJECT_TYPE_LABELS,
  ORDERS_PATH,
  OUTBOUND_PAGE,
  QUANTITY_MAX_TEXT,
  STATUS_LABELS,
  WRITE_ROLES,
  allocationSelectionSummary,
  buildConfirmationPayload,
  buildOutboundCandidatesPath,
  buildOutboundConfirmationPath,
  buildOutboundLabelPhotoUploadPath,
  buildOutboundOrderPath,
  buildOutboundOrdersPath,
  canWritePrewarehouseOutbound,
  decorateOutboundAllocation,
  decorateOutboundCandidate,
  decorateOutboundConfirmation,
  decorateOutboundLine,
  decorateOutboundOrder,
  decorateOutboundPhoto,
  describeOutboundConflict,
  describeOutboundError,
  errorStatus,
  generateClientRequestId,
  hasOutboundPage,
  hasPrewarehouseOutboundAccess,
  hasWarehouseId,
  isAmbiguousOutboundSubmitError,
  isValidQuantity,
  mergeUniqueOutboundOrders,
  modeLabel,
  needsPrewarehouseOutboundPermission,
  normalizeListStatus,
  normalizeOutboundOrderPage,
  outboundConflictReason,
  outboundErrorData,
  positiveQuantityToUnits,
  quantityToUnits,
  quantityUnitsText,
  statusClass,
  statusLabel,
  sumQuantityUnits,
  unitsToQuantityText,
  validateSpecAllocations,
};

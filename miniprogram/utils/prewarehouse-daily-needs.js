const { formatBeijing } = require('./time');
const {
  canWritePrewarehouseOutbound,
  errorStatus,
  hasPrewarehouseOutboundAccess,
  needsPrewarehouseOutboundPermission,
  statusLabel: outboundStatusLabel,
} = require('./prewarehouse-outbound');
const {
  LOGISTICS_STATUS_LABELS,
  normalizeLogisticsStatus,
} = require('./prewarehouse-outbound-logistics');

const DAILY_NEEDS_PATH = '/shipyard/prewarehouse/daily-needs';
const DELIVERY_RESOURCES_PATH = '/shipyard/prewarehouse/delivery-resources';
const DELIVERY_WORKERS_PATH = '/shipyard/prewarehouse/delivery-workers';
const LIST_PAGE_LIMIT = 20;
const APPLICATION_STATUSES = Object.freeze([
  'DRAFT',
  'PENDING',
  'APPROVED',
  'REJECTED',
]);
const APPLICATION_STATUS_LABELS = Object.freeze({
  DRAFT: '草稿',
  PENDING: '待审批',
  APPROVED: '已批准',
  REJECTED: '已驳回',
});
const APPLICATION_STATUS_OPTIONS = Object.freeze([
  { value: '', label: '全部状态' },
  ...APPLICATION_STATUSES.map((value) => ({
    value,
    label: APPLICATION_STATUS_LABELS[value],
  })),
]);
const SITE_FIELDS = Object.freeze([
  'work_order_status',
  'arrival_status',
  'confirmation_status',
  'confirmed_by',
  'completed_at',
]);
const FIELD_LABELS = Object.freeze({
  ship_no: '工程号 / 船号',
  section_no: '分段号',
  pallet_no: '托盘号',
  pallet_name: '托盘名称',
  work_order_status: '工单状态',
  applicant_name: '申请人',
  department: '部门',
  delivery_address: '地址',
  contact_name: '联系人',
  contact_phone: '手机号',
  demand_window_text: '需求时间（原文）',
  arrival_status: '到货状态',
  confirmation_status: '确认状态',
  confirmed_by: '确认人',
  completed_at: '手工完成时间',
  application_status: '申请状态',
  submitted_by: '提交人',
  submitted_at: '提交时间',
  decided_by: '审批人',
  decided_at: '审批时间',
  rejection_reason: '驳回原因',
  version: '版本',
  created_at: '创建时间',
  updated_at: '更新时间',
  decision_note: '审批意见',
  attempt_no: '申请次数',
  created_by: '创建人',
  updated_by: '修改人',
});
const HISTORY_TYPE_LABELS = Object.freeze({
  CREATED: '创建日需',
  UPDATED: '内容修改',
  SITE_STATUS_UPDATED: '现场状态手改',
  ASSIGNMENTS_UPDATED: '资源安排变更',
  SUBMITTED: '提交申请',
  APPROVED: '审批同意',
  REJECTED: '审批驳回',
});
const TIME_FIELDS = Object.freeze([
  'completed_at',
  'submitted_at',
  'decided_at',
  'created_at',
  'updated_at',
]);
const DAILY_NEED_FIELDS = Object.freeze([
  'id',
  'warehouse_id',
  'version',
  'ship_no',
  'section_no',
  'pallet_no',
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
  'application_status',
  'submitted_by',
  'submitted_at',
  'decided_by',
  'decided_at',
  'rejection_reason',
  'created_by',
  'updated_by',
  'created_at',
  'updated_at',
]);
const DETAIL_SECTIONS = Object.freeze([
  {
    key: 'content',
    title: '需求内容',
    fields: [
      'ship_no',
      'section_no',
      'pallet_no',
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
    ],
  },
  {
    key: 'application',
    title: '申请审批',
    fields: [
      'application_status',
      'submitted_by',
      'submitted_at',
      'decided_by',
      'decided_at',
      'rejection_reason',
      'version',
    ],
  },
  {
    key: 'record',
    title: '记录信息',
    fields: ['created_at', 'updated_at'],
  },
]);

function cleanText(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function nullableText(value) {
  const text = cleanText(value);
  return text || null;
}

function normalizeAttemptNo(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : null;
}

function attemptNoText(value) {
  const number = normalizeAttemptNo(value);
  return number === null ? '—' : `第 ${number} 次`;
}

function localError(message) {
  const error = new Error(message);
  error.local = true;
  return error;
}

function isTimeField(field) {
  return TIME_FIELDS.includes(field);
}

function displayValue(field, value) {
  if (value === null || value === undefined) return '—';
  if (isTimeField(field)) {
    const raw = cleanText(value);
    return raw ? (formatBeijing(raw) || raw) : '—';
  }
  const raw = cleanText(value);
  return raw || '—';
}

function normalizeApplicationStatus(value) {
  const status = cleanText(value).toUpperCase();
  return APPLICATION_STATUSES.includes(status) ? status : '';
}

function applicationStatusLabel(value) {
  const status = normalizeApplicationStatus(value);
  return APPLICATION_STATUS_LABELS[status] || '—';
}

function normalizeApplicationStatusFilter(value) {
  return normalizeApplicationStatus(value);
}

function hasPrewarehouseDailyNeedsAccess(session) {
  return hasPrewarehouseOutboundAccess(session);
}

function needsPrewarehouseDailyNeedsPermission(session) {
  return needsPrewarehouseOutboundPermission(session);
}

function canWritePrewarehouseDailyNeeds(session) {
  return canWritePrewarehouseOutbound(session);
}

function appendParam(parts, key, value) {
  parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
}

function normalizeFilterInput(input = {}) {
  return {
    applicationStatus: normalizeApplicationStatusFilter(input.applicationStatus),
    shipNo: cleanText(input.shipNo),
    palletNo: cleanText(input.palletNo),
    q: cleanText(input.q),
  };
}

function buildDailyNeedsPath({
  warehouseId,
  applicationStatus = '',
  shipNo = '',
  palletNo = '',
  q = '',
  limit = LIST_PAGE_LIMIT,
  offset = 0,
} = {}) {
  const parts = [];
  appendParam(parts, 'warehouse_id', cleanText(warehouseId));
  const status = normalizeApplicationStatusFilter(applicationStatus);
  if (status) appendParam(parts, 'application_status', status);
  if (cleanText(shipNo)) appendParam(parts, 'ship_no', cleanText(shipNo));
  if (cleanText(palletNo)) appendParam(parts, 'pallet_no', cleanText(palletNo));
  if (cleanText(q)) appendParam(parts, 'q', cleanText(q));
  appendParam(parts, 'limit', limit);
  appendParam(parts, 'offset', offset);
  return `${DAILY_NEEDS_PATH}?${parts.join('&')}`;
}

function buildDailyNeedPath(needId) {
  return `${DAILY_NEEDS_PATH}/${encodeURIComponent(cleanText(needId))}`;
}

function buildDailyNeedHistoryPath(needId) {
  return `${buildDailyNeedPath(needId)}/history`;
}

function buildDailyNeedSiteStatusPath(needId) {
  return `${buildDailyNeedPath(needId)}/site-status`;
}

function buildDailyNeedAssignmentsPath(needId) {
  return `${buildDailyNeedPath(needId)}/assignments`;
}

function buildDailyNeedApplicationSubmitPath(needId) {
  return `${buildDailyNeedPath(needId)}/application/submit`;
}

function buildDeliveryResourcesPath(warehouseId) {
  return `${DELIVERY_RESOURCES_PATH}?warehouse_id=${encodeURIComponent(cleanText(warehouseId))}`;
}

function buildDeliveryWorkersPath(warehouseId) {
  return `${DELIVERY_WORKERS_PATH}?warehouse_id=${encodeURIComponent(cleanText(warehouseId))}`;
}

function isEditableApplicationStatus(value) {
  const status = normalizeApplicationStatus(value);
  return status === 'DRAFT' || status === 'REJECTED';
}

function decorateAssignment(raw, index) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const resourceName = cleanText(source.resource_name);
  const workerName = cleanText(source.worker_name);
  return {
    key: cleanText(source.resource_id) && cleanText(source.worker_id)
      ? `${cleanText(source.resource_id)}|${cleanText(source.worker_id)}`
      : `assignment-${index}`,
    index: index + 1,
    resource_id: cleanText(source.resource_id),
    worker_id: cleanText(source.worker_id),
    resource_name: resourceName,
    worker_name: workerName,
    resource_name_text: resourceName || '—',
    worker_name_text: workerName || '—',
  };
}

function decorateAssignments(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((item, index) => decorateAssignment(item, index));
}

function decorateDailyNeedApplication(raw, index = 0) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const status = normalizeApplicationStatus(source.status);
  const attemptNo = normalizeAttemptNo(source.attempt_no);
  const submittedBy = nullableText(source.submitted_by);
  const submittedAt = nullableText(source.submitted_at);
  const decidedBy = nullableText(source.decided_by);
  const decidedAt = nullableText(source.decided_at);
  return {
    key: nullableText(source.id) || `application-${index}`,
    id: nullableText(source.id),
    index: index + 1,
    attempt_no: attemptNo,
    attempt_no_text: attemptNoText(attemptNo),
    attempt_no_label: attemptNo === null ? '申请次数未知' : `第 ${attemptNo} 次申请`,
    status: status || null,
    status_text: applicationStatusLabel(status),
    status_class: `daily-status-${status ? status.toLowerCase() : 'unknown'}`,
    submitted_by: submittedBy,
    submitted_by_text: submittedBy || '—',
    submitted_at: submittedAt,
    submitted_at_text: submittedAt ? displayValue('submitted_at', submittedAt) : '—',
    decided_by: decidedBy,
    decided_by_text: decidedBy || '—',
    decided_at: decidedAt,
    decided_at_text: decidedAt ? displayValue('decided_at', decidedAt) : '—',
    decision_note: nullableText(source.decision_note),
    rejection_reason: nullableText(source.rejection_reason),
    assignments: decorateAssignments(source.assignments),
  };
}

function decorateDailyNeedApplications(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((item, index) => decorateDailyNeedApplication(item, index));
}

function decorateOutboundLink(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const orderId = nullableText(source.outbound_order_id);
  const orderStatus = cleanText(source.outbound_order_status).toUpperCase();
  const logisticsStatus = normalizeLogisticsStatus(source.outbound_logistics_status);
  const signedAt = nullableText(source.outbound_signed_at);
  const completedAt = nullableText(source.completed_at);
  return {
    linked: Boolean(orderId),
    order_id: orderId,
    order_status: orderStatus || null,
    order_status_text: orderStatus ? outboundStatusLabel(orderStatus) : '—',
    logistics_status: logisticsStatus || null,
    logistics_status_text: logisticsStatus
      ? (LOGISTICS_STATUS_LABELS[logisticsStatus] || logisticsStatus)
      : '—',
    signed_at: signedAt,
    signed_at_text: signedAt ? (formatBeijing(signedAt) || signedAt) : '未签收',
    manual_completed_at: completedAt,
    manual_completed_at_text: completedAt
      ? (formatBeijing(completedAt) || completedAt)
      : '—',
  };
}

function decorateDailyNeedItem(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const item = {};
  for (const field of DAILY_NEED_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(source, field)) {
      item[field] = source[field];
    }
  }
  item.id = cleanText(source.id);
  const status = normalizeApplicationStatus(source.application_status);
  item.application_status = status;
  item.application_status_text = applicationStatusLabel(status);
  item.application_status_class = `daily-status-${status ? status.toLowerCase() : 'unknown'}`;
  for (const field of [
    'ship_no',
    'section_no',
    'pallet_no',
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
    'submitted_by',
    'submitted_at',
    'decided_by',
    'decided_at',
    'rejection_reason',
    'created_at',
    'updated_at',
  ]) {
    item[`${field}_text`] = displayValue(field, source[field]);
  }
  return item;
}

function buildDetailSections(detail) {
  const source = detail && typeof detail === 'object' ? detail : {};
  return DETAIL_SECTIONS.map((section) => ({
    key: section.key,
    title: section.title,
    fields: section.fields.map((field) => ({
      key: field,
      label: FIELD_LABELS[field] || field,
      value: field === 'application_status'
        ? applicationStatusLabel(source.application_status)
        : displayValue(field, source[field]),
    })),
  }));
}

function decorateDailyNeedDetail(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw localError('日需详情返回格式不正确，请重试');
  }
  const detail = decorateDailyNeedItem(raw);
  detail.id = cleanText(raw.id);
  detail.outbound_order_id = nullableText(raw.outbound_order_id);
  detail.outbound_order_status = cleanText(raw.outbound_order_status).toUpperCase() || null;
  detail.outbound_logistics_status = normalizeLogisticsStatus(raw.outbound_logistics_status) || null;
  detail.outbound_signed_at = nullableText(raw.outbound_signed_at);
  detail.outbound_link = decorateOutboundLink(raw);
  detail.attempt_no = normalizeAttemptNo(raw.attempt_no);
  detail.attempt_no_text = attemptNoText(raw.attempt_no);
  detail.decision_note = nullableText(raw.decision_note);
  detail.applications = decorateDailyNeedApplications(raw.applications);
  detail.assignments = decorateAssignments(raw.assignments);
  detail.detail_sections = buildDetailSections(detail);
  return detail;
}

function normalizeDailyNeedsPage(payload, requestedOffset = 0) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.items)) {
    throw localError('日需列表返回格式不正确，请重试');
  }
  const total = Number(payload.total);
  const offset = Number(requestedOffset);
  if (!Number.isInteger(total) || total < 0 || !Number.isInteger(offset) || offset < 0) {
    throw localError('日需列表返回格式不正确，请重试');
  }
  const items = [];
  for (const raw of payload.items) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw localError('日需列表返回了无效记录，请重试');
    }
    const item = decorateDailyNeedItem(raw);
    if (!item.id) {
      throw localError('日需列表返回了无效记录，请重试');
    }
    items.push(item);
  }
  return {
    items,
    received: payload.items.length,
    total,
    offset,
  };
}

function mergeUniqueDailyNeeds(existing, incoming) {
  const seen = new Set();
  const result = [];
  for (const value of [
    ...(Array.isArray(existing) ? existing : []),
    ...(Array.isArray(incoming) ? incoming : []),
  ]) {
    const id = cleanText(value?.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push(value);
  }
  return result;
}

function emptySiteForm() {
  return {
    work_order_status: '',
    arrival_status: '',
    confirmation_status: '',
    confirmed_by: '',
    completed_at: '',
  };
}

function siteFormFromDetail(detail) {
  const form = emptySiteForm();
  for (const field of SITE_FIELDS) {
    const value = detail?.[field];
    form[field] = value === null || value === undefined ? '' : String(value);
  }
  return form;
}

function buildSiteStatusPayload(form) {
  const source = form && typeof form === 'object' ? form : {};
  const payload = {};
  for (const field of SITE_FIELDS) {
    const value = source[field];
    payload[field] = value === null || value === undefined ? '' : String(value);
  }
  return payload;
}

function isSiteField(field) {
  return SITE_FIELDS.includes(cleanText(field));
}

function normalizeDeliveryOptions(payload, warehouseId = '') {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.items)) {
    throw localError('基础资料返回格式不正确，请重试');
  }
  const expectedWarehouse = cleanText(warehouseId);
  const options = [];
  for (const raw of payload.items) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw localError('基础资料返回格式不正确，请重试');
    }
    const active = raw.is_active === true || raw.is_active === 1 || raw.is_active === '1';
    if (!active) continue;
    const itemWarehouse = cleanText(raw.warehouse_id);
    if (expectedWarehouse && itemWarehouse && itemWarehouse !== expectedWarehouse) continue;
    const id = cleanText(raw.id);
    const name = cleanText(raw.name);
    if (!id || !name) {
      throw localError('基础资料返回格式不正确，请重试');
    }
    options.push({ id, name });
  }
  return options;
}

function savedAssignmentsValid(detail) {
  if (!detail || !Array.isArray(detail.assignments) || !detail.assignments.length) {
    return false;
  }
  return detail.assignments.every((item) => (
    cleanText(item?.resource_id) && cleanText(item?.worker_id)
  ));
}

function buildAssignmentsPayload(rows) {
  const source = Array.isArray(rows) ? rows : [];
  if (!source.length) {
    return { payload: null, error: '请至少选择一组配送资源与配送员' };
  }
  const assignments = [];
  for (let index = 0; index < source.length; index += 1) {
    const row = source[index] && typeof source[index] === 'object' ? source[index] : {};
    const resourceId = cleanText(row.resourceId ?? row.resource_id);
    const workerId = cleanText(row.workerId ?? row.worker_id);
    if (!resourceId || !workerId) {
      return {
        payload: null,
        error: `第 ${index + 1} 组还未选齐配送资源与配送员`,
      };
    }
    assignments.push({
      resource_id: resourceId,
      worker_id: workerId,
    });
  }
  return { payload: { assignments }, error: '' };
}

function historyValueText(field, value) {
  if (value === null || value === undefined) return '空';
  if (Array.isArray(value)) {
    if (!value.length) return '空';
    const labels = value.map((entry) => {
      if (entry && typeof entry === 'object') {
        const resource = cleanText(entry.resource_name);
        const worker = cleanText(entry.worker_name);
        if (resource || worker) return `${resource || '资源'} / ${worker || '配送员'}`;
        return cleanText(entry.name) || cleanText(entry.id) || '一项';
      }
      return cleanText(entry) || '空';
    });
    return labels.join('、');
  }
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return '对象';
    }
  }
  if (isTimeField(field)) {
    const raw = cleanText(value);
    if (!raw) return '空';
    return formatBeijing(raw) || raw;
  }
  return cleanText(value) || '空';
}

function summarizeChanges(changes) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) return [];
  const keys = Object.keys(changes);
  if (!keys.length) return [];
  const onlyFromTo = keys.length === 2 && keys.includes('from') && keys.includes('to');
  if (onlyFromTo) {
    return [{
      key: 'from-to',
      text: `整体：${historyValueText('', changes.from)} → ${historyValueText('', changes.to)}`,
    }];
  }
  return keys.map((field) => {
    const change = changes[field];
    const label = FIELD_LABELS[field] || cleanText(field) || '字段';
    if (change && typeof change === 'object' && !Array.isArray(change)
      && (Object.prototype.hasOwnProperty.call(change, 'from')
        || Object.prototype.hasOwnProperty.call(change, 'to'))) {
      return {
        key: field,
        text: `${label}：${historyValueText(field, change.from)} → ${historyValueText(field, change.to)}`,
      };
    }
    return {
      key: field,
      text: `${label}：${historyValueText(field, change)}`,
    };
  });
}

function decorateHistoryEntry(raw, index = 0) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const type = cleanText(source.type);
  const fromStatus = cleanText(source.from_status);
  const toStatus = cleanText(source.to_status);
  const fromStatusLabel = fromStatus ? applicationStatusLabel(fromStatus) : '—';
  const toStatusLabel = toStatus ? applicationStatusLabel(toStatus) : '—';
  const changeItems = summarizeChanges(source.changes);
  return {
    key: cleanText(source.id) || `history-${index}`,
    id: cleanText(source.id),
    type,
    type_label: HISTORY_TYPE_LABELS[type] || '',
    actor_name: cleanText(source.actor_name),
    actor_name_text: cleanText(source.actor_name) || '—',
    at: cleanText(source.at),
    at_text: source.at ? (formatBeijing(source.at) || cleanText(source.at)) : '—',
    from_status: fromStatus,
    to_status: toStatus,
    from_status_text: fromStatus || '—',
    to_status_text: toStatus || '—',
    from_status_label: fromStatusLabel,
    to_status_label: toStatusLabel,
    status_transition_text: `${fromStatus || '—'} → ${toStatus || '—'}（${fromStatusLabel} → ${toStatusLabel}）`,
    changes: source.changes && typeof source.changes === 'object' ? source.changes : {},
    change_items: changeItems,
    changes_text: changeItems.length
      ? changeItems.map((item) => item.text).join('；')
      : '无字段变更',
  };
}

function sortHistoryAscending(items) {
  if (!Array.isArray(items)) return [];
  return items
    .map((item, index) => ({ item, index }))
    .sort((left, right) => {
      const leftTime = Date.parse(left.item?.at);
      const rightTime = Date.parse(right.item?.at);
      const leftValid = Number.isFinite(leftTime);
      const rightValid = Number.isFinite(rightTime);
      if (leftValid && rightValid && leftTime !== rightTime) return leftTime - rightTime;
      if (leftValid !== rightValid) return leftValid ? -1 : 1;
      const leftId = cleanText(left.item?.id);
      const rightId = cleanText(right.item?.id);
      if (/^\d+$/.test(leftId) && /^\d+$/.test(rightId)) {
        const leftNumber = Number(leftId);
        const rightNumber = Number(rightId);
        if (leftNumber !== rightNumber) return leftNumber - rightNumber;
      } else if (leftId !== rightId) {
        return leftId < rightId ? -1 : 1;
      }
      return left.index - right.index;
    })
    .map((entry, index) => decorateHistoryEntry(entry.item, index));
}

function normalizeHistoryPayload(payload) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.items)) {
    throw localError('日需历史返回格式不正确，请重试');
  }
  return sortHistoryAscending(payload.items.filter(
    (item) => item && typeof item === 'object' && !Array.isArray(item),
  ));
}

function describeDailyNeedError(error, fallback = '操作失败，请稍后重试') {
  const status = errorStatus(error);
  if (status === 401) return '登录已过期，请重新登录';
  if (status === 403) return '当前账号没有该作业权限';
  if (status === 404) return '日需记录不存在或不属于当前仓库，请返回列表重试';
  if (status === 409) return '日需记录已被其他操作更新，请刷新后重试';
  if (status === 400 || status === 422) return '提交内容不符合要求，请检查后重试';
  if (status === 0 && error?.local) return cleanText(error.message) || fallback;
  if (status === 0) return '网络连接失败，请检查网络后重试';
  if (status >= 500) return '服务暂时不可用，请稍后重试';
  return fallback;
}

function describeDailyNeedSaveError(error) {
  if (errorStatus(error) === 409) {
    return '保存冲突：日需记录已被其他操作更新，当前输入已保留，请核对后重试';
  }
  return describeDailyNeedError(error, '保存现场状态失败，请重试');
}

function errorPayload(error) {
  return error?.response?.data && typeof error.response.data === 'object'
    ? error.response.data
    : {};
}

function errorReason(error) {
  return cleanText(errorPayload(error).reason).toUpperCase();
}

function describeAssignmentSaveError(error) {
  const status = errorStatus(error);
  if (status === 409) {
    if (errorReason(error) === 'APPLICATION_LOCKED') {
      return '当前申请已锁定，不能修改资源安排，已刷新最新详情。';
    }
    return '当前申请状态已变化，不能修改资源安排，已刷新最新详情。';
  }
  if (status === 422) return '所选配送资源或配送员无效或已停用，请调整后重试。';
  return describeDailyNeedError(error, '保存资源安排失败，请重试');
}

function describeApplicationSubmitError(error) {
  const status = errorStatus(error);
  if (status === 409) {
    if (errorReason(error) === 'ASSIGNMENTS_REQUIRED') {
      return '请至少保存一组有效资源安排后再提交。';
    }
    return '当前申请状态已变化，不能提交，已刷新最新详情。';
  }
  if (status === 422) {
    return '资源安排已失效或信息不完整，已刷新最新详情，请核对后再提交。';
  }
  return describeDailyNeedError(error, '提交申请失败，请重试');
}

function isReadAccessError(error) {
  const status = errorStatus(error);
  return status === 401 || status === 403;
}

module.exports = {
  APPLICATION_STATUSES,
  APPLICATION_STATUS_LABELS,
  APPLICATION_STATUS_OPTIONS,
  DAILY_NEEDS_PATH,
  DELIVERY_RESOURCES_PATH,
  DELIVERY_WORKERS_PATH,
  DETAIL_SECTIONS,
  FIELD_LABELS,
  HISTORY_TYPE_LABELS,
  LIST_PAGE_LIMIT,
  SITE_FIELDS,
  applicationStatusLabel,
  buildAssignmentsPayload,
  buildDailyNeedApplicationSubmitPath,
  buildDailyNeedAssignmentsPath,
  buildDailyNeedHistoryPath,
  buildDailyNeedPath,
  buildDailyNeedSiteStatusPath,
  buildDailyNeedsPath,
  buildDetailSections,
  buildDeliveryResourcesPath,
  buildDeliveryWorkersPath,
  buildSiteStatusPayload,
  canWritePrewarehouseDailyNeeds,
  cleanText,
  decorateDailyNeedDetail,
  decorateDailyNeedItem,
  decorateDailyNeedApplication,
  decorateDailyNeedApplications,
  decorateOutboundLink,
  describeDailyNeedError,
  describeDailyNeedSaveError,
  describeApplicationSubmitError,
  describeAssignmentSaveError,
  displayValue,
  emptySiteForm,
  hasPrewarehouseDailyNeedsAccess,
  isEditableApplicationStatus,
  isReadAccessError,
  isSiteField,
  mergeUniqueDailyNeeds,
  needsPrewarehouseDailyNeedsPermission,
  normalizeApplicationStatus,
  normalizeApplicationStatusFilter,
  normalizeDailyNeedsPage,
  normalizeDeliveryOptions,
  normalizeFilterInput,
  normalizeHistoryPayload,
  savedAssignmentsValid,
  siteFormFromDetail,
  sortHistoryAscending,
  summarizeChanges,
};

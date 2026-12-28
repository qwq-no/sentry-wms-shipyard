const DAILY_NEEDS_SUMMARY_PATH = '/shipyard/prewarehouse/daily-needs/summary';

const APPLICATION_STATUS_DEFINITIONS = Object.freeze([
  Object.freeze({ key: 'DRAFT', label: '草稿' }),
  Object.freeze({ key: 'PENDING', label: '待审批' }),
  Object.freeze({ key: 'APPROVED', label: '已批准' }),
  Object.freeze({ key: 'REJECTED', label: '已驳回' }),
]);

const APPROVED_PROGRESS_DEFINITIONS = Object.freeze([
  Object.freeze({ key: 'UNLINKED', label: '待关联出库' }),
  Object.freeze({ key: 'PENDING', label: '出库待确认' }),
  Object.freeze({ key: 'PARTIAL', label: '部分确认待继续' }),
  Object.freeze({ key: 'COMPLETED_NOT_LOADED', label: '待装车' }),
  Object.freeze({ key: 'COMPLETED_LOADED', label: '待发运' }),
  Object.freeze({ key: 'COMPLETED_SHIPPED', label: '待交接' }),
  Object.freeze({ key: 'COMPLETED_HANDED_OVER', label: '待签收' }),
  Object.freeze({ key: 'COMPLETED_SIGNED', label: '已签收' }),
]);

function cleanText(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function normalizeDailyNeedsWarehouseId(value) {
  const text = cleanText(value);
  if (!/^[1-9]\d*$/.test(text)) return null;
  const number = Number(text);
  return Number.isSafeInteger(number) ? text : null;
}

function buildDailyNeedsSummaryPath(warehouseId) {
  const currentWarehouseId = normalizeDailyNeedsWarehouseId(warehouseId);
  if (!currentWarehouseId) throw new Error('当前仓库无效，请重试');
  return `${DAILY_NEEDS_SUMMARY_PATH}?warehouse_id=${encodeURIComponent(currentWarehouseId)}`;
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function readCountGroup(raw, definitions) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('日需待办汇总数据不完整，请重试');
  }
  const counts = {};
  for (const definition of definitions) {
    if (!Object.prototype.hasOwnProperty.call(raw, definition.key)
      || !isCount(raw[definition.key])) {
      throw new Error('日需待办汇总数据不完整，请重试');
    }
    counts[definition.key] = raw[definition.key];
  }
  return counts;
}

function sumCounts(counts, definitions) {
  return definitions.reduce((sum, definition) => sum + counts[definition.key], 0);
}

function buildSummaryCards(definitions, counts) {
  return definitions.map((definition) => ({
    key: definition.key,
    label: definition.label,
    count: counts[definition.key],
  }));
}

function emptyDailyNeedsSummaryState() {
  const zeroApplications = {};
  for (const definition of APPLICATION_STATUS_DEFINITIONS) {
    zeroApplications[definition.key] = 0;
  }
  const zeroProgress = {};
  for (const definition of APPROVED_PROGRESS_DEFINITIONS) {
    zeroProgress[definition.key] = 0;
  }
  return {
    dailySummaryLoading: false,
    dailySummaryError: '',
    dailySummaryReady: false,
    dailySummaryStale: false,
    dailySummaryEmpty: false,
    dailySummaryProgressEmpty: false,
    dailySummaryTotal: 0,
    dailySummaryApprovedTotal: 0,
    dailySummaryApplicationCards: buildSummaryCards(
      APPLICATION_STATUS_DEFINITIONS,
      zeroApplications,
    ),
    dailySummaryProgressCards: buildSummaryCards(
      APPROVED_PROGRESS_DEFINITIONS,
      zeroProgress,
    ),
  };
}

function normalizeDailyNeedsSummary(payload, warehouseId) {
  const currentWarehouseId = normalizeDailyNeedsWarehouseId(warehouseId);
  if (!currentWarehouseId) throw new Error('当前仓库无效，请重试');
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('日需待办汇总返回格式不正确，请重试');
  }
  if (!Number.isSafeInteger(payload.warehouse_id) || payload.warehouse_id <= 0
    || String(payload.warehouse_id) !== currentWarehouseId) {
    throw new Error('日需待办汇总不属于当前仓库，请重试');
  }
  if (!isCount(payload.total)) {
    throw new Error('日需待办汇总数据不完整，请重试');
  }
  const applicationStatus = readCountGroup(
    payload.application_status,
    APPLICATION_STATUS_DEFINITIONS,
  );
  const approvedProgress = readCountGroup(
    payload.approved_outbound_progress,
    APPROVED_PROGRESS_DEFINITIONS,
  );
  if (sumCounts(applicationStatus, APPLICATION_STATUS_DEFINITIONS) !== payload.total) {
    throw new Error('日需待办汇总的申请状态合计不一致，请重试');
  }
  if (sumCounts(approvedProgress, APPROVED_PROGRESS_DEFINITIONS)
    !== applicationStatus.APPROVED) {
    throw new Error('日需待办汇总的配送进度合计不一致，请重试');
  }
  return {
    warehouse_id: currentWarehouseId,
    total: payload.total,
    application_status: applicationStatus,
    approved_outbound_progress: approvedProgress,
    application_cards: buildSummaryCards(APPLICATION_STATUS_DEFINITIONS, applicationStatus),
    progress_cards: buildSummaryCards(APPROVED_PROGRESS_DEFINITIONS, approvedProgress),
    approved_total: applicationStatus.APPROVED,
    empty: payload.total === 0,
    progress_empty: applicationStatus.APPROVED === 0,
  };
}

async function loadDailyNeedsSummary({
  requestFn,
  warehouseId,
  isCurrent = () => true,
} = {}) {
  if (typeof requestFn !== 'function') {
    throw new Error('日需待办汇总加载失败，请重试');
  }
  const path = buildDailyNeedsSummaryPath(warehouseId);
  const payload = await requestFn({ method: 'GET', path });
  if (!isCurrent()) return null;
  return normalizeDailyNeedsSummary(payload, warehouseId);
}

function describeDailyNeedsSummaryError(error) {
  const statusCode = Number(error?.statusCode);
  if (statusCode === 401) return '登录状态已失效，请重新登录';
  if (statusCode === 403) return '当前账号没有该作业权限';
  return cleanText(error?.message) || '日需待办汇总加载失败，请重试';
}

module.exports = {
  APPLICATION_STATUS_DEFINITIONS,
  APPROVED_PROGRESS_DEFINITIONS,
  DAILY_NEEDS_SUMMARY_PATH,
  buildDailyNeedsSummaryPath,
  buildSummaryCards,
  describeDailyNeedsSummaryError,
  emptyDailyNeedsSummaryState,
  loadDailyNeedsSummary,
  normalizeDailyNeedsSummary,
  normalizeDailyNeedsWarehouseId,
};

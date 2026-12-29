const {
  LIST_PAGE_LIMIT,
  LOGISTICS_STATUS_LABELS,
  buildOutboundOrdersPath,
  cleanText,
  decorateLogisticsOrder,
  normalizeLogisticsListPage,
  normalizeLogisticsStatus,
} = require('./prewarehouse-outbound-logistics');
const { mergeUniqueOutboundOrders } = require('./prewarehouse-outbound');

const OUTBOUND_TODO_STATUSES = Object.freeze([
  'NOT_LOADED',
  'LOADED',
  'SHIPPED',
  'HANDED_OVER',
]);

const OUTBOUND_TODO_DEFINITIONS = Object.freeze(
  OUTBOUND_TODO_STATUSES.map((key) => Object.freeze({
    key,
    label: LOGISTICS_STATUS_LABELS[key],
  })),
);

function countNumber(value) {
  const count = Number(value);
  return Number.isFinite(count) && count >= 0 ? count : 0;
}

function buildOutboundCountCards(counts = {}) {
  const source = counts && typeof counts === 'object' ? counts : {};
  return OUTBOUND_TODO_DEFINITIONS.map((definition) => ({
    ...definition,
    count: countNumber(source[definition.key]),
  }));
}

function emptyOutboundCountState() {
  return {
    outboundCountLoading: false,
    outboundCountError: '',
    outboundCountReady: false,
    outboundCountStale: false,
    outboundCountEmpty: false,
    outboundCountCards: buildOutboundCountCards(),
    outboundCountTotal: 0,
  };
}

function summarizeOutboundCounts(orders) {
  const counts = {};
  for (const status of OUTBOUND_TODO_STATUSES) counts[status] = 0;
  for (const order of Array.isArray(orders) ? orders : []) {
    if (cleanText(order?.status).toUpperCase() !== 'COMPLETED') continue;
    if (order?.withdrawn === true) continue;
    const status = normalizeLogisticsStatus(order?.logistics_status);
    if (!Object.prototype.hasOwnProperty.call(counts, status)) continue;
    counts[status] += 1;
  }
  const total = OUTBOUND_TODO_STATUSES.reduce(
    (sum, status) => sum + counts[status],
    0,
  );
  return {
    counts,
    cards: buildOutboundCountCards(counts),
    total,
    empty: total === 0,
  };
}

async function loadCompletedLogisticsOrders({
  requestFn,
  warehouseId,
  isCurrent = () => true,
} = {}) {
  if (typeof requestFn !== 'function') {
    throw new Error('物流待办数加载失败，请重试');
  }
  const currentWarehouseId = cleanText(warehouseId);
  const collected = [];
  let requestedOffset = 0;
  let receivedCount = 0;
  let total = 0;
  let reachedEnd = false;
  for (let pageNo = 0; pageNo < 1000; pageNo += 1) {
    const payload = await requestFn({
      path: buildOutboundOrdersPath({
        warehouseId: currentWarehouseId,
        status: 'COMPLETED',
        limit: LIST_PAGE_LIMIT,
        offset: requestedOffset,
      }),
    });
    if (!isCurrent()) return null;
    const page = normalizeLogisticsListPage(payload, requestedOffset);
    total = page.total;
    if (!page.orders.length) {
      reachedEnd = true;
      break;
    }
    for (const raw of page.orders) {
      if (cleanText(raw?.status).toUpperCase() !== 'COMPLETED') continue;
      if (cleanText(raw?.warehouse_id) !== currentWarehouseId) {
        throw new Error('返回的出库单不属于当前仓库，请重试');
      }
      collected.push(decorateLogisticsOrder(raw));
    }
    requestedOffset += page.orders.length;
    receivedCount += page.orders.length;
    if (requestedOffset >= total) {
      reachedEnd = true;
      break;
    }
  }
  if (!reachedEnd || requestedOffset < total || receivedCount !== total) {
    throw new Error('出库单列表未读取完整，请重试');
  }
  const orders = mergeUniqueOutboundOrders([], collected);
  if (orders.length !== collected.length) {
    throw new Error('出库单列表未读取完整，请重试');
  }
  return orders;
}

function describeOutboundCountError(error) {
  if (Number(error?.statusCode) === 403) {
    return '当前账号没有该作业权限';
  }
  return cleanText(error?.message) || '物流待办数加载失败，请重试';
}

module.exports = {
  LIST_PAGE_LIMIT,
  OUTBOUND_TODO_DEFINITIONS,
  OUTBOUND_TODO_STATUSES,
  buildOutboundCountCards,
  describeOutboundCountError,
  emptyOutboundCountState,
  loadCompletedLogisticsOrders,
  summarizeOutboundCounts,
};

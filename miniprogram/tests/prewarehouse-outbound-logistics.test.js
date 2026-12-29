const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  ACTION_DEFINITIONS,
  ACTION_FLAGS,
  buildLogisticsActionPath,
  buildLogisticsActionPayload,
  decorateLogisticsDetail,
  decorateLogisticsOrder,
  deriveLogisticsActions,
  describeLogisticsError,
  filterLogisticsOrders,
  generateClientRequestId,
  isLogisticsActionAvailable,
  newestHistory,
  reconcilePendingAction,
} = require('../utils/prewarehouse-outbound-logistics');
const {
  installMock,
  instantiate,
  loadPage,
} = require('./page-harness');

const ORDERS_PATH = '/shipyard/prewarehouse/outbound-orders';
const ORDER_ID = 'order-logistics-187';
const WAREHOUSE_ID = 11;
const SESSION_WRITE = {
  warehouseId: WAREHOUSE_ID,
  user: {
    role: 'OUTBOUND',
    username: 'outbound-187',
    allowed_pages: ['dashboard', 'shipyard-outbound'],
  },
};
const SESSION_READ = {
  warehouseId: WAREHOUSE_ID,
  user: {
    role: 'VIEWER',
    username: 'viewer-187',
    allowed_pages: ['shipyard-outbound'],
  },
};
const STATUSES = ['NOT_LOADED', 'LOADED', 'SHIPPED', 'HANDED_OVER', 'SIGNED'];
const STATUS_LABELS = {
  NOT_LOADED: '待装车',
  LOADED: '待发运',
  SHIPPED: '待交接',
  HANDED_OVER: '待签收',
  SIGNED: '已签收',
};

const clone = (value) => JSON.parse(JSON.stringify(value));
const eventOf = (dataset) => ({ currentTarget: { dataset } });
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

function makeLine(lineId, overrides = {}) {
  return {
    line_id: lineId,
    order_id: ORDER_ID,
    line_no: 1,
    ship_no: 'H-187',
    pallet_no: 'P-187',
    material_spec: null,
    requested_quantity: '6.0000',
    fulfilled_quantity: '6.0000',
    remaining_quantity: '0.0000',
    status: 'COMPLETED',
    confirmations: [],
    allocations: [],
    ...overrides,
  };
}

const LINE_1 = makeLine('logistics-line-1');
const LINE_2 = makeLine('logistics-line-2', {
  line_no: 2,
  ship_no: 'H-188',
  pallet_no: null,
  material_spec: '规格乙',
  requested_quantity: '10.0000',
  fulfilled_quantity: '10.0000',
});

function loadingRecord(id, overrides = {}) {
  return {
    loading_id: id,
    client_request_id: `key-${id}`,
    notes: '已装车',
    loaded_by: '装车员',
    loaded_at: '2026-12-28T01:00:00Z',
    voided_by: null,
    voided_at: null,
    void_reason: null,
    ...overrides,
  };
}

function logisticsRecord(stage, id, overrides = {}) {
  const defaults = {
    SHIPPED: {
      counterparty: null,
      notes: '已发运',
      confirmed_by: '发运员',
      confirmed_at: '2026-12-28T02:00:00Z',
    },
    HANDED_OVER: {
      counterparty: '承运方',
      notes: '已交接',
      confirmed_by: '交接员',
      confirmed_at: '2026-12-28T03:00:00Z',
    },
    SIGNED: {
      counterparty: '收货方',
      notes: '已签收',
      confirmed_by: '签收员',
      confirmed_at: '2026-12-28T04:00:00Z',
    },
  }[stage];
  return {
    logistics_id: id,
    stage,
    client_request_id: `key-${id}`,
    ...defaults,
    voided_by: null,
    voided_at: null,
    void_reason: null,
    ...overrides,
  };
}

function refreshStatuses(detail) {
  detail.loading_status = detail.loading ? 'LOADED' : 'NOT_LOADED';
  detail.shipment_status = detail.shipment ? 'SHIPPED' : 'NOT_SHIPPED';
  detail.handover_status = detail.handover
    ? 'HANDED_OVER' : 'NOT_HANDED_OVER';
  detail.signoff_status = detail.signoff ? 'SIGNED' : 'NOT_SIGNED';
  if (detail.signoff) detail.logistics_status = 'SIGNED';
  else if (detail.handover) detail.logistics_status = 'HANDED_OVER';
  else if (detail.shipment) detail.logistics_status = 'SHIPPED';
  else if (detail.loading) detail.logistics_status = 'LOADED';
  else detail.logistics_status = 'NOT_LOADED';
  return detail;
}

function makeDetail(status = 'NOT_LOADED', overrides = {}) {
  const orderId = overrides.order_id || ORDER_ID;
  const detail = {
    order_id: orderId,
    warehouse_id: WAREHOUSE_ID,
    source_document_no: 'SRC-187',
    status: 'COMPLETED',
    loading: null,
    loading_history: [],
    shipment: null,
    shipment_history: [],
    handover: null,
    handover_history: [],
    signoff: null,
    signoff_history: [],
    requested_quantity_total: '16.0000',
    fulfilled_quantity_total: '16.0000',
    remaining_quantity_total: '0.0000',
    created_by: '计划员',
    created_at: '2026-12-28T00:00:00Z',
    lines: [clone({ ...LINE_1, order_id: orderId }), clone({ ...LINE_2, order_id: orderId })],
    confirmations: [],
    allocations: [],
    photos: [],
    ...overrides,
  };
  if (['LOADED', 'SHIPPED', 'HANDED_OVER', 'SIGNED'].includes(status)) {
    detail.loading = loadingRecord('loading-live');
    detail.loading_history = [detail.loading];
  }
  if (['SHIPPED', 'HANDED_OVER', 'SIGNED'].includes(status)) {
    detail.shipment = logisticsRecord('SHIPPED', 'shipment-live');
    detail.shipment_history = [detail.shipment];
  }
  if (['HANDED_OVER', 'SIGNED'].includes(status)) {
    detail.handover = logisticsRecord('HANDED_OVER', 'handover-live');
    detail.handover_history = [detail.handover];
  }
  if (status === 'SIGNED') {
    detail.signoff = logisticsRecord('SIGNED', 'signoff-live');
    detail.signoff_history = [detail.signoff];
  }
  refreshStatuses(detail);
  return detail;
}

const ACTION_BY_SUFFIX = {
  '/loading': 'loading',
  '/unload': 'unload',
  '/shipment/void': 'void-shipment',
  '/handover/void': 'void-handover',
  '/shipment': 'shipment',
  '/handover': 'handover',
  '/signoff': 'signoff',
};

function actionFromOptions(options) {
  const pathname = new URL(`http://localhost${options.path}`).pathname;
  const prefix = `${ORDERS_PATH}/${ORDER_ID}`;
  if (!pathname.startsWith(prefix)) return '';
  const suffix = pathname.slice(prefix.length);
  return ACTION_BY_SUFFIX[suffix] || '';
}

function serverTimestamp(seq) {
  return `2026-12-28T06:00:${String(seq).padStart(2, '0')}Z`;
}

// Minimal faithful in-memory B184 server for page tests. It does not replace
// backend tests: it only mirrors the documented read/write response shape so
// the page's successful creation, replay, void and re-sign branches can run.
function applyServerAction(state, action, payload) {
  const detail = state.detail;
  const definition = ACTION_DEFINITIONS[action];
  assert.ok(definition, action);
  if (definition.kind === 'create') {
    const field = action === 'loading' ? 'loading' : action;
    const historyKey = `${field}_history`;
    if (detail[historyKey].some((item) => (
      item.client_request_id === payload.client_request_id
    ))) {
      state.lastStatus = 200;
      state.statuses.push(200);
      return clone(detail);
    }
    state.seq += 1;
    const timestamp = serverTimestamp(state.seq);
    let record;
    if (action === 'loading') {
      record = {
        loading_id: `loading-${state.seq}`,
        client_request_id: payload.client_request_id,
        notes: payload.notes ?? null,
        loaded_by: '现场员',
        loaded_at: timestamp,
        voided_by: null,
        voided_at: null,
        void_reason: null,
      };
    } else {
      const stage = {
        shipment: 'SHIPPED',
        handover: 'HANDED_OVER',
        signoff: 'SIGNED',
      }[action];
      record = {
        logistics_id: `${action}-${state.seq}`,
        stage,
        client_request_id: payload.client_request_id,
        counterparty: payload.counterparty ?? null,
        notes: payload.notes ?? null,
        confirmed_by: '现场员',
        confirmed_at: timestamp,
        voided_by: null,
        voided_at: null,
        void_reason: null,
      };
    }
    detail[historyKey].push(record);
    detail[field] = record;
    refreshStatuses(detail);
    state.lastStatus = 201;
    state.statuses.push(201);
    return clone(detail);
  }
  const mapping = {
    unload: ['loading', 'loading_history'],
    'void-shipment': ['shipment', 'shipment_history'],
    'void-handover': ['handover', 'handover_history'],
  };
  const [field, historyKey] = mapping[action];
  const live = detail[field];
  assert.ok(live, `no live ${field} to void`);
  state.seq += 1;
  const historyRecord = detail[historyKey].find((item) => (
    (item.loading_id || item.logistics_id) === (live.loading_id || live.logistics_id)
  ));
  for (const record of [live, historyRecord]) {
    if (!record) continue;
    record.voided_by = '现场员';
    record.voided_at = serverTimestamp(state.seq);
    record.void_reason = payload.reason;
  }
  detail[field] = null;
  refreshStatuses(detail);
  state.lastStatus = 200;
  state.statuses.push(200);
  return clone(detail);
}

function createStateBackend(initialDetail = makeDetail()) {
  const state = {
    detail: clone(initialDetail),
    seq: 0,
    statuses: [],
    lastStatus: null,
    orders: null,
    beforePost: null,
  };
  async function handler(options) {
    const url = new URL(`http://localhost${options.path}`);
    if ((options.method || 'GET') === 'GET' && url.pathname === ORDERS_PATH) {
      const warehouseId = Number(url.searchParams.get('warehouse_id'));
      const status = url.searchParams.get('status') || '';
      const limit = Number(url.searchParams.get('limit') || 50);
      const offset = Number(url.searchParams.get('offset') || 0);
      const source = state.orders || [state.detail];
      const matched = source.filter((order) => (
        Number(order.warehouse_id) === warehouseId
        && (!status || order.status === status)
      ));
      return {
        warehouse_id: warehouseId,
        orders: clone(matched.slice(offset, offset + limit)),
        total: matched.length,
        limit,
        offset,
      };
    }
    if ((options.method || 'GET') === 'GET'
      && url.pathname === `${ORDERS_PATH}/${state.detail.order_id}`) {
      return clone(state.detail);
    }
    if (options.method === 'POST') {
      const action = actionFromOptions(options);
      if (state.beforePost) {
        await state.beforePost({
          action,
          payload: options.data,
          state,
        });
      }
      return applyServerAction(state, action, options.data);
    }
    throw new Error(`unexpected request ${options.method || 'GET'} ${options.path}`);
  }
  return { state, handler };
}

function setupPage(handler, { session = SESSION_WRITE } = {}) {
  const calls = [];
  const toasts = [];
  const navigations = [];
  let currentSession = clone(session);
  let stopPullDownCount = 0;
  installMock('utils/session.js', {
    requireSession: () => currentSession,
    saveSession: (next) => {
      currentSession = next;
      return next;
    },
    clearSession: () => {},
  });
  installMock('utils/request.js', {
    request: async (options) => {
      calls.push(options);
      return handler(options);
    },
    upload: async () => {
      throw new Error('M187 must not upload');
    },
  });
  global.wx = {
    showToast: (options) => toasts.push(options),
    navigateTo: (options) => navigations.push(options),
    reLaunch: (options) => navigations.push(options),
    stopPullDownRefresh: () => {
      stopPullDownCount += 1;
    },
  };
  const page = instantiate(loadPage('pages/prewarehouse-outbound-logistics/index.js'));
  const loadResult = page.onLoad();
  return {
    page,
    calls,
    toasts,
    navigations,
    loadResult,
    getSession: () => currentSession,
    setSession: (next) => {
      currentSession = clone(next);
    },
    stopPullDownCount: () => stopPullDownCount,
  };
}

function postCalls(calls) {
  return calls.filter((options) => options.method === 'POST');
}

function listCalls(calls) {
  return calls.filter((options) => (
    (options.method || 'GET') === 'GET'
    && new URL(`http://localhost${options.path}`).pathname === ORDERS_PATH
  ));
}

function detailCalls(calls) {
  return calls.filter((options) => (
    (options.method || 'GET') === 'GET'
    && new URL(`http://localhost${options.path}`).pathname.startsWith(`${ORDERS_PATH}/`)
  ));
}

function actionFlags(data) {
  return {
    canConfirmLoading: data.canConfirmLoading,
    canConfirmShipment: data.canConfirmShipment,
    canVoidLoading: data.canVoidLoading,
    canRegisterHandover: data.canRegisterHandover,
    canVoidShipment: data.canVoidShipment,
    canRegisterSignoff: data.canRegisterSignoff,
    canVoidHandover: data.canVoidHandover,
    canVoidSignoff: data.canVoidSignoff,
  };
}

function expectedFlags(status) {
  return {
    canConfirmLoading: status === 'NOT_LOADED',
    canConfirmShipment: status === 'LOADED',
    canVoidLoading: status === 'LOADED',
    canRegisterHandover: status === 'SHIPPED',
    canVoidShipment: status === 'SHIPPED',
    canRegisterSignoff: status === 'HANDED_OVER',
    canVoidHandover: status === 'HANDED_OVER',
    canVoidSignoff: false,
  };
}

function httpError(status, message, data = {}) {
  const error = new Error(message);
  error.statusCode = status;
  error.response = {
    statusCode: status,
    data: { message, ...data },
  };
  if (status === 0) error.networkError = true;
  return error;
}

async function openOrder(context, orderId = ORDER_ID) {
  await context.page.onShow();
  await context.page.openDetail(orderId);
  return context;
}

async function submitThroughPage(page, action, values = {}) {
  page.openActionForm(eventOf({ action }));
  assert.equal(page.data.formAction, action, `form opens for ${action}`);
  if (Object.prototype.hasOwnProperty.call(values, 'counterparty')) {
    page.onFormCounterpartyInput({ detail: { value: values.counterparty } });
  }
  if (Object.prototype.hasOwnProperty.call(values, 'notes')) {
    page.onFormNotesInput({ detail: { value: values.notes } });
  }
  if (Object.prototype.hasOwnProperty.call(values, 'reason')) {
    page.onFormReasonInput({ detail: { value: values.reason } });
  }
  return page.submitAction();
}

test('M187 permissions: warehouse and confirmed shipyard-outbound grant gate all business reads', async () => {
  for (const session of [
    { warehouseId: 0, user: { role: 'ADMIN', allowed_pages: ['shipyard-outbound'] } },
    { warehouseId: WAREHOUSE_ID, user: { role: 'ADMIN', allowed_pages: ['dashboard'] } },
    { warehouseId: WAREHOUSE_ID, user: { role: 'VIEWER', allowed_pages: [] } },
  ]) {
    const context = setupPage(async () => {
      throw new Error('no business request is allowed without access');
    }, { session });
    assert.equal(context.loadResult, undefined);
    await context.page.onShow();
    assert.equal(context.calls.length, 0);
    assert.equal(context.page.data.canUse, false);
    assert.equal(context.page.data.permissionLoading, false);
    assert.ok(context.page.data.accessError);
  }

  const readBackend = createStateBackend(makeDetail('SIGNED'));
  const read = setupPage(readBackend.handler, { session: SESSION_READ });
  assert.equal(read.calls.length, 0, 'nothing loads in onLoad for explicit grants');
  await read.page.onShow();
  assert.equal(read.page.data.canUse, true);
  assert.equal(read.page.data.canWrite, false);
  assert.equal(listCalls(read.calls).length, 1);
  await read.page.openDetail(ORDER_ID);
  assert.equal(read.page.data.detail.logistics_status, 'SIGNED');
  assert.equal(read.page.data.canWriteActions, false);
  assert.deepEqual(actionFlags(read.page.data), expectedFlags('__none__'));
  read.page.openActionForm(eventOf({ action: 'void-signoff' }));
  assert.equal(read.page.data.formAction, '');
  assert.equal(postCalls(read.calls).length, 0);
});

test('M187 missing allowed_pages confirms /auth/me only, then loads if granted and never loads if denied', async () => {
  const authGate = deferred();
  let mode = 'outbound';
  const backend = createStateBackend(makeDetail());
  const handler = async (options) => {
    if (options.path === '/auth/me') return authGate.promise;
    return backend.handler(options);
  };
  const missing = {
    warehouseId: WAREHOUSE_ID,
    user: { role: 'OUTBOUND', username: 'missing-187' },
  };
  const context = setupPage(handler, { session: missing });
  assert.equal(context.page.data.permissionLoading, true);
  await Promise.resolve();
  assert.deepEqual(context.calls.map((call) => call.path), ['/auth/me']);
  assert.equal(listCalls(context.calls).length, 0);
  authGate.resolve({ allowed_pages: ['dashboard', 'shipyard-outbound'] });
  await context.loadResult;
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(context.page.data.canUse, true);
  assert.equal(context.calls[0].path, '/auth/me');
  assert.equal(listCalls(context.calls).length, 1);
  assert.equal(context.getSession().user.allowed_pages.includes('shipyard-outbound'), true);

  mode = 'denied';
  const denied = setupPage(async (options) => {
    if (options.path === '/auth/me') {
      return { allowed_pages: ['dashboard'] };
    }
    throw new Error('denied page must not issue business requests');
  }, { session: missing });
  await denied.loadResult;
  assert.equal(denied.page.data.canUse, false);
  assert.equal(denied.page.data.permissionLoading, false);
  assert.equal(denied.calls.length, 1);
  assert.equal(denied.calls[0].path, '/auth/me');
  assert.ok(String(mode));
});

test('M187 list traverses every COMPLETED page with limit 200, then filters locally over all 205 rows', async () => {
  const orders = [];
  for (let index = 0; index < 205; index += 1) {
    const status = STATUSES[index % STATUSES.length];
    orders.push(makeDetail(status, {
      order_id: `order-187-${String(index).padStart(3, '0')}`,
      source_document_no: `SRC-${index}`,
    }));
  }
  const calls = [];
  const snapshots = [];
  const context = setupPage(async (options) => {
    const url = new URL(`http://localhost${options.path}`);
    const status = url.searchParams.get('status') || '';
    const matched = orders.filter((order) => (
      order.status === 'COMPLETED' && (!status || order.status === status)
    ));
    const limit = Number(url.searchParams.get('limit'));
    const offset = Number(url.searchParams.get('offset'));
    calls.push({ status, limit, offset });
    return {
      warehouse_id: WAREHOUSE_ID,
      orders: clone(matched.slice(offset, offset + limit)),
      total: matched.length,
      limit,
      offset,
    };
  });
  await context.page.onShow();
  assert.deepEqual(calls, [
    { status: 'COMPLETED', limit: 200, offset: 0 },
    { status: 'COMPLETED', limit: 200, offset: 200 },
  ]);
  assert.equal(context.page.data.orders.length, 205);
  assert.equal(context.page.data.total, 205);
  assert.equal(context.page.data.filteredOrders.length, 205);
  const initial = context.page.data.orders.map((order) => ({
    order_id: order.order_id,
    status: order.logistics_status,
  }));
  assert.equal(initial.every((order) => STATUSES.includes(order.status)), true);
  assert.equal(initial.filter((order) => order.status === 'SIGNED').length, 41);

  const before = context.page.data.filterOptions.map((option) => ({
    value: option.value,
    count: option.count,
  }));
  assert.deepEqual(before, [
    { value: '', count: 205 },
    { value: 'NOT_LOADED', count: 41 },
    { value: 'LOADED', count: 41 },
    { value: 'SHIPPED', count: 41 },
    { value: 'HANDED_OVER', count: 41 },
    { value: 'SIGNED', count: 41 },
  ]);
  for (const status of ['', ...STATUSES]) {
    context.page.onStatusFilterTap(eventOf({ value: status }));
    const expected = filterLogisticsOrders(context.page.data.orders, status);
    assert.equal(context.page.data.filteredOrders.length, expected.length, status);
    assert.ok(context.page.data.filteredOrders.every((order) => (
      order.status === 'COMPLETED'
      && order.warehouse_id === WAREHOUSE_ID
      && (!status || order.logistics_status === status)
    )));
    assert.equal(context.page.data.orders.length, 205);
    assert.deepEqual(
      context.page.data.filterOptions.map((option) => option.count),
      [205, 41, 41, 41, 41, 41],
    );
    snapshots.push(context.page.data.filteredOrders.map((order) => order.order_id));
  }
  assert.equal(new Set(snapshots.flat()).size, 205);
  assert.equal(calls.length, 2, 'switching local filters sends no network request');
});

test('M187 list empty state and labels cover all five total logistics statuses without recomputation', async () => {
  const empty = setupPage(async (options) => {
    assert.equal(new URL(`http://localhost${options.path}`).searchParams.get('status'), 'COMPLETED');
    return { warehouse_id: WAREHOUSE_ID, orders: [], total: 0, limit: 200, offset: 0 };
  });
  await empty.page.onShow();
  assert.equal(empty.page.data.orders.length, 0);
  assert.equal(empty.page.data.filteredOrders.length, 0);
  assert.equal(empty.page.data.total, 0);
  assert.equal(empty.page.data.listLoading, false);
  assert.equal(empty.page.data.listError, '');
  assert.deepEqual(
    empty.page.data.filterOptions.map((option) => option.count),
    [0, 0, 0, 0, 0, 0],
  );

  const orders = STATUSES.map((status, index) => makeDetail(status, {
    order_id: `order-summary-${index}`,
  }));
  const context = setupPage(async () => ({
    warehouse_id: WAREHOUSE_ID,
    orders: clone(orders),
    total: orders.length,
    limit: 200,
    offset: 0,
  }));
  await context.page.onShow();
  for (const [index, order] of context.page.data.orders.entries()) {
    const status = STATUSES[index];
    assert.equal(order.logistics_status, status);
    assert.equal(order.logistics_status_text, STATUS_LABELS[status]);
    if (status === 'NOT_LOADED') {
      assert.equal(order.current_confirmed_by_text, '—');
      assert.equal(order.current_counterparty_text, '—');
      assert.equal(order.current_time_text, '—');
    } else {
      assert.notEqual(order.current_confirmed_by_text, '—');
      assert.notEqual(order.current_time_text, '—');
    }
  }
  assert.equal(context.page.data.orders[2].loading_status, 'LOADED');
  assert.equal(context.page.data.orders[2].logistics_status, 'SHIPPED');
  assert.equal(context.page.data.orders[4].current_counterparty_text, '收货方');
});

test('M187 detail decorates read-only lines, current loading attribution, live records and descending history', async () => {
  const raw = makeDetail('SIGNED');
  const oldLoading = loadingRecord('loading-old', {
    notes: '首次装车',
    loaded_at: '2026-12-28T00:30:00Z',
    voided_by: '组长',
    voided_at: '2026-12-28T00:45:00Z',
    void_reason: '装错车',
  });
  const liveLoading = loadingRecord('loading-live', {
    notes: null,
    loaded_at: '2026-12-28T01:00:00Z',
  });
  const oldShipment = logisticsRecord('SHIPPED', 'shipment-old', {
    notes: '首次发运',
    confirmed_at: '2026-12-28T01:10:00Z',
    voided_by: '组长',
    voided_at: '2026-12-28T01:20:00Z',
    void_reason: '发运有误',
  });
  const liveShipment = logisticsRecord('SHIPPED', 'shipment-live', {
    confirmed_at: '2026-12-28T02:00:00Z',
    counterparty: null,
    notes: null,
  });
  const oldHandover = logisticsRecord('HANDED_OVER', 'handover-old', {
    counterparty: '旧承运方',
    notes: null,
    confirmed_at: '2026-12-28T02:10:00Z',
    voided_by: '组长',
    voided_at: '2026-12-28T02:20:00Z',
    void_reason: '交接有误',
  });
  raw.loading = clone(liveLoading);
  raw.loading_history = [clone(oldLoading), clone(liveLoading)];
  raw.shipment = clone(liveShipment);
  raw.shipment_history = [clone(oldShipment), clone(liveShipment)];
  raw.handover_history = [clone(oldHandover), clone(raw.handover)];
  refreshStatuses(raw);

  const backend = createStateBackend(raw);
  const context = setupPage(backend.handler);
  await openOrder(context);
  const detail = context.page.data.detail;
  assert.equal(detail.order_id, ORDER_ID);
  assert.equal(detail.warehouse_id, WAREHOUSE_ID);
  assert.equal(detail.logistics_status, 'SIGNED');
  assert.equal(detail.lines.length, 2);
  assert.equal(detail.lines[0].ship_no_text, 'H-187');
  assert.equal(detail.lines[1].material_spec_text, '规格乙');
  assert.notEqual(detail.lines[0].requested_quantity_text, '—');
  assert.equal(detail.loading.logistics_id, undefined);
  assert.equal(detail.loading.loading_id, 'loading-live');
  assert.equal(detail.loading.notes_text, '—');
  assert.equal(detail.loading.loaded_by_text, '装车员');
  assert.equal(detail.loading.loaded_at_text, '12-28 09:00');
  assert.deepEqual(
    detail.loading_history.map((entry) => entry.loading_id),
    ['loading-live', 'loading-old'],
  );
  assert.equal(detail.loading_history[0].is_voided, false);
  assert.equal(detail.loading_history[1].is_voided, true);
  assert.equal(detail.loading_history[1].voided_by_text, '组长');
  assert.equal(detail.loading_history[1].voided_at_text, '12-28 08:45');
  assert.equal(detail.loading_history[1].void_reason_text, '装错车');
  assert.equal(detail.shipment.logistics_id, 'shipment-live');
  assert.equal(detail.shipment.counterparty_text, '—');
  assert.equal(detail.shipment.notes_text, '—');
  assert.equal(detail.shipment_history[1].void_reason_text, '发运有误');
  assert.equal(detail.handover.logistics_id, 'handover-live');
  assert.equal(detail.handover.counterparty_text, '承运方');
  assert.equal(detail.handover_history[0].logistics_id, 'handover-live');
  assert.equal(detail.handover_history[1].void_reason_text, '交接有误');
  assert.equal(detail.signoff.logistics_id, 'signoff-live');
  assert.equal(detail.shipment_history[0].is_voided, false);
  assert.equal(detail.handover_history[0].is_voided, false);
  assert.equal(detail.signoff_history[0].is_voided, false);
  assert.deepEqual(
    detail.logistics_sections.map((section) => section.key),
    ['shipment', 'handover', 'signoff'],
  );
  assert.deepEqual(
    detail.logistics_sections.map((section) => section.history.length),
    [2, 2, 1],
  );

  const tie = [
    { logistics_id: 'a', confirmed_at: '2026-12-28T08:00:00Z' },
    { logistics_id: 'c', confirmed_at: '2026-12-28T08:00:00Z' },
    { logistics_id: 'b', confirmed_at: '2026-12-28T08:00:00Z' },
  ];
  const tiedCopy = clone(tie);
  assert.deepEqual(
    newestHistory(tie, 'confirmed_at', 'logistics_id').map((entry) => entry.logistics_id),
    ['c', 'b', 'a'],
  );
  assert.deepEqual(tie, tiedCopy, 'history sorting never mutates the server array');
});

test('M187 detail has independent empty current/history states and preserves null values as dash', () => {
  const detail = decorateLogisticsDetail(makeDetail('NOT_LOADED'));
  assert.equal(detail.loading, null);
  assert.equal(detail.shipment, null);
  assert.equal(detail.handover, null);
  assert.equal(detail.signoff, null);
  assert.deepEqual(detail.loading_history, []);
  assert.deepEqual(detail.shipment_history, []);
  assert.deepEqual(detail.handover_history, []);
  assert.deepEqual(detail.signoff_history, []);
  assert.ok(detail.logistics_sections.every((section) => (
    section.current === null && section.history.length === 0
  )));
  assert.deepEqual(
    detail.logistics_sections.map((section) => [
      section.title, section.currentEmpty, section.historyEmpty,
    ]),
    [
      ['发运记录', '暂无有效发运记录', '暂无发运历史'],
      ['交接记录', '暂无有效交接记录', '暂无交接历史'],
      ['签收记录', '暂无有效签收记录', '暂无签收历史'],
    ],
  );
  const template = fs.readFileSync(path.join(
    __dirname, '..', 'pages', 'prewarehouse-outbound-logistics', 'index.wxml',
  ), 'utf8');
  for (const text of [
    '暂无有效装车记录',
    '暂无装车历史',
    '{{section.currentEmpty}}',
    '{{section.historyEmpty}}',
    '{{section.title}}',
    '{{detail.loading_history.length}}',
    'wx:for="{{section.history}}"',
  ]) {
    assert.ok(template.includes(text), text);
  }
});

test('M187 action gates cover every status; loading_status=LOADED never permits unload outside total LOADED', () => {
  for (const status of STATUSES) {
    const detail = makeDetail(status);
    const flags = deriveLogisticsActions(detail, true, false);
    assert.equal(flags.canWriteActions, true, status);
    assert.deepEqual(
      Object.fromEntries(Object.keys(expectedFlags(status)).map((key) => [key, flags[key]])),
      expectedFlags(status),
      status,
    );
  }
  const shipped = makeDetail('SHIPPED');
  assert.equal(shipped.loading_status, 'LOADED');
  assert.equal(shipped.logistics_status, 'SHIPPED');
  assert.equal(deriveLogisticsActions(shipped, true, false).canVoidLoading, false);
  for (const status of ['HANDED_OVER', 'SIGNED']) {
    const detail = makeDetail(status);
    assert.equal(detail.loading_status, 'LOADED');
    assert.equal(deriveLogisticsActions(detail, true, false).canVoidLoading, false);
  }
  for (const status of STATUSES) {
    assert.equal(deriveLogisticsActions(makeDetail(status), false, false).canWriteActions, false);
    assert.equal(deriveLogisticsActions(makeDetail(status), true, true).canWriteActions, false);
    assert.equal(deriveLogisticsActions({
      ...makeDetail(status), status: 'PARTIAL',
    }, true, false).canWriteActions, false);
  }
});

test('M187 action payloads enforce strict keys, trim, optional notes, limits and fresh request ids', () => {
  const key = generateClientRequestId();
  const key2 = generateClientRequestId();
  assert.equal(key.length <= 255, true);
  assert.ok(key.length > 0);
  assert.notEqual(key, key2);
  assert.deepEqual(
    buildLogisticsActionPayload('loading', { notes: '  已装车  ' }, key),
    { payload: { client_request_id: key, notes: '已装车' }, error: '' },
  );
  assert.deepEqual(
    buildLogisticsActionPayload('shipment', { notes: '   ', counterparty: '不应出现' }, key),
    { payload: { client_request_id: key }, error: '' },
  );
  assert.deepEqual(
    buildLogisticsActionPayload('handover', { counterparty: '  承运方  ', notes: '' }, key),
    { payload: { client_request_id: key, counterparty: '承运方' }, error: '' },
  );
  assert.deepEqual(
    buildLogisticsActionPayload('signoff', { counterparty: '收货方', notes: '  已签收  ' }, key),
    {
      payload: { client_request_id: key, counterparty: '收货方', notes: '已签收' },
      error: '',
    },
  );
  for (const action of ['unload', 'void-shipment', 'void-handover']) {
    assert.deepEqual(
      buildLogisticsActionPayload(action, {
        reason: '  撤销原因  ', counterparty: '忽略', notes: '忽略',
      }, key),
      { payload: { reason: '撤销原因' }, error: '' },
    );
    assert.match(buildLogisticsActionPayload(action, { reason: '   ' }, key).error, /撤销原因/);
    assert.match(buildLogisticsActionPayload(action, { reason: '原'.repeat(501) }, key).error, /500/);
    assert.equal(buildLogisticsActionPayload(action, { reason: '原'.repeat(500) }, key).payload.reason.length, 500);
  }
  for (const action of ['handover', 'signoff']) {
    assert.match(buildLogisticsActionPayload(action, { counterparty: ' ' }, key).error, /对方/);
    assert.match(buildLogisticsActionPayload(action, { counterparty: '甲'.repeat(101) }, key).error, /100/);
    assert.equal(buildLogisticsActionPayload(action, { counterparty: '甲'.repeat(100) }, key).payload.counterparty.length, 100);
  }
  for (const action of ['loading', 'shipment', 'handover', 'signoff']) {
    const valid = buildLogisticsActionPayload(action, {
      counterparty: '收货方',
      notes: '备'.repeat(501),
    }, key);
    assert.match(valid.error, /500/);
    assert.ok(buildLogisticsActionPayload(action, {
      counterparty: '收货方',
      notes: '备'.repeat(500),
    }, key).payload.notes);
    assert.match(buildLogisticsActionPayload(action, {}, '').error, /请求号/);
  }
  assert.ok(buildLogisticsActionPayload('no-such-action', {}, key).error);
  assert.equal(buildLogisticsActionPath(ORDER_ID, 'void-shipment'), `${ORDERS_PATH}/${ORDER_ID}/shipment/void`);
  assert.equal(buildLogisticsActionPath(ORDER_ID, 'void-signoff'), '');
  assert.match(buildLogisticsActionPayload('void-signoff', { reason: '签收有误' }, key).error, /不支持/);
});

test('M187 cancel and local validation send zero POSTs; invalid fields stay on the form with readable errors', async () => {
  const backend = createStateBackend(makeDetail('SHIPPED'));
  const context = setupPage(backend.handler);
  await openOrder(context);
  context.page.openActionForm(eventOf({ action: 'handover' }));
  assert.equal(context.page.data.formAction, 'handover');
  context.page.cancelActionForm();
  assert.equal(context.page.data.formAction, '');
  assert.equal(context.page.data.formCounterparty, '');
  assert.equal(postCalls(context.calls).length, 0);
  assert.equal(backend.state.seq, 0);

  context.page.openActionForm(eventOf({ action: 'handover' }));
  context.page.onFormCounterpartyInput({ detail: { value: '   ' } });
  context.page.onFormNotesInput({ detail: { value: '保留这段备注' } });
  await context.page.submitAction();
  assert.equal(postCalls(context.calls).length, 0);
  assert.match(context.page.data.formError, /对方/);
  assert.equal(context.page.data.formAction, 'handover');
  assert.equal(context.page.data.formNotes, '保留这段备注');
  assert.equal(context.page.data.submitting, false);
  context.page.cancelActionForm();
  assert.equal(context.page.data.formAction, '');
  assert.equal(postCalls(context.calls).length, 0);
});

test('M187 full chain: load, ship, handover and sign; pre-sign voids keep prior rounds and SIGNED stays final', async () => {
  const backend = createStateBackend(makeDetail('NOT_LOADED'));
  const context = setupPage(backend.handler);
  const { page } = context;
  await openOrder(context);
  const steps = [
    ['loading', { notes: '  已装车  ' }, 'LOADED'],
    ['shipment', { notes: '' }, 'SHIPPED'],
    ['void-shipment', { reason: '发运有误' }, 'LOADED'],
    ['unload', { reason: '装车有误' }, 'NOT_LOADED'],
    ['loading', { notes: '重新装车' }, 'LOADED'],
    ['shipment', { notes: '重新发运' }, 'SHIPPED'],
    ['handover', { counterparty: '  承运方  ', notes: '  现场交接  ' }, 'HANDED_OVER'],
    ['void-handover', { reason: '交接有误' }, 'SHIPPED'],
    ['handover', { counterparty: '新承运方' }, 'HANDED_OVER'],
    ['signoff', { counterparty: '新收货方' }, 'SIGNED'],
  ];
  for (const [action, values, expectedStatus] of steps) {
    await submitThroughPage(page, action, values);
    assert.equal(page.data.submitting, false, `${action} unlock`);
    assert.equal(page.data.pendingRequest, null, `${action} no pending`);
    assert.equal(page.data.formAction, '', `${action} form closes`);
    assert.equal(page.data.detail.logistics_status, expectedStatus, action);
    assert.equal(page.data.canWriteActions, true, action);
    assert.deepEqual(actionFlags(page.data), expectedFlags(expectedStatus), action);
    const entry = page.data.detail.logistics_sections.find((section) => (
      expectedStatus === 'HANDED_OVER' && section.key === 'handover'
    ));
    if (expectedStatus === 'HANDED_OVER') assert.ok(entry.current);
  }
  const posts = postCalls(context.calls);
  assert.equal(posts.length, steps.length);
  assert.deepEqual(backend.state.statuses, [
    201, 201, 200, 200, 201, 201, 201, 200, 201, 201,
  ]);
  assert.equal(backend.state.seq, 10);
  const shapes = posts.map((options) => {
    const payload = clone(options.data);
    if (payload.client_request_id) payload.client_request_id = '<key>';
    return payload;
  });
  assert.deepEqual(shapes, [
    { client_request_id: '<key>', notes: '已装车' },
    { client_request_id: '<key>' },
    { reason: '发运有误' },
    { reason: '装车有误' },
    { client_request_id: '<key>', notes: '重新装车' },
    { client_request_id: '<key>', notes: '重新发运' },
    { client_request_id: '<key>', counterparty: '承运方', notes: '现场交接' },
    { reason: '交接有误' },
    { client_request_id: '<key>', counterparty: '新承运方' },
    { client_request_id: '<key>', counterparty: '新收货方' },
  ]);
  const keys = posts.map((options) => options.data.client_request_id).filter(Boolean);
  assert.equal(keys.length, 7);
  assert.equal(new Set(keys).size, 7);
  assert.ok(keys.every((key) => key.length > 0 && key.length <= 255));
  assert.deepEqual(posts.map((options) => options.path), [
    `${ORDERS_PATH}/${ORDER_ID}/loading`,
    `${ORDERS_PATH}/${ORDER_ID}/shipment`,
    `${ORDERS_PATH}/${ORDER_ID}/shipment/void`,
    `${ORDERS_PATH}/${ORDER_ID}/unload`,
    `${ORDERS_PATH}/${ORDER_ID}/loading`,
    `${ORDERS_PATH}/${ORDER_ID}/shipment`,
    `${ORDERS_PATH}/${ORDER_ID}/handover`,
    `${ORDERS_PATH}/${ORDER_ID}/handover/void`,
    `${ORDERS_PATH}/${ORDER_ID}/handover`,
    `${ORDERS_PATH}/${ORDER_ID}/signoff`,
  ]);

  const final = page.data.detail;
  assert.equal(final.logistics_status, 'SIGNED');
  for (const [field, historyKey, reason] of [
    ['loading', 'loading_history', '装车有误'],
    ['shipment', 'shipment_history', '发运有误'],
    ['handover', 'handover_history', '交接有误'],
  ]) {
    const history = final[historyKey];
    assert.equal(history.length, 2, historyKey);
    assert.equal(history[0].is_voided, false, historyKey);
    assert.equal(history[1].is_voided, true, historyKey);
    assert.equal(history[1].void_reason_text, reason, historyKey);
    assert.equal(history[0].voided_at_text, '—', historyKey);
    assert.equal(
      final[field][field === 'loading' ? 'loading_id' : 'logistics_id'],
      history[0][field === 'loading' ? 'loading_id' : 'logistics_id'],
      `${field} current is the newest live record`,
    );
  }
  assert.equal(final.signoff.counterparty_text, '新收货方');
  assert.equal(final.signoff_history.length, 1);
  assert.equal(final.signoff_history[0].is_voided, false);
  assert.equal(final.handover.counterparty_text, '新承运方');
  assert.equal(final.shipment.notes_text, '重新发运');
  assert.equal(final.loading.notes_text, '重新装车');
  assert.equal(final.loading_history[1].loaded_by_text, '现场员');
  assert.equal(final.loading_history[1].is_voided, true);
});

test('M211 void-signoff is retired for every status and role; SIGNED_IS_FINAL maps locally', () => {
  assert.equal(Object.prototype.hasOwnProperty.call(ACTION_DEFINITIONS, 'void-signoff'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(ACTION_FLAGS, 'void-signoff'), false);
  assert.equal(buildLogisticsActionPath(ORDER_ID, 'void-signoff'), '');
  assert.match(buildLogisticsActionPayload('void-signoff', { reason: '签收有误' }, 'key-1').error, /不支持/);
  for (const status of STATUSES) {
    for (const canWrite of [true, false]) {
      const detail = makeDetail(status);
      assert.equal(deriveLogisticsActions(detail, canWrite, false).canVoidSignoff, false, `${status}/${canWrite}`);
      assert.equal(isLogisticsActionAvailable('void-signoff', detail, canWrite, false), false, `${status}/${canWrite}`);
    }
  }

  const sealed = httpError(409, '已签收的出库单已封口，不能撤销签收', {
    error: 'prewarehouse_outbound_conflict',
    reason: 'SIGNED_IS_FINAL',
  });
  assert.equal(
    describeLogisticsError(sealed),
    '该出库单已签收封口，不能撤销签收；已刷新最新状态。',
  );
  assert.equal(describeLogisticsError(sealed).includes('已签收的出库单已封口'), false);
  assert.match(describeLogisticsError(httpError(409, '服务端原文', { reason: 'signed_is_final' })), /不能撤销签收/);
  assert.equal(
    describeLogisticsError(httpError(409, 'x', { reason: 'ALREADY_SIGNED' })),
    '该出库单已签收，已刷新最新状态。',
  );
  assert.equal(
    describeLogisticsError(httpError(409, 'x', { reason: 'LATER_LOGISTICS_STAGE_EXISTS' })),
    '只能撤销当前最后一步，请先撤销后续物流环节；已刷新最新状态。',
  );
  assert.equal(describeLogisticsError(httpError(403, '服务端原文')), '当前账号没有该作业权限');
  assert.equal(describeLogisticsError(httpError(422, '字段校验失败')), '字段校验失败');
});

test('M211 SIGNED offers no void-signoff action to writable or read-only roles and no WXML button', async () => {
  const roleSessions = [
    ...['ADMIN', 'SHIPYARD_MANAGER', 'OUTBOUND'].map((role) => ({
      warehouseId: WAREHOUSE_ID,
      user: {
        role,
        username: `role-${role}`,
        allowed_pages: ['dashboard', 'shipyard-outbound'],
      },
    })),
    SESSION_READ,
  ];
  for (const session of roleSessions) {
    const backend = createStateBackend(makeDetail('SIGNED'));
    const context = setupPage(backend.handler, { session });
    await openOrder(context);
    const { page } = context;
    assert.equal(page.data.canUse, true, session.user.role);
    assert.equal(page.data.canWrite, session.user.role !== 'VIEWER', session.user.role);
    assert.equal(page.data.canWriteActions, session.user.role !== 'VIEWER', session.user.role);
    assert.deepEqual(actionFlags(page.data), expectedFlags('SIGNED'), session.user.role);
    assert.equal(page.data.canVoidSignoff, false, session.user.role);
    page.openActionForm(eventOf({ action: 'void-signoff' }));
    assert.equal(page.data.formAction, '', session.user.role);
    page.applyPatch({
      formAction: 'void-signoff',
      formTitle: '撤销签收',
      formSubmitLabel: '确认撤销签收',
      formIsVoid: true,
      formReason: '旧页面撤销签收',
    });
    await page.submitAction();
    assert.equal(postCalls(context.calls).length, 0, session.user.role);
    assert.equal(page.data.submitting, false, session.user.role);
  }
  const template = fs.readFileSync(path.join(
    __dirname, '..', 'pages', 'prewarehouse-outbound-logistics', 'index.wxml',
  ), 'utf8');
  assert.equal(template.includes('撤销签收'), false);
  assert.equal(template.includes('void-signoff'), false);
  assert.equal(template.includes('canVoidSignoff'), false);
  assert.ok(template.includes('data-action="signoff"'));
  assert.ok(template.includes('登记签收'));
});

test('M211 SIGNED_IS_FINAL shows the local sealed message, refreshes once and never resends', async () => {
  const backend = createStateBackend(makeDetail('HANDED_OVER'));
  let intercepted = false;
  backend.state.beforePost = async ({ action, state }) => {
    if (action === 'signoff' && !intercepted) {
      intercepted = true;
      state.detail = makeDetail('SIGNED');
      throw httpError(409, '已签收的出库单已封口，不能撤销签收', {
        error: 'prewarehouse_outbound_conflict',
        reason: 'SIGNED_IS_FINAL',
      });
    }
  };
  const context = setupPage(backend.handler);
  const { page } = context;
  await openOrder(context);
  const beforeLists = listCalls(context.calls).length;
  const beforeDetails = detailCalls(context.calls).length;
  await submitThroughPage(page, 'signoff', { counterparty: '收货方' });
  assert.equal(postCalls(context.calls).length, 1);
  assert.equal(page.data.pendingRequest, null);
  assert.equal(page.data.submitting, false);
  assert.equal(page.data.formAction, '');
  assert.equal(page.data.submitError, '该出库单已签收封口，不能撤销签收；已刷新最新状态。');
  assert.equal(page.data.submitError.includes('已签收的出库单已封口'), false);
  assert.equal(page.data.detail.logistics_status, 'SIGNED');
  assert.equal(listCalls(context.calls).length, beforeLists + 1);
  assert.equal(detailCalls(context.calls).length, beforeDetails + 1);
  assert.deepEqual(actionFlags(page.data), expectedFlags('SIGNED'));
  page.openActionForm(eventOf({ action: 'void-signoff' }));
  assert.equal(page.data.formAction, '');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(postCalls(context.calls).length, 1, 'sealing conflict is never auto resent');
});

test('M211 historical voided SIGNED records stay readable while no reverse action is offered', async () => {
  const raw = makeDetail('SIGNED');
  const oldSignoff = logisticsRecord('SIGNED', 'signoff-old', {
    counterparty: '旧收货方',
    confirmed_at: '2026-12-28T03:00:00Z',
    voided_by: '组长',
    voided_at: '2026-12-28T03:30:00Z',
    void_reason: '旧签收作废',
  });
  raw.signoff_history = [clone(oldSignoff), clone(raw.signoff)];
  refreshStatuses(raw);
  const backend = createStateBackend(raw);
  const context = setupPage(backend.handler);
  await openOrder(context);
  const { detail } = context.page.data;
  assert.equal(detail.logistics_status, 'SIGNED');
  assert.equal(detail.signoff.logistics_id, 'signoff-live');
  assert.equal(detail.signoff_history.length, 2);
  assert.equal(detail.signoff_history[0].logistics_id, 'signoff-live');
  assert.equal(detail.signoff_history[0].is_voided, false);
  assert.equal(detail.signoff_history[1].is_voided, true);
  assert.equal(detail.signoff_history[1].void_reason_text, '旧签收作废');
  assert.equal(detail.signoff_history[1].state_text, '已作废');
  const section = detail.logistics_sections.find((entry) => entry.key === 'signoff');
  assert.equal(section.history.length, 2);
  assert.equal(context.page.data.canVoidSignoff, false);
  assert.equal(context.page.data.canRegisterSignoff, false);
  assert.equal(postCalls(context.calls).length, 0);
});

test('M211 a retired void-signoff pending request never replays and clears after latest refresh', async () => {
  const backend = createStateBackend(makeDetail('SIGNED'));
  const context = setupPage(backend.handler);
  const { page } = context;
  await openOrder(context);
  const legacy = {
    action: 'void-signoff',
    kind: 'void',
    title: '撤销签收',
    orderId: ORDER_ID,
    warehouseId: String(WAREHOUSE_ID),
    beforeStatus: 'SIGNED',
    beforeRecordId: 'signoff-live',
    payload: { reason: '旧页面撤销签收' },
    path: `${ORDERS_PATH}/${ORDER_ID}/signoff/void`,
  };
  page.applyPatch({ pendingRequest: clone(legacy) });
  assert.equal(page.data.navigationDisabled, true);
  const beforeDetails = detailCalls(context.calls).length;
  const beforeLists = listCalls(context.calls).length;
  await page.onRetryPending();
  assert.equal(postCalls(context.calls).length, 0);
  assert.equal(page.data.pendingRequest, null);
  assert.match(page.data.submitError, /不会重发/);
  assert.equal(page.data.navigationDisabled, false);
  assert.equal(detailCalls(context.calls).length, beforeDetails + 1);
  assert.equal(listCalls(context.calls).length, beforeLists + 1);
  assert.equal(page.data.detail.logistics_status, 'SIGNED');

  page.applyPatch({ pendingRequest: clone(legacy), submitError: '' });
  await page.onRefreshPendingResult();
  assert.equal(postCalls(context.calls).length, 0);
  assert.equal(page.data.pendingRequest, null);
  assert.match(page.data.submitError, /不会重发/);
  assert.equal(page.data.detail.logistics_status, 'SIGNED');
});

test('M225 withdrawn is never writable in any status; false or missing keeps legacy rules and decoration carries it', () => {
  for (const status of STATUSES) {
    const flagKeys = Object.keys(expectedFlags(status));
    for (const canWrite of [true, false]) {
      for (const blocked of [true, false]) {
        const flags = deriveLogisticsActions(
          makeDetail(status, { withdrawn: true }), canWrite, blocked,
        );
        assert.equal(flags.canWriteActions, false, `${status}/${canWrite}/${blocked}`);
        for (const key of flagKeys) {
          assert.equal(flags[key], false, `${status}/${canWrite}/${blocked}/${key}`);
        }
        for (const action of Object.keys(ACTION_DEFINITIONS)) {
          assert.equal(
            isLogisticsActionAvailable(action, makeDetail(status, { withdrawn: true }), canWrite, blocked),
            false,
            `${status}/${canWrite}/${blocked}/${action}`,
          );
        }
      }
    }

    const missing = makeDetail(status);
    assert.equal(Object.prototype.hasOwnProperty.call(missing, 'withdrawn'), false);
    assert.equal(decorateLogisticsOrder(missing).withdrawn, false, `${status} missing`);
    assert.equal(decorateLogisticsDetail(missing).withdrawn, false, `${status} missing detail`);
    assert.equal(decorateLogisticsOrder(makeDetail(status, { withdrawn: false })).withdrawn, false);
    assert.equal(decorateLogisticsDetail(makeDetail(status, { withdrawn: false })).withdrawn, false);
    const legacy = deriveLogisticsActions(makeDetail(status), true, false);
    assert.equal(legacy.canWriteActions, true, status);
    assert.deepEqual(
      Object.fromEntries(flagKeys.map((key) => [key, legacy[key]])),
      expectedFlags(status),
      status,
    );

    const decorated = decorateLogisticsDetail(makeDetail(status, {
      withdrawn: true,
      withdrawn_at: '2026-12-28T01:00:00Z',
      withdrawn_by: '主管',
      withdraw_reason: '现场撤回入库',
    }));
    assert.equal(decorated.withdrawn, true, status);
    assert.equal(decorated.withdrawn_at_text, '12-28 09:00');
    assert.equal(decorated.withdrawn_by_text, '主管');
    assert.equal(decorated.withdraw_reason_text, '现场撤回入库');
  }
});

test('M225 ORDER_WITHDRAWN maps to a local message and leaves other 409 mappings intact', () => {
  const withdrawn = httpError(409, '已撤回出库单不能继续办理', {
    error: 'prewarehouse_outbound_conflict',
    reason: 'ORDER_WITHDRAWN',
  });
  assert.equal(
    describeLogisticsError(withdrawn),
    '该出库单已撤回入库，不能继续办理；已刷新最新状态。',
  );
  assert.equal(describeLogisticsError(withdrawn).includes('已撤回出库单'), false);
  assert.match(
    describeLogisticsError(httpError(409, '服务端原文', { reason: 'order_withdrawn' })),
    /已撤回入库/,
  );
  assert.equal(
    describeLogisticsError(httpError(409, 'x', { reason: 'SIGNED_IS_FINAL' })),
    '该出库单已签收封口，不能撤销签收；已刷新最新状态。',
  );
  assert.equal(
    describeLogisticsError(httpError(409, 'x', { reason: 'LATER_LOGISTICS_STAGE_EXISTS' })),
    '只能撤销当前最后一步，请先撤销后续物流环节；已刷新最新状态。',
  );
  assert.equal(describeLogisticsError(httpError(403, '服务端原文')), '当前账号没有该作业权限');
});

test('M225 withdrawn logistics detail stays read-only for every role and keeps history readable', async () => {
  const roleSessions = [
    ...['ADMIN', 'SHIPYARD_MANAGER', 'OUTBOUND'].map((role) => ({
      warehouseId: WAREHOUSE_ID,
      user: {
        role,
        username: `withdrawn-${role}`,
        allowed_pages: ['dashboard', 'shipyard-outbound'],
      },
    })),
    SESSION_READ,
  ];
  for (const session of roleSessions) {
    const raw = makeDetail('HANDED_OVER', {
      withdrawn: true,
      withdrawn_at: '2026-12-28T05:00:00Z',
      withdrawn_by: '主管',
      withdraw_reason: '现场撤回入库',
    });
    raw.signoff_history = [clone(logisticsRecord('SIGNED', 'signoff-old', {
      counterparty: '旧收货方',
      confirmed_at: '2026-12-28T03:00:00Z',
      voided_by: '组长',
      voided_at: '2026-12-28T03:30:00Z',
      void_reason: '历史作废签收',
    }))];
    const backend = createStateBackend(raw);
    const context = setupPage(backend.handler, { session });
    await openOrder(context);
    const { page } = context;
    assert.equal(page.data.canUse, true, session.user.role);
    assert.equal(page.data.canWrite, session.user.role !== 'VIEWER', session.user.role);
    assert.equal(page.data.canWriteActions, false, session.user.role);
    assert.equal(page.data.canVoidSignoff, false, session.user.role);
    assert.deepEqual(
      actionFlags(page.data),
      Object.fromEntries(Object.keys(expectedFlags('HANDED_OVER')).map((key) => [key, false])),
      session.user.role,
    );
    assert.equal(page.data.detail.withdrawn, true, session.user.role);
    assert.equal(page.data.detail.withdraw_reason_text, '现场撤回入库');
    assert.equal(page.data.detail.logistics_sections.length, 3, session.user.role);
    assert.equal(page.data.detail.logistics_sections[2].history.length, 1, session.user.role);
    assert.equal(page.data.detail.signoff_history[0].is_voided, true, session.user.role);
    assert.equal(page.data.detail.signoff_history[0].void_reason_text, '历史作废签收', session.user.role);
    assert.equal(page.data.formOpen, false, session.user.role);

    for (const action of Object.keys(ACTION_DEFINITIONS)) {
      page.openActionForm(eventOf({ action }));
      assert.equal(page.data.formAction, '', `${session.user.role}/${action}`);
    }
    page.applyPatch({
      formAction: 'signoff',
      formTitle: '登记签收',
      formSubmitLabel: '登记签收',
      formNeedsCounterparty: true,
      formCounterparty: '收货方',
      formNotes: '旧页面登记签收',
    });
    await page.submitAction();
    assert.equal(postCalls(context.calls).length, 0, session.user.role);
    assert.equal(page.data.submitting, false, session.user.role);
    if (session.user.role === 'VIEWER') {
      assert.equal(page.data.formError, '', session.user.role);
    } else {
      assert.match(page.data.formError, /已撤回入库/, session.user.role);
    }
  }
  const template = fs.readFileSync(path.join(
    __dirname, '..', 'pages', 'prewarehouse-outbound-logistics', 'index.wxml',
  ), 'utf8');
  for (const marker of [
    '已撤回入库',
    'wx:if="{{detail.withdrawn}}"',
    'wx:if="{{item.withdrawn}}"',
    'wx:if="{{canWriteActions && !detail.withdrawn}}"',
    'wx:if="{{formOpen && !detail.withdrawn}}"',
  ]) {
    assert.ok(template.includes(marker), marker);
  }
});

test('M225 withdrawn detail blocks legacy pending retry, result refresh and direct dispatch with zero writes', async () => {
  const backend = createStateBackend(makeDetail('HANDED_OVER', {
    withdrawn: true,
    withdrawn_at: '2026-12-28T05:00:00Z',
    withdrawn_by: '主管',
    withdraw_reason: '现场撤回入库',
  }));
  const context = setupPage(backend.handler);
  const { page } = context;
  await openOrder(context);
  const legacy = {
    action: 'signoff',
    kind: 'create',
    title: '登记签收',
    orderId: ORDER_ID,
    warehouseId: String(WAREHOUSE_ID),
    beforeStatus: 'HANDED_OVER',
    beforeRecordId: '',
    payload: { client_request_id: 'legacy-m225', counterparty: '收货方' },
    path: `${ORDERS_PATH}/${ORDER_ID}/signoff`,
  };

  page.applyPatch({ pendingRequest: clone(legacy), submitError: '', successMessage: '' });
  await page.onRetryPending();
  assert.equal(postCalls(context.calls).length, 0);
  assert.equal(page.data.pendingRequest, null);
  assert.equal(page.data.navigationDisabled, false);
  assert.match(page.data.submitError, /已撤回入库/);
  assert.equal(page.data.detail.withdrawn, true);

  page.applyPatch({ pendingRequest: clone(legacy), submitError: '', successMessage: '' });
  await page.onRefreshPendingResult();
  assert.equal(postCalls(context.calls).length, 0);
  assert.equal(page.data.pendingRequest, null);
  assert.match(`${page.data.successMessage}${page.data.submitError}`, /已撤回入库/);
  assert.equal(page.data.detail.withdrawn, true);

  page.applyPatch({ pendingRequest: clone(legacy), submitError: '', successMessage: '' });
  await page.dispatchLogisticsRequest(clone(legacy), false);
  assert.equal(postCalls(context.calls).length, 0);
  assert.equal(page.data.pendingRequest, null);
  assert.match(page.data.submitError, /已撤回入库/);
  assert.equal(page.data.detail.withdrawn, true);
});

test('M225 409 ORDER_WITHDRAWN shows the local message, refreshes detail and list read-only and never resends', async () => {
  const backend = createStateBackend(makeDetail('NOT_LOADED'));
  let intercepted = false;
  backend.state.beforePost = async ({ action, state }) => {
    if (action === 'loading' && !intercepted) {
      intercepted = true;
      state.detail = makeDetail('NOT_LOADED', {
        withdrawn: true,
        withdrawn_at: '2026-12-28T05:00:00Z',
        withdrawn_by: '主管',
        withdraw_reason: '并发撤回入库',
      });
      throw httpError(409, '已撤回出库单不能继续办理', {
        error: 'prewarehouse_outbound_conflict',
        reason: 'ORDER_WITHDRAWN',
      });
    }
  };
  const context = setupPage(backend.handler);
  const { page } = context;
  await openOrder(context);
  const beforeLists = listCalls(context.calls).length;
  const beforeDetails = detailCalls(context.calls).length;
  await submitThroughPage(page, 'loading', { notes: '旧页面装车' });
  assert.equal(postCalls(context.calls).length, 1);
  assert.equal(page.data.pendingRequest, null);
  assert.equal(page.data.submitting, false);
  assert.equal(page.data.formAction, '');
  assert.equal(page.data.submitError, '该出库单已撤回入库，不能继续办理；已刷新最新状态。');
  assert.equal(page.data.submitError.includes('已撤回出库单'), false);
  assert.equal(page.data.detail.withdrawn, true);
  assert.equal(page.data.canWriteActions, false);
  assert.deepEqual(
    actionFlags(page.data),
    Object.fromEntries(Object.keys(expectedFlags('NOT_LOADED')).map((key) => [key, false])),
  );
  assert.equal(listCalls(context.calls).length, beforeLists + 1);
  assert.equal(detailCalls(context.calls).length, beforeDetails + 1);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(postCalls(context.calls).length, 1, 'ORDER_WITHDRAWN is never auto resent');

  page.openActionForm(eventOf({ action: 'loading' }));
  assert.equal(page.data.formAction, '');
  page.applyPatch({
    formAction: 'loading',
    formTitle: '确认装车',
    formSubmitLabel: '确认装车',
    formNotes: '旧页面装车',
  });
  await page.submitAction();
  assert.equal(postCalls(context.calls).length, 1);
  assert.match(page.data.formError, /已撤回入库/);
});

test('M187 ambiguous network keeps exact key/payload; zero auto resend; manual replay is same request and 200 is success', async () => {
  const backend = createStateBackend(makeDetail('NOT_LOADED'));
  let failed = false;
  backend.state.beforePost = async ({ action }) => {
    if (action === 'loading' && !failed) {
      failed = true;
      throw httpError(0, '网络连接失败');
    }
  };
  const context = setupPage(backend.handler);
  const { page } = context;
  await openOrder(context);
  await submitThroughPage(page, 'loading', { notes: '  首次装车  ' });
  const posts = postCalls(context.calls);
  assert.equal(posts.length, 1);
  const firstPayload = clone(posts[0].data);
  assert.deepEqual(firstPayload, {
    client_request_id: firstPayload.client_request_id,
    notes: '首次装车',
  });
  assert.equal(page.data.submitting, false);
  assert.equal(page.data.detail.logistics_status, 'NOT_LOADED');
  assert.equal(page.data.pendingRequest.action, 'loading');
  assert.deepEqual(page.data.pendingRequest.payload, firstPayload);
  assert.equal(page.data.formAction, '');
  assert.equal(page.data.canWriteActions, false);
  assert.equal(page.data.pendingRetryDisabled, false);
  assert.equal(backend.state.detail.loading_history.length, 0);

  await page.onRefreshPendingResult();
  assert.equal(postCalls(context.calls).length, 1, 'refresh never resends');
  assert.ok(page.data.pendingRequest, 'still unknown while server has no key');
  assert.equal(page.data.detail.logistics_status, 'NOT_LOADED');

  await page.onRetryPending();
  const afterRetry = postCalls(context.calls);
  assert.equal(afterRetry.length, 2);
  assert.equal(afterRetry[0].path, afterRetry[1].path);
  assert.deepEqual(afterRetry[1].data, firstPayload, 'same key and exact payload');
  assert.equal(page.data.pendingRequest, null);
  assert.equal(page.data.detail.logistics_status, 'LOADED');
  assert.equal(page.data.detail.loading_history.length, 1);
  assert.equal(page.data.detail.loading.client_request_id, firstPayload.client_request_id);
  assert.deepEqual(backend.state.statuses, [201]);
  assert.match(page.data.successMessage, /刷新/);
});

test('M187 ambiguous 5xx after server success stays manual; refreshing by key accepts server truth with no resend', async () => {
  const backend = createStateBackend(makeDetail('LOADED'));
  let failed = false;
  backend.state.beforePost = async ({ action, payload, state }) => {
    if (action === 'shipment' && !failed) {
      failed = true;
      applyServerAction(state, action, payload);
      throw httpError(503, '服务暂时不可用');
    }
  };
  const context = setupPage(backend.handler);
  const { page } = context;
  await openOrder(context);
  await submitThroughPage(page, 'shipment', { notes: '  已离场  ' });
  const posts = postCalls(context.calls);
  assert.equal(posts.length, 1);
  const key = posts[0].data.client_request_id;
  assert.equal(page.data.pendingRequest.kind, 'create');
  assert.equal(page.data.detail.logistics_status, 'LOADED', 'client detail not guessed');
  assert.equal(backend.state.detail.logistics_status, 'SHIPPED');
  assert.equal(backend.state.detail.shipment.client_request_id, key);
  assert.deepEqual(backend.state.statuses, [201]);
  assert.equal(page.data.canWriteActions, false);

  await page.onRefreshPendingResult();
  assert.equal(postCalls(context.calls).length, 1, 'no automatic retry of ambiguous write');
  assert.equal(page.data.pendingRequest, null);
  assert.equal(page.data.detail.logistics_status, 'SHIPPED');
  assert.equal(page.data.detail.shipment.client_request_id, key);
  assert.deepEqual(actionFlags(page.data), expectedFlags('SHIPPED'));
  assert.match(page.data.successMessage, /原请求成功/);
  assert.equal(listCalls(context.calls).length, 2, 'resolved pending refreshes full list');
});

test('M187 re-fetch that finds a different latest state clears pending instead of resubmitting stale work', async () => {
  const backend = createStateBackend(makeDetail('NOT_LOADED'));
  let failed = false;
  backend.state.beforePost = async ({ action }) => {
    if (action === 'loading' && !failed) {
      failed = true;
      throw httpError(0, '网络连接失败');
    }
  };
  const context = setupPage(backend.handler);
  const { page } = context;
  await openOrder(context);
  await submitThroughPage(page, 'loading', { notes: '可能未送达' });
  assert.ok(page.data.pendingRequest);
  assert.equal(postCalls(context.calls).length, 1);
  const otherDetail = makeDetail('LOADED');
  const otherLoading = loadingRecord('other-actor-loading', {
      client_request_id: 'other-actor-key',
      loaded_by: '其他现场员',
  });
  otherDetail.loading = otherLoading;
  otherDetail.loading_history = [otherLoading];
  refreshStatuses(otherDetail);
  backend.state.detail = otherDetail;
  await page.onRefreshPendingResult();
  assert.equal(postCalls(context.calls).length, 1);
  assert.equal(page.data.pendingRequest, null);
  assert.equal(page.data.detail.loading.loaded_by_text, '其他现场员');
  assert.equal(page.data.detail.loading.client_request_id, 'other-actor-key');
  assert.match(page.data.successMessage, /状态已变化/);
});

test('M187 void ambiguity preserves the exact reason, locks leaving, and a re-fetch seeing the original record voided is success', async () => {
  const backend = createStateBackend(makeDetail('SHIPPED'));
  let failed = false;
  backend.state.beforePost = async ({ action, payload, state }) => {
    if (action === 'void-shipment' && !failed) {
      failed = true;
      applyServerAction(state, action, payload);
      throw httpError(503, '服务暂时不可用');
    }
  };
  const context = setupPage(backend.handler);
  const { page } = context;
  await openOrder(context);
  await submitThroughPage(page, 'void-shipment', { reason: '  现场误撤  ' });
  const posts = postCalls(context.calls);
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].data, { reason: '现场误撤' });
  assert.equal(page.data.detail.logistics_status, 'SHIPPED');
  assert.equal(page.data.pendingRequest.kind, 'void');
  assert.equal(page.data.pendingRequest.beforeRecordId, 'shipment-live');
  assert.deepEqual(page.data.pendingRequest.payload, { reason: '现场误撤' });
  assert.equal(page.data.navigationDisabled, true);
  const toastsBefore = context.toasts.length;
  page.closeDetail();
  assert.equal(page.data.detailOrderId, ORDER_ID, 'pending request cannot be silently abandoned');
  assert.equal(context.toasts.length, toastsBefore + 1);
  page.backToHome();
  assert.equal(context.navigations.length, 0);
  page.openActionForm(eventOf({ action: 'handover' }));
  assert.equal(page.data.formAction, '');
  assert.equal(backend.state.detail.logistics_status, 'LOADED');
  assert.equal(backend.state.detail.shipment_history[0].voided_at !== null, true);

  await page.onRefreshPendingResult();
  assert.equal(postCalls(context.calls).length, 1, 'no automatic resend for ambiguous void');
  assert.equal(page.data.pendingRequest, null);
  assert.equal(page.data.detail.logistics_status, 'LOADED');
  assert.equal(page.data.detail.shipment_history[0].is_voided, true);
  assert.equal(page.data.detail.shipment_history[0].void_reason_text, '现场误撤');
  assert.match(page.data.successMessage, /原请求成功/);
});

test('M187 same-warehouse revocation on onShow hides data, clears detail and sends no business request', async () => {
  const backend = createStateBackend(makeDetail('LOADED'));
  const context = setupPage(backend.handler);
  const { page } = context;
  await openOrder(context);
  assert.equal(page.data.canUse, true);
  assert.equal(page.data.detail.logistics_status, 'LOADED');
  const callCount = context.calls.length;
  context.setSession({
    ...SESSION_WRITE,
    user: { ...SESSION_WRITE.user, allowed_pages: ['dashboard'] },
  });
  await page.onShow();
  assert.equal(context.calls.length, callCount);
  assert.equal(page.data.canUse, false);
  assert.equal(page.data.canWrite, false);
  assert.equal(page.data.orders.length, 0);
  assert.equal(page.data.detail, null);
  assert.equal(page.data.detailOrderId, '');
  assert.ok(page.data.accessError);
});

test('M187 409 conflict shows readable reason, refreshes detail/list and never submits again from old state', async () => {
  const backend = createStateBackend(makeDetail('LOADED'));
  let intercepted = false;
  backend.state.beforePost = async ({ action, state }) => {
    if (action === 'shipment' && !intercepted) {
      intercepted = true;
      state.detail = makeDetail('SHIPPED');
      throw httpError(409, '该出库单当前阶段已有有效确认', {
        error: 'prewarehouse_outbound_conflict',
        reason: 'ALREADY_SHIPPED',
      });
    }
  };
  const context = setupPage(backend.handler);
  const { page } = context;
  await openOrder(context);
  const beforeLists = listCalls(context.calls).length;
  const beforeDetails = detailCalls(context.calls).length;
  await submitThroughPage(page, 'shipment', { notes: '旧状态发运' });
  assert.equal(postCalls(context.calls).length, 1);
  assert.equal(page.data.pendingRequest, null);
  assert.equal(page.data.submitting, false);
  assert.equal(page.data.formAction, '');
  assert.match(page.data.submitError, /该出库单已发运/);
  assert.equal(page.data.detail.logistics_status, 'SHIPPED');
  assert.equal(page.data.detailLoading, false);
  assert.equal(page.data.detailRefreshError, '');
  assert.equal(listCalls(context.calls).length, beforeLists + 1);
  assert.equal(detailCalls(context.calls).length, beforeDetails + 1);
  assert.deepEqual(actionFlags(page.data), expectedFlags('SHIPPED'));
  assert.equal(page.data.canVoidLoading, false);
  assert.equal(page.data.canRegisterHandover, true);
});

test('M187 server 422 shows readable reason, closes form and refreshes before another action may be opened', async () => {
  const backend = createStateBackend(makeDetail('LOADED'));
  let intercepted = false;
  backend.state.beforePost = async ({ action }) => {
    if (action === 'shipment' && !intercepted) {
      intercepted = true;
      throw httpError(422, '备注包含不允许的字符', {
        error: 'prewarehouse_outbound_invalid',
        field: 'notes',
      });
    }
  };
  const context = setupPage(backend.handler);
  const { page } = context;
  await openOrder(context);
  const beforeLists = listCalls(context.calls).length;
  const beforeDetails = detailCalls(context.calls).length;
  await submitThroughPage(page, 'shipment', { notes: '触发服务拒绝' });
  assert.equal(postCalls(context.calls).length, 1);
  assert.equal(page.data.pendingRequest, null);
  assert.equal(page.data.submitError, '备注包含不允许的字符');
  assert.equal(page.data.formAction, '');
  assert.equal(page.data.detail.logistics_status, 'LOADED');
  assert.equal(page.data.detailLoading, false);
  assert.equal(page.data.detailRefreshError, '');
  assert.equal(listCalls(context.calls).length, beforeLists + 1);
  assert.equal(detailCalls(context.calls).length, beforeDetails + 1);
  assert.deepEqual(actionFlags(page.data), expectedFlags('LOADED'));
  assert.equal(page.data.canConfirmShipment, true);
});

test('M187 list refresh failure preserves last success and retry recovers; warehouse switch never shows old rows as new', async () => {
  const byWarehouse = {
    11: [
      makeDetail('LOADED', { order_id: 'order-11-a' }),
      makeDetail('SIGNED', { order_id: 'order-11-b' }),
    ],
    22: [],
  };
  let fail = false;
  async function handler(options) {
    const url = new URL(`http://localhost${options.path}`);
    if (url.pathname !== ORDERS_PATH) {
      throw new Error(`unexpected ${options.path}`);
    }
    if (fail) throw httpError(503, '列表服务暂不可用');
    const warehouseId = Number(url.searchParams.get('warehouse_id'));
    const matched = (byWarehouse[warehouseId] || []).filter((order) => (
      order.status === 'COMPLETED'
      && order.status === (url.searchParams.get('status') || order.status)
    ));
    const limit = Number(url.searchParams.get('limit'));
    const offset = Number(url.searchParams.get('offset'));
    return {
      warehouse_id: warehouseId,
      orders: clone(matched.slice(offset, offset + limit)),
      total: matched.length,
      limit,
      offset,
    };
  }
  const context = setupPage(handler);
  const { page } = context;
  await page.onShow();
  assert.deepEqual(page.data.orders.map((order) => order.order_id), [
    'order-11-a', 'order-11-b',
  ]);
  assert.equal(page.data.total, 2);

  fail = true;
  await page.onShow();
  assert.deepEqual(page.data.orders.map((order) => order.order_id), [
    'order-11-a', 'order-11-b',
  ]);
  assert.equal(page.data.total, 2);
  assert.equal(page.data.listLoading, false);
  assert.match(page.data.listError, /列表服务暂不可用/);

  fail = false;
  byWarehouse[11] = [makeDetail('LOADED', { order_id: 'order-11-new' })];
  await page.onRetryOrders();
  assert.deepEqual(page.data.orders.map((order) => order.order_id), ['order-11-new']);
  assert.equal(page.data.total, 1);
  assert.equal(page.data.listError, '');

  context.setSession({ ...SESSION_WRITE, warehouseId: 22 });
  fail = true;
  await page.onShow();
  assert.equal(page.data.warehouseId, '22');
  assert.equal(page.data.orders.length, 0, 'old warehouse rows must disappear immediately');
  assert.equal(page.data.filteredOrders.length, 0);
  assert.equal(page.data.total, 0);
  assert.match(page.data.listError, /列表服务暂不可用/);

  fail = false;
  byWarehouse[22] = [makeDetail('LOADED', {
    order_id: 'order-22-a',
    warehouse_id: 22,
  })];
  await page.onRetryOrders();
  assert.deepEqual(page.data.orders.map((order) => order.order_id), ['order-22-a']);
  assert.equal(page.data.orders[0].warehouse_id, 22);
  assert.equal(page.data.total, 1);
  assert.equal(page.data.listError, '');
});

test('M187 onShow and pull-down refetch both list/detail; refresh failure keeps detail and retry restores actions', async () => {
  const backend = createStateBackend(makeDetail('LOADED'));
  const base = backend.handler;
  let failDetail = false;
  const handler = async (options) => {
    const url = new URL(`http://localhost${options.path}`);
    if (failDetail && url.pathname === `${ORDERS_PATH}/${ORDER_ID}`) {
      throw httpError(503, '详情服务暂不可用');
    }
    return base(options);
  };
  const context = setupPage(handler);
  const { page } = context;
  await openOrder(context);
  const snapshot = clone(page.data.detail);
  context.calls.length = 0;
  await page.onShow();
  assert.equal(listCalls(context.calls).length, 1);
  assert.equal(detailCalls(context.calls).length, 1);
  assert.equal(page.data.detailLoading, false);
  assert.equal(page.data.detail.logistics_status, 'LOADED');

  context.calls.length = 0;
  await page.onPullDownRefresh();
  assert.equal(listCalls(context.calls).length, 1);
  assert.equal(detailCalls(context.calls).length, 1);
  assert.equal(context.stopPullDownCount(), 1);
  assert.equal(page.data.detailLoading, false);

  failDetail = true;
  await page.onShow();
  assert.equal(listCalls(context.calls).length, 2);
  assert.equal(detailCalls(context.calls).length, 2);
  assert.deepEqual(page.data.detail, snapshot, 'last successful detail is preserved');
  assert.equal(page.data.detailLoading, false);
  assert.match(page.data.detailRefreshError, /刷新详情失败.*详情服务暂不可用.*已保留当前详情/);
  assert.equal(page.data.canWriteActions, false, 'stale actions are blocked after failed refresh');
  assert.deepEqual(actionFlags(page.data), expectedFlags('__blocked__'));
  assert.equal(page.data.orders.length, 1, 'successful list refresh still retained');

  failDetail = false;
  await page.onRetryDetail();
  assert.equal(page.data.detailRefreshError, '');
  assert.equal(page.data.detailLoading, false);
  assert.equal(page.data.canWriteActions, true);
  assert.deepEqual(actionFlags(page.data), expectedFlags('LOADED'));
});

test('M187 close/change order ignores a late old-order detail response', async () => {
  const detailA = makeDetail('LOADED', { order_id: 'order-A' });
  const detailB = makeDetail('SIGNED', { order_id: 'order-B' });
  const gates = { 'order-A': deferred(), 'order-B': deferred() };
  async function handler(options) {
    const url = new URL(`http://localhost${options.path}`);
    if (url.pathname === ORDERS_PATH) {
      return {
        warehouse_id: WAREHOUSE_ID,
        orders: [],
        total: 2,
        limit: 200,
        offset: 0,
      };
    }
    const orderId = decodeURIComponent(url.pathname.split('/').pop());
    if (!gates[orderId]) throw new Error(`unexpected detail ${options.path}`);
    return gates[orderId].promise;
  }
  const context = setupPage(handler);
  const { page } = context;
  await page.onShow();
  const requestA = page.openDetail('order-A');
  assert.equal(page.data.detailOrderId, 'order-A');
  assert.equal(page.data.detailLoading, true);
  page.closeDetail();
  assert.equal(page.data.detailOrderId, '');
  assert.equal(page.data.detail, null);
  const requestB = page.openDetail('order-B');
  assert.equal(page.data.detailOrderId, 'order-B');
  gates['order-B'].resolve(clone(detailB));
  await requestB;
  assert.equal(page.data.detail.order_id, 'order-B');
  assert.equal(page.data.detail.logistics_status, 'SIGNED');
  gates['order-A'].resolve(clone(detailA));
  await requestA;
  assert.equal(page.data.detailOrderId, 'order-B');
  assert.equal(page.data.detail.order_id, 'order-B');
  assert.equal(page.data.detail.logistics_status, 'SIGNED');
  assert.deepEqual(actionFlags(page.data), expectedFlags('SIGNED'));
});

test('M187 warehouse switch during in-flight action ignores its late response in the new context', async () => {
  const oldDetail = makeDetail('NOT_LOADED');
  const oldLoaded = makeDetail('LOADED');
  const newDetail = makeDetail('LOADED', {
    order_id: 'order-22-new',
    warehouse_id: 22,
    source_document_no: 'SRC-22',
  });
  const started = deferred();
  const gate = deferred();
  let oldPost = null;
  async function handler(options) {
    const url = new URL(`http://localhost${options.path}`);
    if (options.method === 'POST') {
      oldPost = options.data;
      started.resolve();
      return gate.promise;
    }
    if (url.pathname === ORDERS_PATH) {
      const warehouseId = Number(url.searchParams.get('warehouse_id'));
      const orders = warehouseId === 22 ? [newDetail] : [oldDetail];
      const offset = Number(url.searchParams.get('offset'));
      const limit = Number(url.searchParams.get('limit'));
      return {
        warehouse_id: warehouseId,
        orders: clone(orders.slice(offset, offset + limit)),
        total: orders.length,
        limit,
        offset,
      };
    }
    if (url.pathname === `${ORDERS_PATH}/${oldDetail.order_id}`) return clone(oldDetail);
    throw new Error(`unexpected request ${options.method || 'GET'} ${options.path}`);
  }
  const context = setupPage(handler);
  const { page } = context;
  await openOrder(context);
  const submitPromise = submitThroughPage(page, 'loading', { notes: '晚到装车' });
  await started.promise;
  assert.equal(page.data.submitting, true);
  assert.equal(postCalls(context.calls).length, 1);
  assert.ok(oldPost.client_request_id);

  context.setSession({ ...SESSION_WRITE, warehouseId: 22 });
  await page.onShow();
  assert.equal(page.data.warehouseId, '22');
  assert.equal(page.data.detailOrderId, '');
  assert.equal(page.data.detail, null);
  assert.deepEqual(page.data.orders.map((order) => order.order_id), ['order-22-new']);
  assert.equal(page.data.orders[0].warehouse_id, 22);

  gate.resolve(clone(oldLoaded));
  await submitPromise;
  assert.equal(page.data.warehouseId, '22');
  assert.equal(page.data.detailOrderId, '');
  assert.equal(page.data.detail, null, 'late old-warehouse response cannot open old detail');
  assert.equal(page.data.successMessage, '');
  assert.equal(page.data.submitting, false);
  assert.equal(page.data.pendingRequest, null);
  assert.deepEqual(page.data.orders.map((order) => order.order_id), ['order-22-new']);
});

test('M187 page structure: no polling, registered page, all action gates and manual pending controls exist', () => {
  const app = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'app.json'), 'utf8'));
  assert.ok(app.pages.includes('pages/prewarehouse-outbound-logistics/index'));
  const pageSource = fs.readFileSync(path.join(
    __dirname, '..', 'pages', 'prewarehouse-outbound-logistics', 'index.js',
  ), 'utf8');
  const template = fs.readFileSync(path.join(
    __dirname, '..', 'pages', 'prewarehouse-outbound-logistics', 'index.wxml',
  ), 'utf8');
  assert.equal(/setInterval|setTimeout/.test(pageSource), false);
  for (const marker of [
    'async onShow()',
    'async onPullDownRefresh()',
    'async loadOrders()',
    'async loadDetail(',
    'onRetryPending()',
    'async onRefreshPendingResult()',
  ]) {
    assert.ok(pageSource.includes(marker), marker);
  }
  assert.ok(template.includes('wx:if="{{canWriteActions && !detail.withdrawn}}"'));
  assert.ok(template.includes('wx:if="{{formOpen && !detail.withdrawn}}"'));
  assert.ok(template.includes('wx:if="{{detail.withdrawn}}"'));
  assert.ok(template.includes('已撤回入库'));
  assert.ok(template.includes('当前账号只读查看，不能办理'));
  assert.ok(template.includes('重试原请求'));
  assert.ok(template.includes('刷新结果'));
  assert.ok(template.includes('原请求结果待确认'));
  for (const action of Object.keys(ACTION_DEFINITIONS)) {
    assert.ok(template.includes(`data-action="${action}"`), action);
  }
  for (const flag of [
    'canConfirmLoading', 'canConfirmShipment', 'canVoidLoading',
    'canRegisterHandover', 'canVoidShipment', 'canRegisterSignoff',
    'canVoidHandover',
  ]) {
    assert.ok(template.includes(`wx:if="{{${flag}}}"`), flag);
  }
  for (const retired of ['void-signoff', 'canVoidSignoff', '撤销签收']) {
    assert.equal(template.includes(retired), false, retired);
  }
  assert.equal(Object.prototype.hasOwnProperty.call(ACTION_DEFINITIONS, 'void-signoff'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(ACTION_FLAGS, 'void-signoff'), false);
  for (const text of [
    '整单出库物流',
    '逐行只读摘要',
    '装车记录（整单归属）',
    '装车历史',
    '{{section.title}}',
    '{{section.currentEmpty}}',
    '{{section.historyEmpty}}',
    '当前仓库暂无已确认整单',
    '该物流状态下暂无已确认整单',
  ]) {
    assert.ok(template.includes(text), text);
  }
});

test('M187 home and original outbound page expose the logistics entry only with the confirmed access', () => {
  const session = clone(SESSION_WRITE);
  installMock('utils/session.js', {
    requireSession: () => session,
    saveSession: (next) => next,
    clearSession: () => {},
  });
  installMock('utils/request.js', {
    request: async () => {
      throw new Error('entry visibility/navigation must not issue business requests');
    },
  });
  const navigations = [];
  const toasts = [];
  global.wx = {
    navigateTo: (options) => navigations.push(options),
    showToast: (options) => toasts.push(options),
    reLaunch: (options) => navigations.push(options),
  };
  const home = instantiate(loadPage('pages/home/index.js'));
  home.openPrewarehouseOutboundLogistics();
  assert.equal(navigations.length, 0);
  assert.ok(toasts.at(-1).title);
  home.setData({ canPrewarehouseOutbound: true, warehouseId: WAREHOUSE_ID });
  home.openPrewarehouseOutboundLogistics();
  assert.equal(navigations.at(-1).url, '/pages/prewarehouse-outbound-logistics/index');

  const outbound = instantiate(loadPage('pages/prewarehouse-outbound/index.js'));
  outbound.onLoad();
  assert.equal(outbound.data.canUse, true);
  const before = navigations.length;
  outbound.openLogistics();
  assert.equal(navigations.length, before + 1);
  assert.equal(navigations.at(-1).url, '/pages/prewarehouse-outbound-logistics/index');

  session.user.allowed_pages = ['dashboard'];
  const denied = instantiate(loadPage('pages/prewarehouse-outbound/index.js'));
  denied.onLoad();
  assert.equal(denied.data.canUse, false);
  const deniedBefore = navigations.length;
  denied.openLogistics();
  assert.equal(navigations.length, deniedBefore);
});

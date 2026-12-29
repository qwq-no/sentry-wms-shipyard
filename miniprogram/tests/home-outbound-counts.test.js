const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  installMock,
  instantiate,
  loadPage,
} = require('./page-harness');

const OUTBOUND_ORDERS = '/shipyard/prewarehouse/outbound-orders';
const ALLOWED_PAGES = ['dashboard', 'shipyard-outbound'];
const TODO_STATUSES = ['NOT_LOADED', 'LOADED', 'SHIPPED', 'HANDED_OVER'];
const TODO_LABELS = ['待装车', '待发运', '待交接', '待签收'];

const tick = () => new Promise((resolve) => setImmediate(resolve));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.response = { statusCode, data: { message } };
  return error;
}

function rawOrder(orderId, logisticsStatus, overrides = {}) {
  return {
    order_id: orderId,
    warehouse_id: 11,
    status: 'COMPLETED',
    logistics_status: logisticsStatus,
    loading_status: 'SHIPPED',
    ...overrides,
  };
}

function listPage(orders, url) {
  const offset = Number(url.searchParams.get('offset') || 0);
  const limit = Number(url.searchParams.get('limit') || 200);
  const warehouseId = Number(url.searchParams.get('warehouse_id') || 0);
  return {
    warehouse_id: warehouseId,
    orders: orders.slice(offset, offset + limit),
    total: orders.length,
    limit,
    offset,
  };
}

function listCalls(context) {
  return context.calls.filter((call) => call.path.startsWith(`${OUTBOUND_ORDERS}?`));
}

function listUrl(call) {
  return new URL(call.path, 'http://localhost');
}

function cardCounts(page) {
  return page.data.outboundCountCards.map((item) => item.count);
}

function setupHome(session, handler, { warehouses = [] } = {}) {
  const context = {
    calls: [],
    toasts: [],
    navigations: [],
    stopCount: 0,
  };
  let current = session;
  installMock('utils/session.js', {
    requireSession: () => current,
    saveSession: (next) => {
      current = next;
      return next;
    },
    clearSession: () => {},
  });
  installMock('utils/request.js', {
    request: async (options) => {
      context.calls.push(options);
      const url = new URL(options.path, 'http://localhost');
      if (url.pathname === '/warehouses/list') return { warehouses };
      if (handler) {
        const handled = await handler(options, url);
        if (handled !== undefined) return handled;
      }
      if (url.pathname === '/auth/me') {
        return { allowed_pages: current?.user?.allowed_pages || [] };
      }
      if (url.pathname === OUTBOUND_ORDERS) return listPage([], url);
      throw new Error(`unexpected request ${options.path}`);
    },
  });
  global.wx = {
    showToast: (options) => context.toasts.push(options),
    navigateTo: (options) => context.navigations.push(options),
    reLaunch: (options) => context.navigations.push(options),
    showModal: () => {},
    stopPullDownRefresh: () => {
      context.stopCount += 1;
    },
  };
  context.page = instantiate(loadPage('pages/home/index.js'));
  context.page.onLoad();
  context.initial = context.page.onShow();
  context.getSession = () => current;
  return context;
}

test('M193 requests counts only with a valid warehouse and a confirmed shipyard-outbound grant', async () => {
  const deniedSessions = [
    {
      warehouseId: null,
      user: { role: 'VIEWER', allowed_pages: ALLOWED_PAGES },
    },
    {
      warehouseId: '0',
      user: { role: 'VIEWER', allowed_pages: ALLOWED_PAGES },
    },
    {
      warehouseId: 11,
      user: { role: 'VIEWER', allowed_pages: ['dashboard', 'inbound'] },
    },
  ];
  for (const session of deniedSessions) {
    const context = setupHome(session);
    await context.initial;
    assert.equal(listCalls(context).length, 0);
    assert.equal(context.page.data.canPrewarehouseOutbound, false);
    assert.equal(context.page.data.outboundCountReady, false);
    assert.equal(context.page.data.outboundCountLoading, false);
    assert.equal(context.page.data.outboundCountError, '');
  }

  const auth = deferred();
  const missingPages = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER' },
  }, (options, url) => {
    if (url.pathname === '/auth/me') return auth.promise;
    return undefined;
  });
  await tick();
  assert.equal(listCalls(missingPages).length, 0);
  assert.equal(missingPages.page.data.canPrewarehouseOutbound, false);
  assert.equal(missingPages.page.data.outboundCountReady, false);
  assert.equal(
    missingPages.calls.filter((call) => call.path === '/auth/me').length,
    1,
  );
  auth.resolve({ allowed_pages: ALLOWED_PAGES });
  await missingPages.initial;
  assert.equal(missingPages.page.data.canPrewarehouseOutbound, true);
  assert.equal(listCalls(missingPages).length, 1);
  assert.equal(missingPages.page.data.outboundCountReady, true);
  assert.equal(listCalls(missingPages)[0].method, undefined);
  assert.equal(listUrl(listCalls(missingPages)[0]).searchParams.get('status'), 'COMPLETED');

  const denied = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER' },
  }, (options, url) => {
    if (url.pathname === '/auth/me') return { allowed_pages: ['dashboard'] };
    return undefined;
  });
  await denied.initial;
  assert.equal(listCalls(denied).length, 0);
  assert.equal(denied.page.data.canPrewarehouseOutbound, false);
  assert.equal(denied.page.data.outboundCountReady, false);
});

test('M193 retrying a failed permission confirmation fetches counts only after the grant is confirmed', async () => {
  let phase = 'fail';
  const context = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER' },
  }, (options, url) => {
    if (url.pathname === '/auth/me') {
      if (phase === 'fail') throw httpError(500, '权限服务暂不可用');
      return { allowed_pages: ALLOWED_PAGES };
    }
    if (url.pathname === OUTBOUND_ORDERS) {
      return listPage([rawOrder('auth-1', 'LOADED')], url);
    }
    return undefined;
  });
  await context.initial;
  assert.equal(listCalls(context).length, 0);
  assert.equal(context.page.data.countPermissionRetryable, true);
  assert.equal(context.page.data.canPrewarehouseOutbound, false);
  assert.equal(context.page.data.outboundCountReady, false);

  phase = 'ok';
  await context.page.retryPrewarehouseCountPermission();
  assert.equal(context.page.data.countPermissionRetryable, false);
  assert.equal(context.page.data.canPrewarehouseOutbound, true);
  assert.equal(listCalls(context).length, 1);
  assert.equal(context.page.data.outboundCountReady, true);
  assert.equal(context.page.data.outboundCountTotal, 1);
  assert.deepEqual(cardCounts(context.page), [0, 1, 0, 0]);
});

test('M193 traverses every COMPLETED page with limit 200 and sums only the four pending logistics statuses', async () => {
  const signedAndPending = ['NOT_LOADED', 'LOADED', 'SHIPPED', 'HANDED_OVER', 'SIGNED'];
  const orders = Array.from({ length: 205 }, (_, index) => rawOrder(
    `order-${String(index).padStart(3, '0')}`,
    signedAndPending[index % signedAndPending.length],
    { loading_status: index % 2 ? 'NOT_LOADED' : 'SIGNED' },
  ));
  const context = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ALLOWED_PAGES },
  }, (options, url) => listPage(orders, url));
  await context.initial;

  const calls = listCalls(context);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((call) => {
    const url = listUrl(call);
    return {
      warehouseId: url.searchParams.get('warehouse_id'),
      status: url.searchParams.get('status'),
      limit: url.searchParams.get('limit'),
      offset: url.searchParams.get('offset'),
    };
  }), [
    { warehouseId: '11', status: 'COMPLETED', limit: '200', offset: '0' },
    { warehouseId: '11', status: 'COMPLETED', limit: '200', offset: '200' },
  ]);
  assert.equal(context.page.data.outboundCountReady, true);
  assert.equal(context.page.data.outboundCountLoading, false);
  assert.equal(context.page.data.outboundCountError, '');
  assert.equal(context.page.data.outboundCountEmpty, false);
  assert.equal(context.page.data.outboundCountCards.length, 4);
  assert.deepEqual(
    context.page.data.outboundCountCards.map((item) => item.key),
    TODO_STATUSES,
  );
  assert.deepEqual(
    context.page.data.outboundCountCards.map((item) => item.label),
    TODO_LABELS,
  );
  assert.deepEqual(cardCounts(context.page), [41, 41, 41, 41]);
  assert.equal(context.page.data.outboundCountTotal, 164);
});

test('M193 PENDING, PARTIAL, SIGNED and unknown statuses never enter the four pending counts', async () => {
  const orders = [
    rawOrder('completed-not-loaded', 'NOT_LOADED'),
    rawOrder('completed-loaded', 'LOADED'),
    rawOrder('completed-shipped', 'SHIPPED'),
    rawOrder('completed-handed-over', 'HANDED_OVER'),
    rawOrder('completed-signed', 'SIGNED'),
    rawOrder('completed-unknown', 'NOT_A_STATUS'),
    rawOrder('pending', 'NOT_LOADED', { status: 'PENDING' }),
    rawOrder('partial', 'LOADED', { status: 'PARTIAL' }),
    rawOrder('cancelled', 'HANDED_OVER', { status: 'CANCELLED' }),
  ];
  const context = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ALLOWED_PAGES },
  }, (options, url) => listPage(orders, url));
  await context.initial;

  assert.equal(context.page.data.outboundCountReady, true);
  assert.deepEqual(cardCounts(context.page), [1, 1, 1, 1]);
  assert.equal(context.page.data.outboundCountTotal, 4);
  assert.equal(context.page.data.outboundCountEmpty, false);
});

test('M225 withdrawn orders never enter the four pending counts; false or missing keeps legacy counts', async () => {
  const orders = [
    rawOrder('withdrawn-not-loaded', 'NOT_LOADED', { withdrawn: true }),
    rawOrder('withdrawn-loaded', 'LOADED', { withdrawn: true }),
    rawOrder('withdrawn-shipped', 'SHIPPED', { withdrawn: true }),
    rawOrder('withdrawn-handed-over', 'HANDED_OVER', { withdrawn: true }),
    rawOrder('withdrawn-signed', 'SIGNED', { withdrawn: true }),
    rawOrder('normal-not-loaded', 'NOT_LOADED'),
    rawOrder('false-loaded', 'LOADED', { withdrawn: false }),
    rawOrder('normal-shipped', 'SHIPPED'),
    rawOrder('false-handed-over', 'HANDED_OVER', { withdrawn: false }),
  ];
  const context = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ALLOWED_PAGES },
  }, (options, url) => listPage(orders, url));
  await context.initial;

  assert.equal(context.page.data.outboundCountReady, true);
  assert.deepEqual(cardCounts(context.page), [1, 1, 1, 1]);
  assert.equal(context.page.data.outboundCountTotal, 4);
  assert.equal(context.page.data.outboundCountEmpty, false);
  assert.equal(context.page.data.outboundCountCards.every((item) => item.key !== 'SIGNED'), true);

  const allWithdrawn = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ALLOWED_PAGES },
  }, (options, url) => listPage([
    rawOrder('withdrawn-only-1', 'NOT_LOADED', { withdrawn: true }),
    rawOrder('withdrawn-only-2', 'HANDED_OVER', { withdrawn: true }),
  ], url));
  await allWithdrawn.initial;
  assert.equal(allWithdrawn.page.data.outboundCountReady, true);
  assert.deepEqual(cardCounts(allWithdrawn.page), [0, 0, 0, 0]);
  assert.equal(allWithdrawn.page.data.outboundCountTotal, 0);
  assert.equal(allWithdrawn.page.data.outboundCountEmpty, true);
});

test('M193 an empty COMPLETED result is a successful zero state, not an error or stale value', async () => {
  const context = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ALLOWED_PAGES },
  });
  await context.initial;
  assert.equal(context.page.data.outboundCountReady, true);
  assert.equal(context.page.data.outboundCountLoading, false);
  assert.equal(context.page.data.outboundCountError, '');
  assert.equal(context.page.data.outboundCountStale, false);
  assert.equal(context.page.data.outboundCountEmpty, true);
  assert.deepEqual(cardCounts(context.page), [0, 0, 0, 0]);
  assert.equal(context.page.data.outboundCountTotal, 0);
});

test('M193 an initial load failure exposes retry without ready counts, then retry succeeds', async () => {
  let phase = 'fail';
  const context = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ALLOWED_PAGES },
  }, (options, url) => {
    if (url.pathname !== OUTBOUND_ORDERS) return undefined;
    if (phase === 'fail') throw httpError(500, '服务暂时不可用');
    return listPage([
      rawOrder('retry-loaded-1', 'LOADED'),
      rawOrder('retry-loaded-2', 'LOADED'),
    ], url);
  });
  await context.initial;
  assert.equal(context.page.data.outboundCountReady, false);
  assert.equal(context.page.data.outboundCountLoading, false);
  assert.equal(context.page.data.outboundCountStale, false);
  assert.equal(context.page.data.outboundCountEmpty, false);
  assert.equal(context.page.data.outboundCountError, '服务暂时不可用');
  assert.equal(context.page.data.outboundCountTotal, 0);
  assert.deepEqual(cardCounts(context.page), [0, 0, 0, 0]);

  phase = 'ok';
  const retry = context.page.retryOutboundCounts();
  assert.equal(context.page.data.outboundCountLoading, true);
  assert.equal(context.page.data.outboundCountError, '');
  await retry;
  assert.equal(context.page.data.outboundCountReady, true);
  assert.equal(context.page.data.outboundCountError, '');
  assert.deepEqual(cardCounts(context.page), [0, 2, 0, 0]);
  assert.equal(context.page.data.outboundCountTotal, 2);
  assert.equal(listCalls(context).length, 2);
});

test('M193 a refresh failure keeps the last successful counts, marks them stale, and retry updates them', async () => {
  let phase = 'initial';
  const initialOrders = [
    rawOrder('old-1', 'NOT_LOADED'),
    rawOrder('old-2', 'NOT_LOADED'),
    rawOrder('old-3', 'LOADED'),
  ];
  const updatedOrders = [
    rawOrder('new-1', 'NOT_LOADED'),
    rawOrder('new-2', 'LOADED'),
    rawOrder('new-3', 'LOADED'),
    rawOrder('new-4', 'SHIPPED'),
    rawOrder('new-5', 'SHIPPED'),
    rawOrder('new-6', 'HANDED_OVER'),
    rawOrder('new-7', 'HANDED_OVER'),
    rawOrder('new-8', 'SIGNED'),
  ];
  const context = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ALLOWED_PAGES },
  }, (options, url) => {
    if (url.pathname !== OUTBOUND_ORDERS) return undefined;
    if (phase === 'fail') throw httpError(500, '刷新服务暂不可用');
    return listPage(phase === 'initial' ? initialOrders : updatedOrders, url);
  });
  await context.initial;
  assert.equal(context.page.data.outboundCountReady, true);
  assert.deepEqual(cardCounts(context.page), [2, 1, 0, 0]);
  assert.equal(context.page.data.outboundCountTotal, 3);

  phase = 'fail';
  await context.page.onShow();
  assert.equal(context.page.data.outboundCountReady, true);
  assert.equal(context.page.data.outboundCountLoading, false);
  assert.equal(context.page.data.outboundCountStale, true);
  assert.equal(context.page.data.outboundCountError, '刷新服务暂不可用');
  assert.deepEqual(cardCounts(context.page), [2, 1, 0, 0]);
  assert.equal(context.page.data.outboundCountTotal, 3);

  phase = 'updated';
  const retry = context.page.retryOutboundCounts();
  assert.equal(context.page.data.outboundCountLoading, true);
  assert.equal(context.page.data.outboundCountError, '');
  assert.deepEqual(cardCounts(context.page), [2, 1, 0, 0]);
  await retry;
  assert.equal(context.page.data.outboundCountReady, true);
  assert.equal(context.page.data.outboundCountLoading, false);
  assert.equal(context.page.data.outboundCountStale, false);
  assert.equal(context.page.data.outboundCountError, '');
  assert.deepEqual(cardCounts(context.page), [1, 2, 2, 2]);
  assert.equal(context.page.data.outboundCountTotal, 7);
  assert.equal(listCalls(context).length, 3);
});

test('M193 incomplete pages, duplicate orders and another warehouse fail instead of undercounting', async () => {
  const firstPage = Array.from(
    { length: 200 },
    (_, index) => rawOrder(`short-${index}`, 'NOT_LOADED'),
  );
  const short = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ALLOWED_PAGES },
  }, (options, url) => {
    if (url.pathname !== OUTBOUND_ORDERS) return undefined;
    const offset = Number(url.searchParams.get('offset'));
    return {
      warehouse_id: 11,
      orders: offset === 0 ? firstPage : [],
      total: 205,
      limit: 200,
      offset,
    };
  });
  await short.initial;
  assert.equal(short.page.data.outboundCountReady, false);
  assert.match(short.page.data.outboundCountError, /未读取完整/);
  assert.equal(short.page.data.outboundCountTotal, 0);

  const duplicate = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ALLOWED_PAGES },
  }, (options, url) => {
    if (url.pathname !== OUTBOUND_ORDERS) return undefined;
    const order = rawOrder('duplicate', 'NOT_LOADED');
    return {
      warehouse_id: 11,
      orders: [order, { ...order }],
      total: 2,
      limit: 200,
      offset: 0,
    };
  });
  await duplicate.initial;
  assert.equal(duplicate.page.data.outboundCountReady, false);
  assert.match(duplicate.page.data.outboundCountError, /未读取完整/);

  const wrongWarehouse = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ALLOWED_PAGES },
  }, (options, url) => {
    if (url.pathname !== OUTBOUND_ORDERS) return undefined;
    return listPage([
      rawOrder('foreign', 'NOT_LOADED', { warehouse_id: 22 }),
    ], url);
  });
  await wrongWarehouse.initial;
  assert.equal(wrongWarehouse.page.data.outboundCountReady, false);
  assert.match(wrongWarehouse.page.data.outboundCountError, /不属于当前仓库/);
});

test('M193 a 403 list response hides old counts as a permission error and retry can recover', async () => {
  let denied = false;
  const context = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ALLOWED_PAGES },
  }, (options, url) => {
    if (url.pathname !== OUTBOUND_ORDERS) return undefined;
    if (denied) throw httpError(403, 'forbidden');
    return listPage([rawOrder('allowed', 'HANDED_OVER')], url);
  });
  await context.initial;
  assert.deepEqual(cardCounts(context.page), [0, 0, 0, 1]);
  assert.equal(context.page.data.outboundCountTotal, 1);

  denied = true;
  await context.page.onShow();
  assert.equal(context.page.data.outboundCountReady, false);
  assert.equal(context.page.data.outboundCountLoading, false);
  assert.equal(context.page.data.outboundCountStale, false);
  assert.equal(context.page.data.outboundCountError, '当前账号没有该作业权限');
  assert.equal(context.page.data.outboundCountTotal, 0);
  assert.deepEqual(cardCounts(context.page), [0, 0, 0, 0]);

  denied = false;
  await context.page.retryOutboundCounts();
  assert.equal(context.page.data.outboundCountReady, true);
  assert.equal(context.page.data.outboundCountError, '');
  assert.deepEqual(cardCounts(context.page), [0, 0, 0, 1]);
});

test('M193 onShow and pull-down refresh reload counts and always stop the pull-down indicator', async () => {
  const versions = [
    [rawOrder('v1', 'NOT_LOADED')],
    [rawOrder('v2-a', 'LOADED'), rawOrder('v2-b', 'LOADED')],
    [
      rawOrder('v3-a', 'SHIPPED'),
      rawOrder('v3-b', 'SHIPPED'),
      rawOrder('v3-c', 'SHIPPED'),
    ],
  ];
  let calls = 0;
  const context = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ALLOWED_PAGES },
  }, (options, url) => {
    if (url.pathname !== OUTBOUND_ORDERS) return undefined;
    const orders = versions[Math.min(calls, versions.length - 1)];
    calls += 1;
    return listPage(orders, url);
  });
  await context.initial;
  assert.equal(context.page.data.outboundCountTotal, 1);
  assert.equal(context.stopCount, 0);

  await context.page.onShow();
  assert.equal(context.page.data.outboundCountTotal, 2);
  assert.deepEqual(cardCounts(context.page), [0, 2, 0, 0]);
  assert.equal(context.stopCount, 0);

  await context.page.onPullDownRefresh();
  assert.equal(context.page.data.outboundCountTotal, 3);
  assert.deepEqual(cardCounts(context.page), [0, 0, 3, 0]);
  assert.equal(context.stopCount, 1);
  assert.equal(listCalls(context).length, 3);
});

test('M193 warehouse switching clears old counts, retries the new warehouse, and ignores the late old response', async () => {
  const oldStarted = deferred();
  const oldGate = deferred();
  let failNewWarehouse = true;
  const context = setupHome({
    warehouseId: 11,
    user: {
      role: 'VIEWER',
      allowed_pages: ALLOWED_PAGES,
      warehouse_ids: [11, 22],
    },
  }, (options, url) => {
    if (url.pathname !== OUTBOUND_ORDERS) return undefined;
    const warehouseId = url.searchParams.get('warehouse_id');
    if (warehouseId === '11') {
      oldStarted.resolve();
      return oldGate.promise;
    }
    if (warehouseId === '22') {
      if (failNewWarehouse) throw httpError(500, '新仓待办加载失败');
      return listPage([
        rawOrder('new-1', 'LOADED', { warehouse_id: 22 }),
        rawOrder('new-2', 'LOADED', { warehouse_id: 22 }),
      ], url);
    }
    throw new Error(`unexpected warehouse ${warehouseId}`);
  }, {
    warehouses: [
      { warehouse_id: 11, warehouse_name: '一号仓' },
      { warehouse_id: 22, warehouse_name: '二号仓' },
    ],
  });
  await oldStarted.promise;
  await tick();
  assert.equal(context.page.data.warehouses.length, 2);

  const switching = context.page.onWarehouseChange({ detail: { value: 1 } });
  assert.equal(context.page.data.warehouseId, '22');
  assert.equal(context.page.data.outboundCountReady, false);
  assert.equal(context.page.data.outboundCountLoading, true);
  await switching;
  assert.equal(context.page.data.canPrewarehouseOutbound, true);
  assert.equal(context.page.data.outboundCountReady, false);
  assert.equal(context.page.data.outboundCountStale, false);
  assert.equal(context.page.data.outboundCountError, '新仓待办加载失败');
  assert.equal(context.page.data.outboundCountTotal, 0);
  assert.deepEqual(cardCounts(context.page), [0, 0, 0, 0]);
  const newWarehouseCall = listCalls(context)
    .find((call) => listUrl(call).searchParams.get('warehouse_id') === '22');
  assert.ok(newWarehouseCall);

  failNewWarehouse = false;
  await context.page.retryOutboundCounts();
  assert.equal(context.page.data.outboundCountReady, true);
  assert.equal(context.page.data.outboundCountError, '');
  assert.deepEqual(cardCounts(context.page), [0, 2, 0, 0]);
  assert.equal(context.page.data.outboundCountTotal, 2);

  const oldCall = listCalls(context)
    .find((call) => listUrl(call).searchParams.get('warehouse_id') === '11');
  oldGate.resolve(listPage(
    Array.from({ length: 7 }, (_, index) => rawOrder(`old-${index}`, 'NOT_LOADED')),
    listUrl(oldCall),
  ));
  await context.initial;
  assert.equal(context.page.data.warehouseId, '22');
  assert.equal(context.page.data.outboundCountReady, true);
  assert.deepEqual(cardCounts(context.page), [0, 2, 0, 0]);
  assert.equal(context.page.data.outboundCountTotal, 2);
  assert.equal(context.page.data.outboundCountError, '');
});

test('M193 an older overlapping onShow result cannot overwrite the newest reload', async () => {
  const gates = [deferred(), deferred()];
  const started = [deferred(), deferred()];
  let callNo = 0;
  const context = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ALLOWED_PAGES },
  }, (options, url) => {
    if (url.pathname !== OUTBOUND_ORDERS) return undefined;
    const index = callNo;
    callNo += 1;
    started[index].resolve();
    return gates[index].promise;
  });
  await started[0].promise;
  await tick();
  const second = context.page.onShow();
  await started[1].promise;
  gates[1].resolve(listPage(
    [rawOrder('newest', 'HANDED_OVER')],
    listUrl(listCalls(context)[1]),
  ));
  await second;
  assert.equal(context.page.data.outboundCountReady, true);
  assert.deepEqual(cardCounts(context.page), [0, 0, 0, 1]);
  assert.equal(context.page.data.outboundCountTotal, 1);

  gates[0].resolve(listPage(
    Array.from({ length: 5 }, (_, index) => rawOrder(`older-${index}`, 'NOT_LOADED')),
    listUrl(listCalls(context)[0]),
  ));
  await context.initial;
  assert.equal(context.page.data.outboundCountReady, true);
  assert.deepEqual(cardCounts(context.page), [0, 0, 0, 1]);
  assert.equal(context.page.data.outboundCountTotal, 1);
});

test('M193 unloading ignores a late count response', async () => {
  const started = deferred();
  const gate = deferred();
  const context = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ALLOWED_PAGES },
  }, (options, url) => {
    if (url.pathname !== OUTBOUND_ORDERS) return undefined;
    started.resolve();
    return gate.promise;
  });
  await started.promise;
  assert.equal(context.page.data.outboundCountLoading, true);
  context.page.onUnload();
  gate.resolve(listPage(
    Array.from({ length: 5 }, (_, index) => rawOrder(`late-${index}`, 'NOT_LOADED')),
    listUrl(listCalls(context)[0]),
  ));
  await context.initial;
  assert.equal(context.page.data.outboundCountReady, false);
  assert.equal(context.page.data.outboundCountTotal, 0);
  assert.deepEqual(cardCounts(context.page), [0, 0, 0, 0]);
});

test('M193 entry stays permission-gated and navigates to M187; template has four count cells, retry and no write or polling path', async () => {
  const denied = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ['dashboard'] },
  });
  await denied.initial;
  assert.equal(listCalls(denied).length, 0);
  denied.page.openPrewarehouseOutboundLogistics();
  assert.equal(denied.navigations.length, 0);
  assert.equal(denied.toasts.at(-1).title, '当前账号没有该作业权限');

  const failed = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ALLOWED_PAGES },
  }, (options, url) => {
    if (url.pathname !== OUTBOUND_ORDERS) return undefined;
    throw httpError(500, '待办数暂不可用');
  });
  await failed.initial;
  assert.equal(failed.page.data.outboundCountReady, false);
  failed.page.openPrewarehouseOutboundLogistics();
  assert.equal(failed.navigations.at(-1).url, '/pages/prewarehouse-outbound-logistics/index');

  const root = path.join(__dirname, '..');
  const pageRoot = path.join(root, 'pages', 'home');
  const template = fs.readFileSync(path.join(pageRoot, 'index.wxml'), 'utf8');
  const pageSource = fs.readFileSync(path.join(pageRoot, 'index.js'), 'utf8');
  const styles = fs.readFileSync(path.join(pageRoot, 'index.wxss'), 'utf8');
  const config = JSON.parse(fs.readFileSync(path.join(pageRoot, 'index.json'), 'utf8'));
  const utilitySource = fs.readFileSync(
    path.join(root, 'utils', 'home-outbound-counts.js'),
    'utf8',
  );
  assert.equal(config.enablePullDownRefresh, true);
  assert.ok(pageSource.includes('async onPullDownRefresh()'));
  assert.ok(pageSource.includes('retryOutboundCounts()'));
  assert.ok(pageSource.includes('syncOutboundCounts(session)'));
  for (const text of [
    'class="logistics-todo-panel"',
    '物流待办',
    '总待物流 {{outboundCountTotal}} 项',
    'wx:for="{{outboundCountCards}}"',
    '{{item.label}}',
    '{{item.count}}',
    '重试 →',
    '正在汇总当前仓已确认整单…',
    '刷新失败，显示上次成功结果',
    '当前仓暂无待装车、待发运、待交接或待签收的整单',
  ]) {
    assert.ok(template.includes(text), text);
  }
  const panelStart = template.indexOf('<view class="logistics-todo-panel">');
  const cardStart = template.lastIndexOf('<view class="work-card', panelStart);
  const cardArrow = template.indexOf('<view class="work-arrow">', panelStart);
  assert.ok(cardStart > 0);
  assert.ok(cardArrow > panelStart);
  assert.ok(template.slice(cardStart, panelStart).includes(
    'bindtap="openPrewarehouseOutboundLogistics"',
  ));
  const panel = template.slice(panelStart, cardArrow);
  assert.ok(panel.includes('catchtap="retryOutboundCounts"'));
  assert.equal(panel.includes('bindtap'), false);
  assert.equal(panel.includes('<button'), false);
  assert.ok(panel.includes('<block wx:if="{{outboundCountReady}}">'));
  assert.equal(template.includes('已签收'), false);
  assert.equal(styles.includes('.logistics-todo-grid'), true);
  for (const source of [pageSource, utilitySource]) {
    assert.equal(/setInterval|setTimeout/.test(source), false);
  }
  assert.equal(/wx\.(?:set|get|remove)Storage/.test(pageSource), false);
  assert.equal(/wx\.(?:set|get|remove)Storage/.test(utilitySource), false);
  assert.equal(/\bmethod\s*:\s*['"](?:POST|PUT|PATCH|DELETE)/i.test(utilitySource), false);
  assert.equal(/\b(?:POST|PUT|PATCH|DELETE)\b/.test(utilitySource), false);
});

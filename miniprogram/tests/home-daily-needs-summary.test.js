const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  installMock,
  instantiate,
  loadPage,
} = require('./page-harness');
const {
  APPLICATION_STATUS_DEFINITIONS,
  APPROVED_PROGRESS_DEFINITIONS,
  DAILY_NEEDS_SUMMARY_PATH,
  buildDailyNeedsSummaryPath,
  loadDailyNeedsSummary,
  normalizeDailyNeedsSummary,
} = require('../utils/home-daily-needs-summary');

const ALLOWED_PAGES = ['dashboard', 'shipyard-outbound'];
const APP_KEYS = ['DRAFT', 'PENDING', 'APPROVED', 'REJECTED'];
const APP_LABELS = ['草稿', '待审批', '已批准', '已驳回'];
const PROGRESS_KEYS = [
  'UNLINKED',
  'PENDING',
  'PARTIAL',
  'COMPLETED_NOT_LOADED',
  'COMPLETED_LOADED',
  'COMPLETED_SHIPPED',
  'COMPLETED_HANDED_OVER',
  'COMPLETED_SIGNED',
];
const PROGRESS_LABELS = [
  '待关联出库',
  '出库待确认',
  '部分确认待继续',
  '待装车',
  '待发运',
  '待交接',
  '待签收',
  '已签收',
];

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

function summaryValue(applications = {}, progress = {}, warehouseId = 11) {
  const applicationStatus = {};
  for (const key of APP_KEYS) applicationStatus[key] = applications[key] || 0;
  const approvedProgress = {};
  for (const key of PROGRESS_KEYS) approvedProgress[key] = progress[key] || 0;
  return {
    warehouse_id: warehouseId,
    total: APP_KEYS.reduce((sum, key) => sum + applicationStatus[key], 0),
    application_status: applicationStatus,
    approved_outbound_progress: approvedProgress,
  };
}

function fullSummary() {
  return summaryValue({
    DRAFT: 4,
    PENDING: 5,
    APPROVED: 36,
    REJECTED: 6,
  }, {
    UNLINKED: 1,
    PENDING: 2,
    PARTIAL: 3,
    COMPLETED_NOT_LOADED: 4,
    COMPLETED_LOADED: 5,
    COMPLETED_SHIPPED: 6,
    COMPLETED_HANDED_OVER: 7,
    COMPLETED_SIGNED: 8,
  }, 11);
}

function summaryCalls(context) {
  return context.calls.filter((call) => (
    new URL(call.path, 'http://localhost').pathname === DAILY_NEEDS_SUMMARY_PATH
  ));
}

function summaryUrl(call) {
  return new URL(call.path, 'http://localhost');
}

function appCounts(page) {
  return page.data.dailySummaryApplicationCards.map((item) => item.count);
}

function progressCounts(page) {
  return page.data.dailySummaryProgressCards.map((item) => item.count);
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
      if (url.pathname === '/shipyard/prewarehouse/outbound-orders') {
        return {
          warehouse_id: current?.warehouseId,
          orders: [],
          total: 0,
          offset: 0,
          limit: 200,
        };
      }
      if (url.pathname === DAILY_NEEDS_SUMMARY_PATH) return summaryValue();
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
  context.setSession = (next) => {
    current = next;
  };
  return context;
}

test('M206 helper requests only the summary GET and exposes independent four-state and eight-bucket cards', async () => {
  assert.equal(buildDailyNeedsSummaryPath(11), `${DAILY_NEEDS_SUMMARY_PATH}?warehouse_id=11`);
  assert.equal(buildDailyNeedsSummaryPath(' 22 '), `${DAILY_NEEDS_SUMMARY_PATH}?warehouse_id=22`);
  for (const invalid of [null, undefined, '', '0', 'abc', 0, -1, 1.5]) {
    assert.throws(() => buildDailyNeedsSummaryPath(invalid), /当前仓库无效/);
  }
  assert.deepEqual(
    APPLICATION_STATUS_DEFINITIONS.map((item) => [item.key, item.label]),
    APP_KEYS.map((key, index) => [key, APP_LABELS[index]]),
  );
  assert.deepEqual(
    APPROVED_PROGRESS_DEFINITIONS.map((item) => [item.key, item.label]),
    PROGRESS_KEYS.map((key, index) => [key, PROGRESS_LABELS[index]]),
  );

  const calls = [];
  const result = await loadDailyNeedsSummary({
    warehouseId: 11,
    requestFn: async (options) => {
      calls.push(options);
      return fullSummary();
    },
  });
  assert.deepEqual(calls, [{
    method: 'GET',
    path: `${DAILY_NEEDS_SUMMARY_PATH}?warehouse_id=11`,
  }]);
  assert.equal(result.warehouse_id, '11');
  assert.equal(result.total, 51);
  assert.equal(result.approved_total, 36);
  assert.deepEqual(result.application_status, {
    DRAFT: 4,
    PENDING: 5,
    APPROVED: 36,
    REJECTED: 6,
  });
  assert.deepEqual(result.approved_outbound_progress, {
    UNLINKED: 1,
    PENDING: 2,
    PARTIAL: 3,
    COMPLETED_NOT_LOADED: 4,
    COMPLETED_LOADED: 5,
    COMPLETED_SHIPPED: 6,
    COMPLETED_HANDED_OVER: 7,
    COMPLETED_SIGNED: 8,
  });
  assert.deepEqual(
    result.application_cards.map((item) => [item.key, item.label, item.count]),
    APP_KEYS.map((key, index) => [key, APP_LABELS[index], [4, 5, 36, 6][index]]),
  );
  assert.deepEqual(
    result.progress_cards.map((item) => [item.key, item.label, item.count]),
    PROGRESS_KEYS.map((key, index) => [key, PROGRESS_LABELS[index], index + 1]),
  );
  assert.equal(result.application_cards[1].label, '待审批');
  assert.equal(result.progress_cards[1].label, '出库待确认');
  assert.equal(result.empty, false);
  assert.equal(result.progress_empty, false);

  const zero = await loadDailyNeedsSummary({
    warehouseId: 11,
    requestFn: async () => summaryValue(),
  });
  assert.equal(zero.total, 0);
  assert.equal(zero.approved_total, 0);
  assert.deepEqual(zero.application_cards.map((item) => item.count), [0, 0, 0, 0]);
  assert.deepEqual(zero.progress_cards.map((item) => item.count), [0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(zero.empty, true);
  assert.equal(zero.progress_empty, true);

  const cancelled = await loadDailyNeedsSummary({
    warehouseId: 11,
    requestFn: async () => ({ malformed: true }),
    isCurrent: () => false,
  });
  assert.equal(cancelled, null);
  await assert.rejects(
    () => loadDailyNeedsSummary({ requestFn: null, warehouseId: 11 }),
    /日需待办汇总加载失败/,
  );
});

test('M206 helper rejects malformed, wrong-warehouse, partial, non-integer and inconsistent summaries', () => {
  const missingApplication = summaryValue({ DRAFT: 1 });
  delete missingApplication.application_status.REJECTED;
  const missingProgress = summaryValue({ APPROVED: 1 }, { UNLINKED: 1 });
  delete missingProgress.approved_outbound_progress.COMPLETED_SIGNED;
  const decimalApplication = summaryValue({ DRAFT: 1 });
  decimalApplication.application_status.DRAFT = 1.5;
  const stringProgress = summaryValue({ APPROVED: 1 }, { UNLINKED: 1 });
  stringProgress.approved_outbound_progress.PENDING = '0';
  const applicationSum = summaryValue({ DRAFT: 1 });
  applicationSum.total = 2;
  const progressSum = summaryValue({ APPROVED: 1 }, { UNLINKED: 1 });
  progressSum.approved_outbound_progress.UNLINKED = 2;

  const invalidCases = [
    [null, /返回格式不正确/],
    [summaryValue({ DRAFT: 1 }, {}, 22), /不属于当前仓库/],
    [{ ...summaryValue({ DRAFT: 1 }), warehouse_id: '11' }, /不属于当前仓库/],
    [{ ...summaryValue({ DRAFT: 1 }), total: -1 }, /数据不完整/],
    [missingApplication, /数据不完整/],
    [missingProgress, /数据不完整/],
    [decimalApplication, /数据不完整/],
    [stringProgress, /数据不完整/],
    [applicationSum, /申请状态合计不一致/],
    [progressSum, /配送进度合计不一致/],
  ];
  for (const [payload, pattern] of invalidCases) {
    assert.throws(() => normalizeDailyNeedsSummary(payload, 11), pattern);
  }
  assert.throws(() => normalizeDailyNeedsSummary(summaryValue(), 0), /当前仓库无效/);

  const zero = normalizeDailyNeedsSummary(summaryValue(), 11);
  assert.equal(zero.empty, true);
  assert.equal(zero.progress_empty, true);
});

test('M206 summary requests only after confirmed shipyard-outbound access and a valid warehouse', async () => {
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
      warehouseId: 'abc',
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
    assert.equal(summaryCalls(context).length, 0);
    assert.equal(context.page.data.dailySummaryReady, false);
    assert.equal(context.page.data.dailySummaryLoading, false);
    assert.equal(context.page.data.dailySummaryError, '');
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
  assert.equal(summaryCalls(missingPages).length, 0);
  assert.equal(missingPages.page.data.dailySummaryReady, false);
  assert.equal(missingPages.page.data.dailySummaryLoading, false);
  assert.equal(
    missingPages.calls.filter((call) => call.path === '/auth/me').length,
    1,
  );
  auth.resolve({ allowed_pages: ALLOWED_PAGES });
  await missingPages.initial;
  assert.equal(summaryCalls(missingPages).length, 1);
  assert.equal(summaryUrl(summaryCalls(missingPages)[0]).searchParams.get('warehouse_id'), '11');
  assert.equal(summaryCalls(missingPages)[0].method, 'GET');
  const authCallIndex = missingPages.calls.findIndex((call) => call.path === '/auth/me');
  const summaryCallIndex = missingPages.calls.findIndex((call) => (
    new URL(call.path, 'http://localhost').pathname === DAILY_NEEDS_SUMMARY_PATH
  ));
  assert.equal(authCallIndex >= 0 && authCallIndex < summaryCallIndex, true);
  assert.equal(missingPages.page.data.dailySummaryReady, true);
  assert.equal(missingPages.page.data.dailySummaryError, '');

  const deniedAuth = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER' },
  }, (options, url) => {
    if (url.pathname === '/auth/me') return { allowed_pages: ['dashboard'] };
    return undefined;
  });
  await deniedAuth.initial;
  assert.equal(summaryCalls(deniedAuth).length, 0);
  assert.equal(deniedAuth.page.data.dailySummaryReady, false);
  assert.equal(deniedAuth.page.data.dailySummaryError, '');

  const revoked = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ALLOWED_PAGES },
  }, (options, url) => {
    if (url.pathname === DAILY_NEEDS_SUMMARY_PATH) return fullSummary();
    return undefined;
  });
  await revoked.initial;
  assert.equal(revoked.page.data.dailySummaryReady, true);
  assert.equal(summaryCalls(revoked).length, 1);
  revoked.setSession({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ['dashboard'] },
  });
  await revoked.page.onShow();
  assert.equal(summaryCalls(revoked).length, 1);
  assert.equal(revoked.page.data.canPrewarehouseOutbound, false);
  assert.equal(revoked.page.data.dailySummaryReady, false);
  assert.equal(revoked.page.data.dailySummaryTotal, 0);
  assert.deepEqual(appCounts(revoked.page), [0, 0, 0, 0]);
  assert.deepEqual(progressCounts(revoked.page), [0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(revoked.page.data.dailySummaryError, '');
});

test('M206 page renders four application states and eight approved-progress buckets independently', async () => {
  const context = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ALLOWED_PAGES },
  }, (options, url) => {
    if (url.pathname === DAILY_NEEDS_SUMMARY_PATH) return fullSummary();
    return undefined;
  });
  await context.initial;
  const page = context.page;
  assert.equal(page.data.dailySummaryReady, true);
  assert.equal(page.data.dailySummaryLoading, false);
  assert.equal(page.data.dailySummaryError, '');
  assert.equal(page.data.dailySummaryStale, false);
  assert.equal(page.data.dailySummaryTotal, 51);
  assert.equal(page.data.dailySummaryApprovedTotal, 36);
  assert.equal(page.data.dailySummaryEmpty, false);
  assert.equal(page.data.dailySummaryProgressEmpty, false);
  assert.deepEqual(page.data.dailySummaryApplicationCards.map((item) => item.key), APP_KEYS);
  assert.deepEqual(page.data.dailySummaryApplicationCards.map((item) => item.label), APP_LABELS);
  assert.deepEqual(appCounts(page), [4, 5, 36, 6]);
  assert.deepEqual(page.data.dailySummaryProgressCards.map((item) => item.key), PROGRESS_KEYS);
  assert.deepEqual(page.data.dailySummaryProgressCards.map((item) => item.label), PROGRESS_LABELS);
  assert.deepEqual(progressCounts(page), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.notEqual(
    page.data.dailySummaryApplicationCards.find((item) => item.key === 'PENDING').label,
    page.data.dailySummaryProgressCards.find((item) => item.key === 'PENDING').label,
  );

  const dailyCalls = context.calls.filter((call) => (
    new URL(call.path, 'http://localhost').pathname.startsWith('/shipyard/prewarehouse/daily-needs')
  ));
  assert.equal(dailyCalls.length, 1);
  assert.equal(
    new URL(dailyCalls[0].path, 'http://localhost').pathname,
    DAILY_NEEDS_SUMMARY_PATH,
  );
  assert.equal(
    context.calls.some((call) => /^(POST|PUT|PATCH|DELETE)$/i.test(String(call.method || 'GET'))),
    false,
  );
});

test('M206 successful zero and no-approved summaries show real zeros with distinct empty states', async () => {
  const zero = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ALLOWED_PAGES },
  }, (options, url) => {
    if (url.pathname === DAILY_NEEDS_SUMMARY_PATH) return summaryValue();
    return undefined;
  });
  await zero.initial;
  assert.equal(zero.page.data.dailySummaryReady, true);
  assert.equal(zero.page.data.dailySummaryStale, false);
  assert.equal(zero.page.data.dailySummaryTotal, 0);
  assert.equal(zero.page.data.dailySummaryApprovedTotal, 0);
  assert.equal(zero.page.data.dailySummaryEmpty, true);
  assert.equal(zero.page.data.dailySummaryProgressEmpty, true);
  assert.deepEqual(appCounts(zero.page), [0, 0, 0, 0]);
  assert.deepEqual(progressCounts(zero.page), [0, 0, 0, 0, 0, 0, 0, 0]);

  const noApproved = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ALLOWED_PAGES },
  }, (options, url) => {
    if (url.pathname === DAILY_NEEDS_SUMMARY_PATH) {
      return summaryValue({ DRAFT: 2, REJECTED: 1 });
    }
    return undefined;
  });
  await noApproved.initial;
  assert.equal(noApproved.page.data.dailySummaryReady, true);
  assert.equal(noApproved.page.data.dailySummaryTotal, 3);
  assert.equal(noApproved.page.data.dailySummaryApprovedTotal, 0);
  assert.equal(noApproved.page.data.dailySummaryEmpty, false);
  assert.equal(noApproved.page.data.dailySummaryProgressEmpty, true);
  assert.deepEqual(progressCounts(noApproved.page), [0, 0, 0, 0, 0, 0, 0, 0]);
});

test('M206 initial failure shows an error without ready zeros, then retry succeeds without navigating', async () => {
  let phase = 'fail';
  const context = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ALLOWED_PAGES },
  }, (options, url) => {
    if (url.pathname !== DAILY_NEEDS_SUMMARY_PATH) return undefined;
    if (phase === 'fail') throw httpError(500, '日需汇总暂不可用');
    return summaryValue({ DRAFT: 2, APPROVED: 1 }, { UNLINKED: 1 });
  });
  await context.initial;
  assert.equal(context.page.data.dailySummaryReady, false);
  assert.equal(context.page.data.dailySummaryLoading, false);
  assert.equal(context.page.data.dailySummaryStale, false);
  assert.equal(context.page.data.dailySummaryError, '日需汇总暂不可用');
  assert.equal(context.page.data.dailySummaryTotal, 0);
  assert.deepEqual(appCounts(context.page), [0, 0, 0, 0]);
  assert.deepEqual(progressCounts(context.page), [0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(context.navigations.length, 0);

  phase = 'ok';
  const retry = context.page.retryDailyNeedsSummary();
  assert.equal(context.page.data.dailySummaryLoading, true);
  assert.equal(context.page.data.dailySummaryError, '');
  await retry;
  assert.equal(context.page.data.dailySummaryReady, true);
  assert.equal(context.page.data.dailySummaryError, '');
  assert.deepEqual(appCounts(context.page), [2, 0, 1, 0]);
  assert.deepEqual(progressCounts(context.page), [1, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(context.page.data.dailySummaryTotal, 3);
  assert.equal(context.navigations.length, 0);
  assert.equal(summaryCalls(context).length, 2);
});

test('M206 refresh failure keeps the last successful summary, marks it stale, and retry updates it', async () => {
  let phase = 'initial';
  const oldSummary = summaryValue({ DRAFT: 1, APPROVED: 1 }, { PENDING: 1 });
  const newSummary = summaryValue(
    { DRAFT: 2, PENDING: 1, APPROVED: 2, REJECTED: 1 },
    { UNLINKED: 1, PARTIAL: 1 },
  );
  const context = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ALLOWED_PAGES },
  }, (options, url) => {
    if (url.pathname !== DAILY_NEEDS_SUMMARY_PATH) return undefined;
    if (phase === 'fail') throw httpError(500, '刷新日需汇总失败');
    return phase === 'updated' ? newSummary : oldSummary;
  });
  await context.initial;
  assert.equal(context.page.data.dailySummaryReady, true);
  assert.deepEqual(appCounts(context.page), [1, 0, 1, 0]);
  assert.deepEqual(progressCounts(context.page), [0, 1, 0, 0, 0, 0, 0, 0]);
  assert.equal(context.page.data.dailySummaryTotal, 2);

  phase = 'fail';
  await context.page.onShow();
  assert.equal(context.page.data.dailySummaryReady, true);
  assert.equal(context.page.data.dailySummaryLoading, false);
  assert.equal(context.page.data.dailySummaryStale, true);
  assert.equal(context.page.data.dailySummaryError, '刷新日需汇总失败');
  assert.deepEqual(appCounts(context.page), [1, 0, 1, 0]);
  assert.deepEqual(progressCounts(context.page), [0, 1, 0, 0, 0, 0, 0, 0]);
  assert.equal(context.page.data.dailySummaryTotal, 2);

  phase = 'updated';
  const retry = context.page.retryDailyNeedsSummary();
  assert.equal(context.page.data.dailySummaryLoading, true);
  assert.equal(context.page.data.dailySummaryError, '');
  assert.deepEqual(appCounts(context.page), [1, 0, 1, 0]);
  await retry;
  assert.equal(context.page.data.dailySummaryReady, true);
  assert.equal(context.page.data.dailySummaryLoading, false);
  assert.equal(context.page.data.dailySummaryStale, false);
  assert.equal(context.page.data.dailySummaryError, '');
  assert.deepEqual(appCounts(context.page), [2, 1, 2, 1]);
  assert.deepEqual(progressCounts(context.page), [1, 0, 1, 0, 0, 0, 0, 0]);
  assert.equal(context.page.data.dailySummaryTotal, 6);
});

test('M206 401 and 403 clear previously shown summary numbers and surface readable errors', async () => {
  for (const [statusCode, expectedMessage] of [
    [401, '登录状态已失效，请重新登录'],
    [403, '当前账号没有该作业权限'],
  ]) {
    let phase = 'ok';
    const context = setupHome({
      warehouseId: 11,
      user: { role: 'VIEWER', allowed_pages: ALLOWED_PAGES },
    }, (options, url) => {
      if (url.pathname !== DAILY_NEEDS_SUMMARY_PATH) return undefined;
      if (phase === 'denied') throw httpError(statusCode, '服务端拒绝');
      return fullSummary();
    });
    await context.initial;
    assert.equal(context.page.data.dailySummaryReady, true);
    assert.equal(context.page.data.dailySummaryTotal, 51);

    phase = 'denied';
    await context.page.onShow();
    assert.equal(context.page.data.dailySummaryReady, false);
    assert.equal(context.page.data.dailySummaryLoading, false);
    assert.equal(context.page.data.dailySummaryStale, false);
    assert.equal(context.page.data.dailySummaryTotal, 0);
    assert.equal(context.page.data.dailySummaryApprovedTotal, 0);
    assert.deepEqual(appCounts(context.page), [0, 0, 0, 0]);
    assert.deepEqual(progressCounts(context.page), [0, 0, 0, 0, 0, 0, 0, 0]);
    assert.equal(context.page.data.dailySummaryError, expectedMessage);

    phase = 'ok';
    await context.page.retryDailyNeedsSummary();
    assert.equal(context.page.data.dailySummaryReady, true);
    assert.equal(context.page.data.dailySummaryError, '');
    assert.equal(context.page.data.dailySummaryTotal, 51);
  }
});

test('M206 malformed, wrong-warehouse and inconsistent page summaries fail without ready numbers', async () => {
  const stateSum = summaryValue({ DRAFT: 1 });
  stateSum.total = 2;
  const progressSum = summaryValue({ APPROVED: 1 }, { UNLINKED: 1 });
  progressSum.approved_outbound_progress.UNLINKED = 2;
  const cases = [
    ['malformed', { warehouse_id: 11 }, /数据不完整/],
    ['wrong warehouse', summaryValue({ DRAFT: 1 }, {}, 22), /不属于当前仓库/],
    ['state sum', stateSum, /申请状态合计不一致/],
    ['progress sum', progressSum, /配送进度合计不一致/],
  ];
  for (const [name, payload, pattern] of cases) {
    const context = setupHome({
      warehouseId: 11,
      user: { role: 'VIEWER', allowed_pages: ALLOWED_PAGES },
    }, (options, url) => {
      if (url.pathname === DAILY_NEEDS_SUMMARY_PATH) return payload;
      return undefined;
    });
    await context.initial;
    assert.equal(context.page.data.dailySummaryReady, false, name);
    assert.equal(context.page.data.dailySummaryLoading, false, name);
    assert.equal(context.page.data.dailySummaryStale, false, name);
    assert.equal(context.page.data.dailySummaryTotal, 0, name);
    assert.deepEqual(appCounts(context.page), [0, 0, 0, 0], name);
    assert.deepEqual(progressCounts(context.page), [0, 0, 0, 0, 0, 0, 0, 0], name);
    assert.match(context.page.data.dailySummaryError, pattern, name);
  }
});

test('M206 onShow and pull-down refresh reload summary and always stop the pull-down indicator', async () => {
  let version = 0;
  const context = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ALLOWED_PAGES },
  }, (options, url) => {
    if (url.pathname !== DAILY_NEEDS_SUMMARY_PATH) return undefined;
    version += 1;
    return summaryValue({ DRAFT: version });
  });
  await context.initial;
  assert.equal(context.page.data.dailySummaryTotal, 1);
  assert.equal(context.stopCount, 0);
  assert.equal(summaryCalls(context).length, 1);

  await context.page.onShow();
  assert.equal(context.page.data.dailySummaryTotal, 2);
  assert.equal(summaryCalls(context).length, 2);
  assert.equal(context.stopCount, 0);

  await context.page.onPullDownRefresh();
  assert.equal(context.page.data.dailySummaryTotal, 3);
  assert.equal(summaryCalls(context).length, 3);
  assert.equal(context.stopCount, 1);
});

test('M206 warehouse switching clears old summary, loads the new warehouse, and ignores the late old response', async () => {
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
    if (url.pathname !== DAILY_NEEDS_SUMMARY_PATH) return undefined;
    const warehouseId = url.searchParams.get('warehouse_id');
    if (warehouseId === '11') {
      oldStarted.resolve();
      return oldGate.promise;
    }
    if (warehouseId === '22') {
      if (failNewWarehouse) throw httpError(500, '新仓日需汇总失败');
      return summaryValue({ DRAFT: 2, APPROVED: 2 }, { PENDING: 2 }, 22);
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
  assert.equal(context.page.data.dailySummaryReady, false);
  assert.equal(context.page.data.dailySummaryLoading, true);
  assert.equal(context.page.data.dailySummaryTotal, 0);
  assert.deepEqual(appCounts(context.page), [0, 0, 0, 0]);
  await switching;
  assert.equal(context.page.data.canPrewarehouseOutbound, true);
  assert.equal(context.page.data.dailySummaryReady, false);
  assert.equal(context.page.data.dailySummaryStale, false);
  assert.equal(context.page.data.dailySummaryError, '新仓日需汇总失败');
  assert.equal(context.page.data.dailySummaryTotal, 0);
  assert.deepEqual(appCounts(context.page), [0, 0, 0, 0]);
  const newWarehouseCall = summaryCalls(context)
    .find((call) => summaryUrl(call).searchParams.get('warehouse_id') === '22');
  assert.ok(newWarehouseCall);

  failNewWarehouse = false;
  await context.page.retryDailyNeedsSummary();
  assert.equal(context.page.data.dailySummaryReady, true);
  assert.equal(context.page.data.dailySummaryError, '');
  assert.equal(context.page.data.dailySummaryTotal, 4);
  assert.deepEqual(appCounts(context.page), [2, 0, 2, 0]);
  assert.deepEqual(progressCounts(context.page), [0, 2, 0, 0, 0, 0, 0, 0]);

  const oldCall = summaryCalls(context)
    .find((call) => summaryUrl(call).searchParams.get('warehouse_id') === '11');
  oldGate.resolve(summaryValue({ DRAFT: 9, APPROVED: 1 }, { UNLINKED: 1 }, 11));
  await context.initial;
  assert.equal(context.page.data.warehouseId, '22');
  assert.equal(context.page.data.dailySummaryReady, true);
  assert.equal(context.page.data.dailySummaryTotal, 4);
  assert.deepEqual(appCounts(context.page), [2, 0, 2, 0]);
  assert.deepEqual(progressCounts(context.page), [0, 2, 0, 0, 0, 0, 0, 0]);
  assert.equal(context.page.data.dailySummaryError, '');
});

test('M206 an older overlapping onShow summary cannot overwrite the newest reload', async () => {
  const gates = [deferred(), deferred()];
  const started = [deferred(), deferred()];
  let callNo = 0;
  const context = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ALLOWED_PAGES },
  }, (options, url) => {
    if (url.pathname !== DAILY_NEEDS_SUMMARY_PATH) return undefined;
    const index = callNo;
    callNo += 1;
    started[index].resolve();
    return gates[index].promise;
  });
  await started[0].promise;
  await tick();
  const second = context.page.onShow();
  await started[1].promise;
  gates[1].resolve(summaryValue({ APPROVED: 1 }, { COMPLETED_HANDED_OVER: 1 }));
  await second;
  assert.equal(context.page.data.dailySummaryReady, true);
  assert.deepEqual(appCounts(context.page), [0, 0, 1, 0]);
  assert.deepEqual(progressCounts(context.page), [0, 0, 0, 0, 0, 0, 1, 0]);

  gates[0].resolve(summaryValue({ DRAFT: 5, APPROVED: 2 }, { UNLINKED: 2 }));
  await context.initial;
  assert.equal(context.page.data.dailySummaryReady, true);
  assert.deepEqual(appCounts(context.page), [0, 0, 1, 0]);
  assert.deepEqual(progressCounts(context.page), [0, 0, 0, 0, 0, 0, 1, 0]);
  assert.equal(context.page.data.dailySummaryTotal, 1);
});

test('M206 unloading ignores a late summary response', async () => {
  const started = deferred();
  const gate = deferred();
  const context = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ALLOWED_PAGES },
  }, (options, url) => {
    if (url.pathname !== DAILY_NEEDS_SUMMARY_PATH) return undefined;
    started.resolve();
    return gate.promise;
  });
  await started.promise;
  assert.equal(context.page.data.dailySummaryLoading, true);
  context.page.onUnload();
  gate.resolve(fullSummary());
  await context.initial;
  assert.equal(context.page.data.dailySummaryReady, false);
  assert.equal(context.page.data.dailySummaryTotal, 0);
  assert.deepEqual(appCounts(context.page), [0, 0, 0, 0]);
  assert.deepEqual(progressCounts(context.page), [0, 0, 0, 0, 0, 0, 0, 0]);
});

test('M206 daily card navigation, retry bindings and read-only polling/storage boundaries stay intact', async () => {
  const denied = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ['dashboard'] },
  });
  await denied.initial;
  assert.equal(summaryCalls(denied).length, 0);
  denied.page.openPrewarehouseDailyNeeds();
  assert.equal(denied.navigations.length, 0);
  assert.equal(denied.toasts.at(-1).title, '当前账号没有该作业权限');

  const context = setupHome({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ALLOWED_PAGES },
  }, (options, url) => {
    if (url.pathname === DAILY_NEEDS_SUMMARY_PATH) return fullSummary();
    return undefined;
  });
  await context.initial;
  context.page.openPrewarehouseDailyNeeds();
  assert.equal(context.navigations.at(-1).url, '/pages/prewarehouse-daily-needs/index');

  const root = path.join(__dirname, '..');
  const pageRoot = path.join(root, 'pages', 'home');
  const template = fs.readFileSync(path.join(pageRoot, 'index.wxml'), 'utf8');
  const pageSource = fs.readFileSync(path.join(pageRoot, 'index.js'), 'utf8');
  const styles = fs.readFileSync(path.join(pageRoot, 'index.wxss'), 'utf8');
  const config = JSON.parse(fs.readFileSync(path.join(pageRoot, 'index.json'), 'utf8'));
  const utilitySource = fs.readFileSync(
    path.join(root, 'utils', 'home-daily-needs-summary.js'),
    'utf8',
  );
  assert.equal(config.enablePullDownRefresh, true);
  assert.ok(pageSource.includes('async loadDailySummary(session)'));
  assert.ok(pageSource.includes('syncDailyNeedsSummary(session)'));
  assert.ok(pageSource.includes('retryDailyNeedsSummary()'));
  const pageDefinition = loadPage('pages/home/index.js');
  assert.equal(typeof pageDefinition.retryDailyNeedsSummary, 'function');
  assert.equal(typeof pageDefinition.syncDailyNeedsSummary, 'function');
  for (const text of [
    'class="logistics-todo-panel daily-summary-panel"',
    '日需待办',
    '共 {{dailySummaryTotal}} 条',
    '申请状态',
    '已批准日需 · 出库配送进度（{{dailySummaryApprovedTotal}} 条）',
    'wx:for="{{dailySummaryApplicationCards}}"',
    'wx:for="{{dailySummaryProgressCards}}"',
    '{{summaryItem.label}}',
    '{{summaryItem.count}}',
    'catchtap="retryDailyNeedsSummary"',
    '当前仓暂无日需',
    '当前仓已批准日需暂无出库配送进度',
    '刷新失败，显示上次成功结果',
    '正在读取当前仓日需待办与出库配送进度…',
  ]) {
    assert.ok(template.includes(text), text);
  }
  const panelStart = template.indexOf('<view class="logistics-todo-panel daily-summary-panel">');
  const cardStart = template.lastIndexOf('<view class="work-card', panelStart);
  const cardArrow = template.indexOf('<view class="work-arrow">', panelStart);
  assert.ok(cardStart > 0);
  assert.ok(cardArrow > panelStart);
  assert.ok(template.slice(cardStart, panelStart).includes(
    'bindtap="openPrewarehouseDailyNeeds"',
  ));
  const panel = template.slice(panelStart, cardArrow);
  assert.ok(panel.includes('catchtap="retryDailyNeedsSummary"'));
  assert.equal(panel.includes('bindtap'), false);
  assert.equal(panel.includes('<button'), false);
  assert.equal(template.includes('已签收'), false);
  assert.equal(styles.includes('.daily-summary-section-title'), true);
  assert.equal(template.includes('<rich-text'), false);
  for (const source of [pageSource, utilitySource]) {
    assert.equal(/setInterval|setTimeout/.test(source), false);
    assert.equal(/wx\.(?:set|get|remove)Storage/.test(source), false);
  }
  assert.equal(/wx\.(?:set|get|remove)Storage/.test(pageSource), false);
  assert.equal(/\bmethod\s*:\s*['"](?:POST|PUT|PATCH|DELETE)/i.test(utilitySource), false);
  assert.equal(/\b(?:POST|PUT|PATCH|DELETE)\b/.test(utilitySource), false);
  assert.equal(utilitySource.includes('outbound-orders'), false);
  assert.equal(utilitySource.includes('/shipyard/prewarehouse/daily-needs?'), false);
});

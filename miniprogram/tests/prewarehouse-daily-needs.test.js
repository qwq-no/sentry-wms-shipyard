const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  APPLICATION_STATUS_OPTIONS,
  SITE_FIELDS,
  buildAssignmentsPayload,
  buildDailyNeedApplicationSubmitPath,
  buildDailyNeedAssignmentsPath,
  buildDailyNeedHistoryPath,
  buildDailyNeedPath,
  buildDailyNeedSiteStatusPath,
  buildDailyNeedsPath,
  buildDeliveryResourcesPath,
  buildDeliveryWorkersPath,
  buildSiteStatusPayload,
  canWritePrewarehouseDailyNeeds,
  decorateDailyNeedDetail,
  describeDailyNeedError,
  hasPrewarehouseDailyNeedsAccess,
  isEditableApplicationStatus,
  mergeUniqueDailyNeeds,
  needsPrewarehouseDailyNeedsPermission,
  normalizeHistoryPayload,
  normalizeDeliveryOptions,
  savedAssignmentsValid,
  siteFormFromDetail,
  summarizeChanges,
} = require('../utils/prewarehouse-daily-needs');
const {
  installMock,
  instantiate,
  loadPage,
} = require('./page-harness');

const DAILY_PATH = '/shipyard/prewarehouse/daily-needs';
const WAREHOUSE_ID = 11;
const NEED_ID = '11111111-1111-4111-8111-111111111111';
const NEED_ID_2 = '22222222-2222-4222-8222-222222222222';
const SESSION_WRITE = {
  token: 'token-for-test-only',
  warehouseId: WAREHOUSE_ID,
  user: {
    role: 'OUTBOUND',
    username: 'outbound-196',
    allowed_pages: ['dashboard', 'shipyard-outbound'],
  },
};
const SESSION_READ = {
  token: 'token-for-test-only',
  warehouseId: WAREHOUSE_ID,
  user: {
    role: 'VIEWER',
    username: 'viewer-196',
    allowed_pages: ['shipyard-outbound'],
  },
};

const clone = (value) => JSON.parse(JSON.stringify(value));
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const eventOf = (dataset, detailValue = '') => ({
  currentTarget: { dataset },
  detail: { value: detailValue },
});
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

function httpError(statusCode, message = '') {
  const error = new Error(message || `HTTP ${statusCode}`);
  error.statusCode = statusCode;
  error.response = {
    statusCode,
    data: { message },
  };
  return error;
}

function httpReasonError(statusCode, reason, message = '') {
  const error = httpError(statusCode, message);
  error.response.data.reason = reason;
  return error;
}

function requestInfo(options) {
  const url = new URL(`http://test${options.path}`);
  return {
    method: String(options.method || 'GET').toUpperCase(),
    pathname: url.pathname,
    params: Object.fromEntries(url.searchParams.entries()),
    data: options.data,
  };
}

function makeItem(index, overrides = {}) {
  const number = String(index).padStart(3, '0');
  return {
    id: `need-${number}`,
    warehouse_id: WAREHOUSE_ID,
    version: 3,
    ship_no: `H-196-${number}`,
    section_no: `SEC-${number}`,
    pallet_no: `P-${number}`,
    pallet_name: `托盘 ${number}`,
    work_order_status: '需求中',
    applicant_name: '申请人甲',
    department: '管电部',
    delivery_address: '船厂 1 号门',
    contact_name: '联系人甲',
    contact_phone: '00000000000',
    demand_window_text: '2026-12-28 上午 · 原样时间文字',
    arrival_status: '未到',
    confirmation_status: '未确认',
    confirmed_by: '',
    completed_at: null,
    application_status: 'PENDING',
    submitted_by: '提交人甲',
    submitted_at: '2026-12-28T01:00:00Z',
    decided_by: '',
    decided_at: null,
    rejection_reason: '',
    created_at: '2026-12-27T23:00:00Z',
    updated_at: '2026-12-28T02:00:00Z',
    ...overrides,
  };
}

function makeDetail(overrides = {}) {
  return {
    ...makeItem(196, {
      id: NEED_ID,
      ship_no: 'H-196 工程甲',
      section_no: 'SEC-196',
      pallet_no: 'P-196',
      pallet_name: '托盘甲',
      work_order_status: '需求中',
      applicant_name: '申请人甲',
      department: '管电部',
      delivery_address: '船厂 1 号门',
      contact_name: '联系人甲',
      contact_phone: '00000000000',
      demand_window_text: '2026-12-28 上午 08:00-12:00 原样',
      arrival_status: '未到',
      confirmation_status: '未确认',
      confirmed_by: '',
      completed_at: null,
      application_status: 'REJECTED',
      submitted_by: '提交人甲',
      decided_by: '经理甲',
      decided_at: '2026-12-28T02:00:00Z',
      rejection_reason: '资源不足：需重新安排',
      version: 7,
    }),
    assignments: [
      {
        resource_id: 'r1',
        worker_id: 'w1',
        resource_name: '配送资源甲',
        worker_name: '配送员甲',
      },
      {
        resource_id: 'r2',
        worker_id: 'w2',
        resource_name: '配送资源乙',
        worker_name: '配送员乙',
      },
      {
        resource_id: 'r3',
        worker_id: 'w3',
        resource_name: '配送资源丙',
        worker_name: '配送员丙',
      },
    ],
    ...overrides,
  };
}

function makeSiteHistory(overrides = {}) {
  return {
    id: 'history-2',
    type: 'SITE_STATUS_UPDATED',
    actor_id: 9,
    actor_name: '现场员工甲',
    at: '2026-12-28T05:00:00Z',
    from_status: 'PENDING',
    to_status: 'PENDING',
    changes: {
      work_order_status: { from: '需求中', to: '现场完工' },
      arrival_status: { from: '未到', to: '已到' },
      confirmation_status: { from: '未确认', to: '现场确认' },
      confirmed_by: { from: '', to: '现场员工乙' },
      completed_at: { from: null, to: '2026-12-28T09:30:00+08:00' },
    },
    ...overrides,
  };
}

const RESOURCE_ITEMS = [
  { id: 'r1', name: '配送资源甲', is_active: true },
  { id: 'r2', name: '配送资源乙', is_active: true },
  { id: 'r3', name: '配送资源丙', is_active: true },
  { id: 'r4', name: '配送资源丁（启用）', is_active: true },
  { id: 'r5', name: '配送资源已停用', is_active: false },
];
const WORKER_ITEMS = [
  { id: 'w1', name: '配送员甲', is_active: true },
  { id: 'w2', name: '配送员乙', is_active: true },
  { id: 'w3', name: '配送员丙', is_active: true },
  { id: 'w4', name: '配送员丁（启用）', is_active: true },
  { id: 'w5', name: '配送员已停用', is_active: false },
];

function masterResponse(info, warehouseId = WAREHOUSE_ID) {
  if (info.method !== 'GET') return null;
  if (info.pathname === buildDeliveryResourcesPath(warehouseId).split('?')[0]
    && info.params.warehouse_id === String(warehouseId)) {
    return {
      items: clone(RESOURCE_ITEMS),
      total: RESOURCE_ITEMS.length,
    };
  }
  if (info.pathname === buildDeliveryWorkersPath(warehouseId).split('?')[0]
    && info.params.warehouse_id === String(warehouseId)) {
    return {
      items: clone(WORKER_ITEMS),
      total: WORKER_ITEMS.length,
    };
  }
  return null;
}

function listHandler(allItems, seen = []) {
  return (options) => {
    const info = requestInfo(options);
    if (info.method === 'GET' && info.pathname === DAILY_PATH) {
      seen.push(info);
      const offset = Number(info.params.offset || 0);
      const limit = Number(info.params.limit || 20);
      return {
        items: clone(allItems.slice(offset, offset + limit)),
        total: allItems.length,
      };
    }
    if (info.method === 'GET' && info.pathname === '/warehouses/list') {
      return { warehouses: [] };
    }
    if (info.method === 'GET' && info.pathname === '/shipyard/prewarehouse/outbound-orders') {
      return { orders: [], total: 0, offset: 0, limit: 200 };
    }
    throw httpError(404, 'unexpected request');
  };
}

function createEnv(session, handler, options = {}) {
  const env = {
    requests: [],
    toasts: [],
    navigations: [],
    relaunches: [],
    stopPullDownRefresh: 0,
    currentSession: session,
    masterHandler: Object.prototype.hasOwnProperty.call(options, 'masterHandler')
      ? options.masterHandler
      : masterResponse,
  };
  installMock('utils/session.js', {
    requireSession: () => env.currentSession,
    saveSession: (next) => {
      env.currentSession = next;
      return next;
    },
    clearSession: () => {
      env.currentSession = null;
    },
  });
  installMock('utils/request.js', {
    request: async (options) => {
      env.requests.push({ ...options });
      if (typeof env.masterHandler === 'function') {
        const master = env.masterHandler(requestInfo(options));
        if (master) return master;
      }
      if (!handler) return { items: [], total: 0 };
      return handler(options, env);
    },
  });
  global.wx = {
    showToast: (options) => env.toasts.push(options),
    navigateTo: (options) => env.navigations.push(options),
    reLaunch: (options) => env.relaunches.push(options),
    stopPullDownRefresh: () => {
      env.stopPullDownRefresh += 1;
    },
    showModal: () => {},
  };
  env.page = instantiate(loadPage('pages/prewarehouse-daily-needs/index.js'));
  env.setSession = (next) => {
    env.currentSession = next;
  };
  return env;
}

async function startPage(env) {
  const loadResult = env.page.onLoad();
  const showResult = env.page.onShow();
  await Promise.all([loadResult, showResult]);
  await flush();
  return env;
}

test('M196 helper gates access, serializes filters, encodes paths and builds the strict site payload', () => {
  const writer = {
    warehouseId: 11,
    user: { role: 'SHIPYARD_MANAGER', allowed_pages: ['shipyard-outbound'] },
  };
  const viewer = {
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ['shipyard-outbound'] },
  };
  assert.equal(hasPrewarehouseDailyNeedsAccess(writer), true);
  assert.equal(hasPrewarehouseDailyNeedsAccess(viewer), true);
  assert.equal(hasPrewarehouseDailyNeedsAccess({ warehouseId: null, user: writer.user }), false);
  assert.equal(hasPrewarehouseDailyNeedsAccess({
    warehouseId: 11,
    user: { role: 'OUTBOUND', allowed_pages: ['dashboard'] },
  }), false);
  assert.equal(hasPrewarehouseDailyNeedsAccess({
    warehouseId: '0',
    user: { role: 'OUTBOUND', allowed_pages: ['shipyard-outbound'] },
  }), false);
  assert.equal(needsPrewarehouseDailyNeedsPermission({
    warehouseId: 11,
    user: { role: 'OUTBOUND' },
  }), true);
  for (const role of ['ADMIN', 'SHIPYARD_MANAGER', 'OUTBOUND']) {
    assert.equal(canWritePrewarehouseDailyNeeds({
      warehouseId: 11,
      user: { role, allowed_pages: ['shipyard-outbound'] },
    }), true, role);
  }
  for (const role of ['VIEWER', 'RECEIVER']) {
    assert.equal(canWritePrewarehouseDailyNeeds({
      warehouseId: 11,
      user: { role, allowed_pages: ['shipyard-outbound'] },
    }), false, role);
  }

  const listPath = buildDailyNeedsPath({
    warehouseId: 11,
    applicationStatus: 'pending',
    shipNo: ' H-1 ',
    palletNo: 'P&2',
    q: '管电 甲',
    limit: 20,
    offset: 40,
  });
  const listUrl = new URL(`http://test${listPath}`);
  assert.equal(listUrl.pathname, DAILY_PATH);
  assert.deepEqual(Object.fromEntries(listUrl.searchParams.entries()), {
    warehouse_id: '11',
    application_status: 'PENDING',
    ship_no: 'H-1',
    pallet_no: 'P&2',
    q: '管电 甲',
    limit: '20',
    offset: '40',
  });
  assert.equal(buildDailyNeedsPath({
    warehouseId: 11,
    applicationStatus: 'NOT_A_STATUS',
    limit: 20,
  }).includes('application_status='), false);
  assert.equal(buildDailyNeedPath('need/a b'), `${DAILY_PATH}/need%2Fa%20b`);
  assert.equal(buildDailyNeedHistoryPath('need/a b'), `${DAILY_PATH}/need%2Fa%20b/history`);
  assert.equal(buildDailyNeedSiteStatusPath('need/a b'), `${DAILY_PATH}/need%2Fa%20b/site-status`);

  const payload = buildSiteStatusPayload({
    work_order_status: '现场自己填的状态',
    arrival_status: '',
    confirmation_status: '现场确认中',
    confirmed_by: null,
    completed_at: '2026-12-28T10:00:00+08:00',
    ship_no: 'must-not-send',
    version: 999,
  });
  assert.deepEqual(Object.keys(payload), SITE_FIELDS);
  assert.deepEqual(payload, {
    work_order_status: '现场自己填的状态',
    arrival_status: '',
    confirmation_status: '现场确认中',
    confirmed_by: '',
    completed_at: '2026-12-28T10:00:00+08:00',
  });
});

test('M196 missing allowed_pages waits for auth, retries a failed confirmation, and only then reads', async () => {
  let authAttempts = 0;
  const listSeen = [];
  const env = createEnv({
    warehouseId: WAREHOUSE_ID,
    user: { role: 'OUTBOUND', username: 'missing-pages-196' },
  }, async (options) => {
    const info = requestInfo(options);
    if (info.pathname === '/auth/me') {
      authAttempts += 1;
      if (authAttempts === 1) throw httpError(500, 'auth unavailable');
      return { allowed_pages: ['shipyard-outbound'] };
    }
    if (info.method === 'GET' && info.pathname === DAILY_PATH) {
      listSeen.push(info);
      return { items: [makeItem(1)], total: 1 };
    }
    throw httpError(404);
  });

  await startPage(env);
  assert.equal(authAttempts, 1);
  assert.equal(listSeen.length, 0);
  assert.equal(env.page.data.canUse, false);
  assert.equal(env.page.data.permissionRetryable, true);
  assert.equal(env.page.data.accessError, '无法确认当前账号的查看权限，请重试');

  await env.page.onRetryPermission();
  assert.equal(authAttempts, 2);
  assert.equal(listSeen.length, 1);
  assert.deepEqual(env.requests.map((item) => requestInfo(item).pathname), [
    '/auth/me',
    '/auth/me',
    DAILY_PATH,
  ]);
  assert.equal(env.currentSession.user.allowed_pages.includes('shipyard-outbound'), true);
  assert.equal(env.page.data.canUse, true);
  assert.equal(env.page.data.permissionRetryable, false);
  assert.equal(env.page.data.items.length, 1);
});

test('M196 no warehouse, denied page grant, and denied auth confirmation send zero business requests', async () => {
  for (const session of [
    {
      warehouseId: 11,
      user: { role: 'OUTBOUND', allowed_pages: ['dashboard'] },
    },
    {
      warehouseId: null,
      user: { role: 'OUTBOUND', allowed_pages: ['shipyard-outbound'] },
    },
    {
      warehouseId: '0',
      user: { role: 'OUTBOUND', allowed_pages: ['shipyard-outbound'] },
    },
  ]) {
    const env = createEnv(session, () => {
      throw new Error('must not request');
    });
    await startPage(env);
    assert.equal(env.requests.length, 0);
    assert.equal(env.page.data.canUse, false);
    assert.equal(env.page.data.accessError.length > 0, true);
    await env.page.onPullDownRefresh();
    assert.equal(env.requests.length, 0);
  }

  const denied = createEnv({
    warehouseId: 11,
    user: { role: 'OUTBOUND' },
  }, async (options) => {
    if (requestInfo(options).pathname === '/auth/me') {
      return { allowed_pages: ['dashboard'] };
    }
    throw new Error('must not request business');
  });
  await startPage(denied);
  assert.equal(denied.page.data.canUse, false);
  assert.equal(denied.page.data.permissionRetryable, false);
  assert.equal(denied.page.data.accessError, '当前账号没有该作业权限');
  assert.deepEqual(denied.requests.map((item) => requestInfo(item).pathname), ['/auth/me']);
});

test('M196 read access covers VIEWER and RECEIVER while only ADMIN, manager and OUTBOUND may edit', async () => {
  const cases = [
    ['VIEWER', true, false],
    ['RECEIVER', true, false],
    ['ADMIN', true, true],
    ['SHIPYARD_MANAGER', true, true],
    ['OUTBOUND', true, true],
  ];
  for (const [role, canUse, canWrite] of cases) {
    let detail = makeDetail();
    const env = createEnv({
      warehouseId: WAREHOUSE_ID,
      user: { role, allowed_pages: ['shipyard-outbound'] },
    }, async (options) => {
      const info = requestInfo(options);
      if (info.method === 'GET' && info.pathname === DAILY_PATH) {
        return { items: [makeItem(1)], total: 1 };
      }
      if (info.method === 'GET' && info.pathname === buildDailyNeedPath(NEED_ID)) {
        return clone(detail);
      }
      if (info.method === 'GET' && info.pathname === buildDailyNeedHistoryPath(NEED_ID)) {
        return { items: [], total: 0 };
      }
      throw httpError(404);
    });
    await startPage(env);
    assert.equal(env.page.data.canUse, canUse, role);
    assert.equal(env.page.data.canWrite, canWrite, role);
    await env.page.openDetail(eventOf({ id: NEED_ID }));
    assert.equal(env.page.data.detail.id, NEED_ID, role);
    if (!canWrite) {
      const before = env.requests.length;
      await env.page.saveSiteStatus();
      assert.equal(env.requests.length, before, `${role} cannot send a write`);
      env.page.onSiteFieldInput(eventOf({ field: 'work_order_status' }, 'viewer edit'));
      assert.equal(env.page.data.siteForm.work_order_status, '需求中', role);
    }
  }
});

test('M196 filters change drafts without requests, apply all four statuses plus ship/pallet/q, and clear', async () => {
  const seen = [];
  const env = createEnv(SESSION_WRITE, listHandler([], seen));
  await startPage(env);
  assert.deepEqual(APPLICATION_STATUS_OPTIONS.map((item) => item.value), [
    '',
    'DRAFT',
    'PENDING',
    'APPROVED',
    'REJECTED',
  ]);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].params.application_status, undefined);
  const beforeDraft = env.requests.length;
  env.page.onDraftStatusTap(eventOf({ value: 'PENDING' }));
  env.page.onDraftShipNoInput(eventOf({}, ' H-196 '));
  env.page.onDraftPalletNoInput(eventOf({}, 'P-007'));
  env.page.onDraftQInput(eventOf({}, ' 管电 '));
  assert.equal(env.requests.length, beforeDraft);
  assert.equal(env.page.data.appliedApplicationStatus, '');
  await env.page.onApplyFilters();
  assert.equal(seen.length, 2);
  assert.deepEqual({
    application_status: seen[1].params.application_status,
    ship_no: seen[1].params.ship_no,
    pallet_no: seen[1].params.pallet_no,
    q: seen[1].params.q,
    limit: seen[1].params.limit,
    offset: seen[1].params.offset,
  }, {
    application_status: 'PENDING',
    ship_no: 'H-196',
    pallet_no: 'P-007',
    q: '管电',
    limit: '20',
    offset: '0',
  });
  assert.equal(env.page.data.draftShipNo, 'H-196');
  assert.equal(env.page.data.draftQ, '管电');

  for (const status of ['DRAFT', 'APPROVED', 'REJECTED']) {
    env.page.onDraftStatusTap(eventOf({ value: status }));
    await env.page.onApplyFilters();
    assert.equal(seen.at(-1).params.application_status, status);
  }
  await env.page.onClearFilters();
  const cleared = seen.at(-1).params;
  assert.equal(cleared.application_status, undefined);
  assert.equal(cleared.ship_no, undefined);
  assert.equal(cleared.pallet_no, undefined);
  assert.equal(cleared.q, undefined);
  assert.equal(env.page.data.draftApplicationStatus, '');
  assert.equal(env.page.data.appliedApplicationStatus, '');
  assert.equal(env.page.data.draftShipNo, '');
});

test('M196 list follows backend total with limit 20, loads more without repeats, and guards double clicks', async () => {
  const all = Array.from({ length: 45 }, (_, index) => makeItem(index));
  const seen = [];
  const env = createEnv(SESSION_WRITE, listHandler(all, seen));
  await startPage(env);
  assert.equal(env.page.data.items.length, 20);
  assert.equal(env.page.data.total, 45);
  assert.equal(env.page.data.nextOffset, 20);
  assert.equal(env.page.data.listHasMore, true);
  assert.equal(seen.length, 1);

  const firstMore = env.page.onLoadMore();
  const duplicateMore = env.page.onLoadMore();
  assert.equal(duplicateMore, undefined);
  await firstMore;
  assert.equal(seen.length, 2);
  assert.equal(seen[1].params.offset, '20');
  assert.equal(env.page.data.items.length, 40);
  assert.equal(env.page.data.listHasMore, true);

  await env.page.onLoadMore();
  assert.equal(seen.length, 3);
  assert.equal(seen[2].params.offset, '40');
  assert.equal(env.page.data.items.length, 45);
  assert.equal(env.page.data.total, 45);
  assert.equal(env.page.data.listHasMore, false);
  assert.equal(env.page.data.listMoreLoading, false);
  assert.equal(new Set(env.page.data.items.map((item) => item.id)).size, 45);
  assert.deepEqual(seen.map((item) => item.params.limit), ['20', '20', '20']);
  assert.equal(await env.page.onReachBottom(), undefined);
  assert.equal(seen.length, 3);
});

test('M196 load-more failure keeps existing rows and retries the same offset', async () => {
  let failMore = true;
  const all = Array.from({ length: 25 }, (_, index) => makeItem(index));
  const env = createEnv(SESSION_WRITE, async (options) => {
    const info = requestInfo(options);
    if (info.method !== 'GET' || info.pathname !== DAILY_PATH) throw httpError(404);
    const offset = Number(info.params.offset || 0);
    if (offset === 20 && failMore) throw httpError(500, 'temporary');
    return {
      items: clone(all.slice(offset, offset + 20)),
      total: all.length,
    };
  });
  await startPage(env);
  await env.page.onLoadMore();
  assert.equal(env.page.data.items.length, 20);
  assert.equal(env.page.data.listMoreLoading, false);
  assert.equal(env.page.data.listHasMore, true);
  assert.match(env.page.data.listMoreError, /加载更多失败/);
  assert.equal(env.page.data.listMoreNeedsRefresh, false);
  failMore = false;
  await env.page.onRetryLoadMore();
  assert.equal(env.requests.at(-1).path.includes('offset=20'), true);
  assert.equal(env.page.data.items.length, 25);
  assert.equal(env.page.data.listMoreError, '');
  assert.equal(env.page.data.listHasMore, false);
});

test('M196 old filter responses and old load-more responses cannot overwrite newer applied filters', async () => {
  const first = deferred();
  const second = deferred();
  let listCalls = 0;
  const env = createEnv(SESSION_WRITE, (options) => {
    const info = requestInfo(options);
    if (info.method === 'GET' && info.pathname === DAILY_PATH) {
      listCalls += 1;
      if (listCalls === 1) return first.promise;
      if (listCalls === 2) return second.promise;
    }
    throw httpError(404);
  });
  env.page.onLoad();
  const initial = env.page.onShow();
  env.page.onDraftStatusTap(eventOf({ value: 'PENDING' }));
  const applied = env.page.onApplyFilters();
  second.resolve({ items: [makeItem(1, { application_status: 'PENDING' })], total: 1 });
  await applied;
  await flush();
  assert.equal(env.page.data.items[0].id, 'need-001');
  assert.equal(env.page.data.appliedApplicationStatus, 'PENDING');
  first.resolve({ items: [makeItem(2, { application_status: 'DRAFT' })], total: 1 });
  await initial;
  await flush();
  assert.equal(env.page.data.items.length, 1);
  assert.equal(env.page.data.items[0].id, 'need-001');
  assert.equal(env.page.data.items[0].application_status, 'PENDING');
  assert.equal(env.page.data.appliedApplicationStatus, 'PENDING');
});

test('M196 empty, first error, refresh error and retry use honest states; pull-down finally stops', async () => {
  let mode = 'error';
  let listCalls = 0;
  const env = createEnv(SESSION_WRITE, async (options) => {
    const info = requestInfo(options);
    if (info.method !== 'GET' || info.pathname !== DAILY_PATH) throw httpError(404);
    listCalls += 1;
    if (mode === 'error') throw httpError(500, 'temporary');
    if (mode === 'empty') return { items: [], total: 0 };
    return { items: [makeItem(listCalls)], total: 1 };
  });
  await startPage(env);
  assert.equal(env.page.data.items.length, 0);
  assert.equal(env.page.data.listReady, false);
  assert.equal(env.page.data.listError, '服务暂时不可用，请稍后重试');

  mode = 'empty';
  await env.page.onRetryList();
  assert.equal(env.page.data.listReady, true);
  assert.equal(env.page.data.items.length, 0);
  assert.equal(env.page.data.total, 0);
  assert.equal(env.page.data.listError, '');

  mode = 'data';
  await env.page.onRetryList();
  const firstId = env.page.data.items[0].id;
  const callsBeforeRefresh = listCalls;
  mode = 'error';
  await env.page.onPullDownRefresh();
  assert.equal(listCalls, callsBeforeRefresh + 1);
  assert.equal(env.stopPullDownRefresh, 1);
  assert.equal(env.page.data.items.length, 1);
  assert.equal(env.page.data.items[0].id, firstId);
  assert.equal(env.page.data.listStale, true);
  assert.match(env.page.data.listError, /刷新失败/);
  assert.match(env.page.data.listError, /已保留上次结果/);
  mode = 'data2';
  await env.page.onRetryList();
  assert.equal(env.page.data.listStale, false);
  assert.equal(env.page.data.listError, '');
  assert.notEqual(env.page.data.items[0].id, firstId);
});

test('M196 401 and 403 clear old list, detail and history, show a readable error and can recover', async () => {
  for (const statusCode of [401, 403]) {
    let denied = false;
    const env = createEnv(SESSION_WRITE, async (options) => {
      const info = requestInfo(options);
      if (denied) throw httpError(statusCode, 'server raw detail must not leak');
      if (info.method === 'GET' && info.pathname === DAILY_PATH) {
        return { items: [makeItem(1)], total: 1 };
      }
      if (info.method === 'GET' && info.pathname === buildDailyNeedPath(NEED_ID)) {
        return makeDetail();
      }
      if (info.method === 'GET' && info.pathname === buildDailyNeedHistoryPath(NEED_ID)) {
        return { items: [makeSiteHistory()], total: 1 };
      }
      throw httpError(404);
    });
    await startPage(env);
    await env.page.openDetail(eventOf({ id: NEED_ID }));
    assert.equal(env.page.data.items.length, 1);
    assert.equal(env.page.data.detail.id, NEED_ID);
    assert.equal(env.page.data.history.length, 1);
    denied = true;
    await env.page.onRetryList();
    assert.equal(env.page.data.items.length, 0, statusCode);
    assert.equal(env.page.data.total, 0);
    assert.equal(env.page.data.detail, null, statusCode);
    assert.equal(env.page.data.detailId, '', statusCode);
    assert.equal(env.page.data.history.length, 0, statusCode);
    assert.equal(env.page.data.siteForm.work_order_status, '', statusCode);
    assert.equal(env.page.data.listError, statusCode === 401
      ? '登录已过期，请重新登录'
      : '当前账号没有该作业权限');
    assert.equal(env.page.data.listError.includes('must not leak'), false);
    denied = false;
    await env.page.onRetryList();
    assert.equal(env.page.data.items.length, 1, statusCode);
    assert.equal(env.page.data.canWrite, true, statusCode);
  }
});

test('M196 warehouse switch clears old rows immediately and ignores the old warehouse late response', async () => {
  const oldGate = deferred();
  const newGate = deferred();
  let listCalls = 0;
  const env = createEnv(SESSION_WRITE, (options) => {
    const info = requestInfo(options);
    if (info.method === 'GET' && info.pathname === DAILY_PATH) {
      listCalls += 1;
      return listCalls === 1 ? oldGate.promise : newGate.promise;
    }
    if (info.pathname === '/warehouses/list') return { warehouses: [] };
    throw httpError(404);
  });
  env.page.onLoad();
  const oldLoad = env.page.onShow();
  await flush();
  env.setSession({
    ...SESSION_WRITE,
    warehouseId: 12,
    user: clone(SESSION_WRITE.user),
  });
  const newLoad = env.page.onShow();
  assert.equal(env.page.data.items.length, 0);
  assert.equal(env.page.data.detail, null);
  newGate.resolve({ items: [makeItem(1, { id: 'new-warehouse-row', warehouse_id: 12 })], total: 1 });
  await newLoad;
  assert.equal(env.page.data.items[0].id, 'new-warehouse-row');
  assert.equal(env.page.data.warehouseId, '12');
  oldGate.resolve({ items: [makeItem(2, { id: 'old-warehouse-row', warehouse_id: 11 })], total: 1 });
  await oldLoad;
  await flush();
  assert.equal(env.page.data.items.length, 1);
  assert.equal(env.page.data.items[0].id, 'new-warehouse-row');
  assert.equal(env.page.data.warehouseId, '12');
});

test('M196 page unmount ignores a late list response', async () => {
  const gate = deferred();
  const env = createEnv(SESSION_WRITE, (options) => {
    if (requestInfo(options).pathname === DAILY_PATH) return gate.promise;
    throw httpError(404);
  });
  env.page.onLoad();
  const pending = env.page.onShow();
  env.page.onUnload();
  gate.resolve({ items: [makeItem(1)], total: 1 });
  await pending;
  await flush();
  assert.equal(env.page.data.items.length, 0);
  assert.equal(env.page.data.listReady, false);
});

test('M196 detail shows every B194 field, Chinese application state, all assignments and zero-group text', async () => {
  const detail = makeDetail();
  const env = createEnv(SESSION_READ, async (options) => {
    const info = requestInfo(options);
    if (info.method === 'GET' && info.pathname === buildDailyNeedPath(NEED_ID)) {
      return clone(detail);
    }
    if (info.method === 'GET' && info.pathname === buildDailyNeedHistoryPath(NEED_ID)) {
      return { items: [], total: 0 };
    }
    throw httpError(404);
  });
  await startPage(env);
  await env.page.openDetail(eventOf({ id: NEED_ID }));
  const loaded = env.page.data.detail;
  assert.equal(loaded.application_status_text, '已驳回');
  assert.equal(loaded.version, 7);
  assert.equal(loaded.demand_window_text_text, '2026-12-28 上午 08:00-12:00 原样');
  assert.equal(loaded.rejection_reason_text, '资源不足：需重新安排');
  assert.equal(loaded.completed_at_text, '—');
  const fields = loaded.detail_sections.flatMap((section) => section.fields);
  const fieldMap = Object.fromEntries(fields.map((field) => [field.key, field]));
  for (const key of [
    'ship_no', 'section_no', 'pallet_no', 'pallet_name', 'work_order_status',
    'applicant_name', 'department', 'delivery_address', 'contact_name', 'contact_phone',
    'demand_window_text', 'arrival_status', 'confirmation_status', 'confirmed_by',
    'completed_at', 'application_status', 'submitted_by', 'submitted_at', 'decided_by',
    'decided_at', 'rejection_reason', 'version',
  ]) {
    assert.ok(fieldMap[key], `detail field ${key}`);
    assert.notEqual(fieldMap[key].value, '', `detail field ${key} value`);
  }
  assert.equal(fieldMap.application_status.value, '已驳回');
  assert.equal(fieldMap.ship_no.value, 'H-196 工程甲');
  assert.equal(loaded.assignments.length, 3);
  assert.deepEqual(loaded.assignments.map((item) => item.index), [1, 2, 3]);
  assert.deepEqual(loaded.assignments.map((item) => item.resource_name), [
    '配送资源甲', '配送资源乙', '配送资源丙',
  ]);
  assert.deepEqual(loaded.assignments.map((item) => item.worker_name), [
    '配送员甲', '配送员乙', '配送员丙',
  ]);
  assert.equal(fieldMap.rejection_reason.value, '资源不足：需重新安排');
  const zeroAssignments = decorateDailyNeedDetail(makeDetail({ assignments: [] }));
  assert.deepEqual(zeroAssignments.assignments, []);
  assert.equal(zeroAssignments.application_status_text, '已驳回');
  assert.equal(loaded.work_order_status_text, '需求中');
  assert.equal(loaded.confirmation_status_text, '未确认');
  assert.equal(loaded.submitted_at_text.length > 0, true);
  assert.equal(env.page.data.historyReady, true);
  assert.equal(env.page.data.history.length, 0);
});

test('M201 helper keeps missing/unlinked outbound fields null and manual completion distinct', () => {
  const missing = decorateDailyNeedDetail(makeDetail({
    completed_at: '2026-12-28T17:25:30+08:00',
    applications: undefined,
    decision_note: undefined,
    attempt_no: undefined,
  }));
  assert.equal(missing.outbound_order_id, null);
  assert.equal(missing.outbound_order_status, null);
  assert.equal(missing.outbound_logistics_status, null);
  assert.equal(missing.outbound_signed_at, null);
  assert.equal(missing.outbound_link.linked, false);
  assert.equal(missing.outbound_link.signed_at, null);
  assert.equal(missing.outbound_link.signed_at_text, '未签收');
  assert.equal(missing.outbound_link.manual_completed_at, '2026-12-28T17:25:30+08:00');
  assert.equal(missing.outbound_link.manual_completed_at_text, '12-28 17:25');
  assert.equal(missing.completed_at_text, '12-28 17:25');
  assert.equal(missing.attempt_no, null);
  assert.equal(missing.attempt_no_text, '—');
  assert.equal(missing.decision_note, null);
  assert.deepEqual(missing.applications, []);

  const explicitNulls = decorateDailyNeedDetail(makeDetail({
    outbound_order_id: null,
    outbound_order_status: null,
    outbound_logistics_status: null,
    outbound_signed_at: null,
  }));
  assert.equal(explicitNulls.outbound_link.linked, false);
  assert.equal(explicitNulls.outbound_order_id, null);
  assert.equal(explicitNulls.outbound_order_status, null);
  assert.equal(explicitNulls.outbound_logistics_status, null);
  assert.equal(explicitNulls.outbound_signed_at, null);
});

test('M201 helper maps linked outbound states and never fabricates a signoff time', () => {
  const orderStatuses = {
    PENDING: '待出库',
    PARTIAL: '部分出库',
    COMPLETED: '已出库',
  };
  for (const [status, label] of Object.entries(orderStatuses)) {
    const detail = decorateDailyNeedDetail(makeDetail({
      outbound_order_id: `ORDER-${status}`,
      outbound_order_status: status,
      outbound_logistics_status: 'NOT_LOADED',
      outbound_signed_at: null,
      completed_at: '2026-12-28T17:25:30+08:00',
    }));
    assert.equal(detail.outbound_link.linked, true);
    assert.equal(detail.outbound_link.order_id, `ORDER-${status}`);
    assert.equal(detail.outbound_link.order_status_text, label);
    assert.equal(detail.outbound_link.signed_at, null);
    assert.equal(detail.outbound_link.signed_at_text, '未签收');
    assert.equal(detail.outbound_link.manual_completed_at_text, '12-28 17:25');
    assert.equal(detail.completed_at_text, '12-28 17:25');
    assert.notEqual(detail.outbound_link.manual_completed_at_text, detail.outbound_link.signed_at_text);
  }
  const logisticsStates = {
    NOT_LOADED: '待装车',
    LOADED: '待发运',
    SHIPPED: '待交接',
    HANDED_OVER: '待签收',
    SIGNED: '已签收',
  };
  for (const [status, label] of Object.entries(logisticsStates)) {
    const detail = decorateDailyNeedDetail(makeDetail({
      outbound_order_id: 'ORDER-LOGISTICS',
      outbound_order_status: 'PARTIAL',
      outbound_logistics_status: status,
      outbound_signed_at: status === 'SIGNED' ? '2026-12-28T17:25:30+08:00' : null,
    }));
    assert.equal(detail.outbound_logistics_status, status);
    assert.equal(detail.outbound_link.logistics_status_text, label);
    assert.equal(detail.outbound_link.signed_at_text === '未签收', status !== 'SIGNED');
  }
  const signed = decorateDailyNeedDetail(makeDetail({
    outbound_order_id: 'ORDER-SIGNED',
    outbound_order_status: 'COMPLETED',
    outbound_logistics_status: 'SIGNED',
    outbound_signed_at: '2026-12-28T17:25:30+08:00',
    completed_at: '2026-12-29T01:00:00+08:00',
  }));
  assert.equal(signed.outbound_link.signed_at_text, '12-28 17:25');
  assert.equal(signed.outbound_link.manual_completed_at_text, '12-29 01:00');
  assert.equal(signed.completed_at_text, '12-29 01:00');
  assert.notEqual(signed.outbound_link.signed_at_text, signed.outbound_link.manual_completed_at_text);

  const voided = decorateDailyNeedDetail(makeDetail({
    outbound_order_id: 'ORDER-VOIDED',
    outbound_order_status: 'COMPLETED',
    outbound_logistics_status: 'HANDED_OVER',
    outbound_signed_at: null,
    completed_at: '2026-12-29T01:00:00+08:00',
  }));
  assert.equal(voided.outbound_link.signed_at, null);
  assert.equal(voided.outbound_link.signed_at_text, '未签收');
  assert.equal(voided.outbound_link.signed_at_text.includes('12-28'), false);
  assert.equal(voided.outbound_link.manual_completed_at_text, '12-29 01:00');

  const malformedTime = decorateDailyNeedDetail(makeDetail({
    outbound_signed_at: 'not-a-date',
  }));
  assert.equal(malformedTime.outbound_link.signed_at_text, 'not-a-date');
  assert.equal(/Invalid Date/.test(malformedTime.outbound_link.signed_at_text), false);
});

test('M201 helper keeps all applications in API order with old reasons and snapshots separate from current assignments', () => {
  const rejected = {
    id: 'application-1',
    attempt_no: 1,
    status: 'REJECTED',
    submitted_by: '提交人旧',
    submitted_at: '2026-12-28T09:00:00+08:00',
    decided_by: '经理甲',
    decided_at: '2026-12-28T09:30:00+08:00',
    decision_note: null,
    rejection_reason: '旧安排资源不足',
    assignments: [
      {
        resource_id: 'r2',
        worker_id: 'w5',
        resource_name: '旧资源乙',
        worker_name: '旧配送员戊',
      },
      {
        resource_id: 'r1',
        worker_id: 'w1',
        resource_name: '旧资源甲',
        worker_name: '旧配送员甲',
      },
    ],
  };
  const approved = {
    id: 'application-2',
    attempt_no: 2,
    status: 'APPROVED',
    submitted_by: '提交人新',
    submitted_at: '2026-12-28T10:00:00+08:00',
    decided_by: '经理乙',
    decided_at: '2026-12-28T10:30:00+08:00',
    decision_note: '新安排通过',
    rejection_reason: null,
    assignments: [{
      resource_id: 'r3',
      worker_id: 'w3',
      resource_name: '新资源丙',
      worker_name: '新配送员丙',
    }],
  };
  const detail = decorateDailyNeedDetail(makeDetail({
    attempt_no: 2,
    decision_note: '新安排通过',
    applications: [rejected, approved],
  }));
  assert.deepEqual(detail.applications.map((item) => item.id), ['application-1', 'application-2']);
  assert.deepEqual(detail.applications.map((item) => item.attempt_no_text), ['第 1 次', '第 2 次']);
  assert.deepEqual(detail.applications.map((item) => item.status_text), ['已驳回', '已批准']);
  assert.equal(detail.attempt_no, 2);
  assert.equal(detail.attempt_no_text, '第 2 次');
  assert.equal(detail.decision_note, '新安排通过');
  const oldAttempt = detail.applications[0];
  assert.equal(oldAttempt.submitted_by_text, '提交人旧');
  assert.equal(oldAttempt.submitted_at_text, '12-28 09:00');
  assert.equal(oldAttempt.decided_by, '经理甲');
  assert.equal(oldAttempt.decided_at_text, '12-28 09:30');
  assert.equal(oldAttempt.decision_note, null);
  assert.equal(oldAttempt.rejection_reason, '旧安排资源不足');
  assert.deepEqual(oldAttempt.assignments.map((item) => item.resource_name_text), ['旧资源乙', '旧资源甲']);
  assert.deepEqual(oldAttempt.assignments.map((item) => item.worker_name_text), ['旧配送员戊', '旧配送员甲']);
  assert.deepEqual(oldAttempt.assignments.map((item) => item.index), [1, 2]);
  const newAttempt = detail.applications[1];
  assert.equal(newAttempt.submitted_by_text, '提交人新');
  assert.equal(newAttempt.decided_by_text, '经理乙');
  assert.equal(newAttempt.decided_at_text, '12-28 10:30');
  assert.equal(newAttempt.decision_note, '新安排通过');
  assert.equal(newAttempt.rejection_reason, null);
  assert.deepEqual(newAttempt.assignments.map((item) => item.resource_name_text), ['新资源丙']);
  assert.deepEqual(detail.assignments.map((item) => item.resource_name), ['配送资源甲', '配送资源乙', '配送资源丙']);
  assert.notEqual(oldAttempt.assignments[0].resource_name, detail.assignments[0].resource_name);

  const reversed = decorateDailyNeedDetail(makeDetail({
    applications: [approved, rejected],
  }));
  assert.deepEqual(reversed.applications.map((item) => item.id), ['application-2', 'application-1']);
});

test('M201 helper tolerates missing application fields and leaves text for WXML escaping', () => {
  const malicious = '<script>alert("x")</script>';
  const detail = decorateDailyNeedDetail(makeDetail({
    attempt_no: 2,
    decision_note: malicious,
    applications: [
      { id: 'incomplete', status: 'PENDING', assignments: [] },
      {
        id: 'with-text',
        attempt_no: 2,
        status: 'REJECTED',
        submitted_by: malicious,
        decision_note: malicious,
        rejection_reason: malicious,
        assignments: [{
          resource_id: 'r1',
          worker_id: 'w1',
          resource_name: malicious,
          worker_name: malicious,
        }],
      },
    ],
  }));
  assert.equal(detail.decision_note, malicious);
  assert.equal(detail.applications[0].attempt_no, null);
  assert.equal(detail.applications[0].attempt_no_label, '申请次数未知');
  assert.equal(detail.applications[0].submitted_by_text, '—');
  assert.equal(detail.applications[0].submitted_at_text, '—');
  assert.equal(detail.applications[0].decision_note, null);
  assert.equal(detail.applications[0].rejection_reason, null);
  assert.deepEqual(detail.applications[0].assignments, []);
  assert.equal(detail.applications[1].submitted_by, malicious);
  assert.equal(detail.applications[1].decision_note, malicious);
  assert.equal(detail.applications[1].rejection_reason, malicious);
  assert.equal(detail.applications[1].assignments[0].resource_name_text, malicious);
  assert.equal(detail.applications[1].assignments[0].worker_name_text, malicious);
  const empty = decorateDailyNeedDetail(makeDetail({ applications: [] }));
  assert.deepEqual(empty.applications, []);
  const notArray = decorateDailyNeedDetail(makeDetail({ applications: 'unexpected' }));
  assert.deepEqual(notArray.applications, []);
});

test('M201 page loads applications with detail, retries detail, and keeps history separate', async () => {
  const detail = makeDetail({
    attempt_no: 2,
    decision_note: '新安排通过',
    applications: [
      {
        id: 'app-old',
        attempt_no: 1,
        status: 'REJECTED',
        submitted_by: '提交人旧',
        submitted_at: '2026-12-28T09:00:00+08:00',
        decided_by: '经理甲',
        decided_at: '2026-12-28T09:30:00+08:00',
        decision_note: null,
        rejection_reason: '旧安排资源不足',
        assignments: [{
          resource_id: 'r2',
          worker_id: 'w2',
          resource_name: '旧资源乙',
          worker_name: '旧配送员乙',
        }],
      },
      {
        id: 'app-new',
        attempt_no: 2,
        status: 'APPROVED',
        submitted_by: '提交人新',
        submitted_at: '2026-12-28T10:00:00+08:00',
        decided_by: '经理乙',
        decided_at: '2026-12-28T10:30:00+08:00',
        decision_note: '新安排通过',
        rejection_reason: null,
        assignments: detailAssignmentsForM201(),
      },
    ],
  });
  const historyPayload = {
    items: [{
      id: 'history-approved',
      type: 'APPROVED',
      from_status: 'PENDING',
      to_status: 'APPROVED',
      actor_name: '经理乙',
      at: '2026-12-28T10:30:00+08:00',
      changes: {},
    }],
    total: 1,
  };
  let failDetail = true;
  const env = createEnv(SESSION_READ, async (options) => {
    const info = requestInfo(options);
    if (info.method === 'GET' && info.pathname === buildDailyNeedPath(NEED_ID)) {
      if (failDetail) throw httpError(503, 'detail unavailable');
      return clone(detail);
    }
    if (info.method === 'GET' && info.pathname === buildDailyNeedHistoryPath(NEED_ID)) {
      return clone(historyPayload);
    }
    throw httpError(404, 'unexpected request');
  });
  await startPage(env);
  await env.page.openDetail(eventOf({ id: NEED_ID }));
  assert.equal(env.page.data.detail, null);
  assert.equal(env.page.data.detailError.includes('服务暂时不可用'), true);
  failDetail = false;
  await env.page.onRetryDetail();
  await flush();
  assert.equal(env.page.data.detail.id, NEED_ID);
  assert.equal(env.page.data.detail.applications.length, 2);
  assert.equal(env.page.data.detail.applications[0].rejection_reason, '旧安排资源不足');
  assert.equal(env.page.data.detail.applications[1].decision_note, '新安排通过');
  assert.equal(env.page.data.detail.applications[1].assignments.length, 3);
  assert.equal(env.page.data.detail.assignments.length, 3);
  assert.equal(env.page.data.history.length, 1);
  assert.equal(env.page.data.history[0].type, 'APPROVED');
  assert.equal(env.page.data.history[0].type_label, '审批同意');
  assert.equal(env.page.data.detail.applications[0].assignments[0].resource_name, '旧资源乙');
  assert.equal(env.requests.every((request) => String(request.method || 'GET').toUpperCase() === 'GET'), true);
});

function detailAssignmentsForM201() {
  return makeDetail().assignments.map((item) => ({ ...item }));
}

test('M196 detail 404 and cross-warehouse reject without echoing server text, then retry can recover', async () => {
  let mode = 'not-found';
  const env = createEnv(SESSION_READ, async (options) => {
    const info = requestInfo(options);
    if (info.method === 'GET' && info.pathname === buildDailyNeedPath(NEED_ID)) {
      if (mode === 'not-found') throw httpError(404, 'server secret SQL / path');
      if (mode === 'cross') {
        return makeDetail({ warehouse_id: 999, ship_no: 'must-not-render' });
      }
      return makeDetail();
    }
    if (info.method === 'GET' && info.pathname === buildDailyNeedHistoryPath(NEED_ID)) {
      if (mode === 'cross') throw httpError(404, 'history secret');
      return { items: [], total: 0 };
    }
    throw httpError(404);
  });
  await startPage(env);
  await env.page.openDetail(eventOf({ id: NEED_ID }));
  assert.equal(env.page.data.detail, null);
  assert.equal(env.page.data.detailError, '日需记录不存在或不属于当前仓库，请返回列表重试');
  assert.equal(env.page.data.detailError.includes('secret'), false);

  mode = 'ok';
  await env.page.onRetryDetail();
  assert.equal(env.page.data.detail.id, NEED_ID);
  assert.equal(env.page.data.detailError, '');

  mode = 'cross';
  await env.page.openDetail(eventOf({ id: NEED_ID }));
  assert.equal(env.page.data.detail, null);
  assert.equal(env.page.data.detailError, '日需记录不存在或不属于当前仓库，请返回列表重试');
  assert.equal(env.page.data.detailError.includes('must-not-render'), false);
});

test('M196 history sorts ascending by time despite server order, renders old to new summary, and retries after error', async () => {
  let historyMode = 'error';
  const approved = {
    id: 'history-1',
    type: 'APPROVED',
    actor_id: 8,
    actor_name: '经理甲',
    at: '2026-12-28T02:00:00Z',
    from_status: 'PENDING',
    to_status: 'APPROVED',
    changes: {},
  };
  const created = {
    id: 'history-0',
    type: 'CREATED',
    actor_id: 1,
    actor_name: '申请人甲',
    at: '2026-12-28T01:00:00Z',
    from_status: null,
    to_status: 'DRAFT',
    changes: { ship_no: { from: null, to: 'H-196' } },
  };
  const site = makeSiteHistory();
  const env = createEnv(SESSION_READ, async (options) => {
    const info = requestInfo(options);
    if (info.method === 'GET' && info.pathname === buildDailyNeedPath(NEED_ID)) {
      return makeDetail();
    }
    if (info.method === 'GET' && info.pathname === buildDailyNeedHistoryPath(NEED_ID)) {
      if (historyMode === 'error') throw httpError(500, 'history unavailable');
      return { items: clone([site, approved, created]), total: 3 };
    }
    throw httpError(404);
  });
  await startPage(env);
  await env.page.openDetail(eventOf({ id: NEED_ID }));
  assert.equal(env.page.data.detail.id, NEED_ID);
  assert.equal(env.page.data.historyReady, false);
  assert.equal(env.page.data.historyError, '服务暂时不可用，请稍后重试');
  assert.equal(env.page.data.history.length, 0);
  historyMode = 'ok';
  await env.page.onRetryHistory();
  assert.equal(env.page.data.historyReady, true);
  assert.equal(env.page.data.historyError, '');
  assert.deepEqual(env.page.data.history.map((entry) => entry.id), [
    'history-0', 'history-1', 'history-2',
  ]);
  const siteEntry = env.page.data.history[2];
  assert.equal(siteEntry.type, 'SITE_STATUS_UPDATED');
  assert.match(siteEntry.type_label, /现场/);
  assert.equal(siteEntry.actor_name_text, '现场员工甲');
  assert.notEqual(siteEntry.at_text, '');
  assert.match(siteEntry.status_transition_text, /PENDING/);
  assert.ok(siteEntry.change_items.some((change) => (
    change.text.includes('工单状态') && change.text.includes('需求中') && change.text.includes('现场完工')
    && change.text.includes('→')
  )));
  assert.ok(siteEntry.change_items.some((change) => change.text.includes('完成时间') && change.text.includes('空')));
  assert.equal(siteEntry.changes_text.includes('→'), true);
  const directlySorted = normalizeHistoryPayload({ items: [site, approved, created] });
  assert.deepEqual(directlySorted.map((entry) => entry.id), ['history-0', 'history-1', 'history-2']);
  assert.equal(directlySorted[2].from_status_text, 'PENDING');
  assert.equal(directlySorted[2].to_status_text, 'PENDING');
  assert.equal(summarizeChanges({ status: { from: 'A', to: 'B' } })[0].text, 'status：A → B');
});

test('M196 detail loading ignores old need responses and detail close/unmount drops pending detail', async () => {
  const oldGate = deferred();
  const newGate = deferred();
  const env = createEnv(SESSION_READ, (options) => {
    const info = requestInfo(options);
    if (info.method === 'GET' && info.pathname === buildDailyNeedPath(NEED_ID)) return oldGate.promise;
    if (info.method === 'GET' && info.pathname === buildDailyNeedPath(NEED_ID_2)) return newGate.promise;
    if (info.method === 'GET' && info.pathname === buildDailyNeedHistoryPath(NEED_ID)) {
      return { items: [], total: 0 };
    }
    if (info.method === 'GET' && info.pathname === buildDailyNeedHistoryPath(NEED_ID_2)) {
      return { items: [], total: 0 };
    }
    throw httpError(404);
  });
  await startPage(env);
  const first = env.page.openDetail(eventOf({ id: NEED_ID }));
  await flush();
  const second = env.page.openDetail(eventOf({ id: NEED_ID_2 }));
  newGate.resolve(makeDetail({ id: NEED_ID_2, ship_no: 'H-196 新详情' }));
  await second;
  assert.equal(env.page.data.detail.id, NEED_ID_2);
  oldGate.resolve(makeDetail({ id: NEED_ID, ship_no: 'H-196 旧详情' }));
  await first;
  await flush();
  assert.equal(env.page.data.detail.id, NEED_ID_2);
  assert.equal(env.page.data.detail.ship_no, 'H-196 新详情');

  env.page.openDetail(eventOf({ id: '33333333-3333-4333-8333-333333333333' }));
  env.page.closeDetail();
  const before = clone(env.page.data);
  await flush();
  assert.equal(env.page.data.detail, null);
  assert.deepEqual(env.page.data, before);
});

test('M196 save sends exactly the five current site fields on PATCH only, guards double click, then re-fetches detail and history', async () => {
  let currentDetail = makeDetail();
  let histories = [{
    id: 'history-before',
    type: 'CREATED',
    actor_name: '创建人甲',
    at: '2026-12-28T00:00:00Z',
    from_status: null,
    to_status: 'DRAFT',
    changes: {},
  }];
  let patchPayload = null;
  const patchGate = deferred();
  const env = createEnv(SESSION_WRITE, async (options) => {
    const info = requestInfo(options);
    if (info.method === 'GET' && info.pathname === buildDailyNeedPath(NEED_ID)) {
      return clone(currentDetail);
    }
    if (info.method === 'GET' && info.pathname === buildDailyNeedHistoryPath(NEED_ID)) {
      return { items: clone(histories), total: histories.length };
    }
    if (info.method === 'PATCH' && info.pathname === buildDailyNeedSiteStatusPath(NEED_ID)) {
      patchPayload = clone(info.data);
      currentDetail = {
        ...currentDetail,
        ...info.data,
        version: currentDetail.version + 1,
      };
      histories = [...histories, makeSiteHistory()];
      return patchGate.promise;
    }
    throw httpError(404);
  });
  await startPage(env);
  await env.page.openDetail(eventOf({ id: NEED_ID }));
  assert.equal(env.page.data.canWrite, true);
  assert.equal(env.page.data.siteForm.work_order_status, '需求中');
  const before = env.requests.length;
  env.page.onSiteFieldInput(eventOf({ field: 'work_order_status' }, '现场自定义状态'));
  assert.equal(env.requests.length, before);
  assert.equal(env.page.data.siteForm.work_order_status, '现场自定义状态');
  assert.equal(env.page.data.siteForm.arrival_status, '未到');
  assert.equal(env.page.data.detail.work_order_status, '需求中');
  env.page.onSiteFieldInput(eventOf({ field: 'arrival_status' }, ''));
  env.page.onSiteFieldInput(eventOf({ field: 'confirmation_status' }, '现场确认中'));
  env.page.onSiteFieldInput(eventOf({ field: 'confirmed_by' }, ''));
  env.page.onSiteFieldInput(eventOf({ field: 'completed_at' }, '2026-12-28T10:00:00+08:00'));

  assert.equal(env.page.data.canUse, true);
  assert.equal(env.page.data.canWrite, true);
  assert.equal(env.page.data.detail.id, NEED_ID);
  assert.equal(env.page.data.assignmentOptionsLoaded, true, env.page.data.assignmentOptionsError);
  assert.deepEqual(env.page.data.resourceOptions.map((item) => item.id), ['r1', 'r2', 'r3', 'r4']);
  assert.deepEqual(env.page.data.workerOptions.map((item) => item.id), ['w1', 'w2', 'w3', 'w4']);
  assert.equal(env.page.data.detailLoading, false);
  assert.equal(env.page.data.detailError, '');
  assert.equal(env.page.data.saving, false);
  assert.equal(env.page.data.assignmentSaving, false);
  assert.equal(env.page.data.submittingApplication, false);
  const save = env.page.saveSiteStatus();
  assert.equal(env.page.data.saving, true);
  const duplicate = env.page.saveSiteStatus();
  assert.equal(await duplicate, undefined);
  await flush();
  assert.equal(env.page.data.saving, true);
  assert.deepEqual(Object.keys(patchPayload), SITE_FIELDS);
  assert.deepEqual(patchPayload, {
    work_order_status: '现场自定义状态',
    arrival_status: '',
    confirmation_status: '现场确认中',
    confirmed_by: '',
    completed_at: '2026-12-28T10:00:00+08:00',
  });
  assert.equal(env.requests.filter((item) => requestInfo(item).method === 'PATCH').length, 1);

  patchGate.resolve(clone(currentDetail));
  await save;
  await flush();
  assert.equal(env.page.data.saving, false);
  assert.equal(env.page.data.saveError, '');
  assert.match(env.page.data.saveMessage, /现场状态已保存/);
  assert.match(env.page.data.saveMessage, /详情和历史已刷新/);
  assert.equal(env.page.data.detail.version, 8);
  assert.equal(env.page.data.detail.work_order_status_text, '现场自定义状态');
  assert.equal(env.page.data.siteForm.work_order_status, '现场自定义状态');
  assert.equal(env.page.data.siteFormDirty, false);
  assert.equal(env.page.data.history.length, 2);
  assert.equal(env.page.data.history.at(-1).type, 'SITE_STATUS_UPDATED');
  const methods = env.requests.map((item) => requestInfo(item).method);
  assert.deepEqual(methods.filter((method) => method !== 'GET'), ['PATCH']);
  assert.equal(methods.slice(-2).every((method) => method === 'GET'), true);
  const lastPaths = env.requests.slice(-2).map((item) => requestInfo(item).pathname).sort();
  assert.deepEqual(lastPaths, [
    buildDailyNeedHistoryPath(NEED_ID),
    buildDailyNeedPath(NEED_ID),
  ].sort());
  const allWritePaths = env.requests.filter((item) => requestInfo(item).method !== 'GET')
    .map((item) => requestInfo(item).pathname);
  assert.deepEqual(allWritePaths, [buildDailyNeedSiteStatusPath(NEED_ID)]);
});

test('M196 save failure keeps all input for retry; a later success replaces it with server truth', async () => {
  let currentDetail = makeDetail();
  let histories = [];
  let fail = true;
  let captured = null;
  const env = createEnv(SESSION_WRITE, async (options) => {
    const info = requestInfo(options);
    if (info.method === 'GET' && info.pathname === buildDailyNeedPath(NEED_ID)) {
      return clone(currentDetail);
    }
    if (info.method === 'GET' && info.pathname === buildDailyNeedHistoryPath(NEED_ID)) {
      return { items: clone(histories), total: histories.length };
    }
    if (info.method === 'PATCH' && info.pathname === buildDailyNeedSiteStatusPath(NEED_ID)) {
      captured = clone(info.data);
      if (fail) throw httpError(500, 'temporary');
      currentDetail = {
        ...currentDetail,
        ...info.data,
        confirmed_by: '服务端规范化后的确认人',
        version: currentDetail.version + 1,
      };
      histories = [makeSiteHistory()];
      return clone(currentDetail);
    }
    throw httpError(404);
  });
  await startPage(env);
  await env.page.openDetail(eventOf({ id: NEED_ID }));
  env.page.onSiteFieldInput(eventOf({ field: 'work_order_status' }, '失败也要保留的状态'));
  env.page.onSiteFieldInput(eventOf({ field: 'confirmed_by' }, '输入确认人'));
  await env.page.saveSiteStatus();
  assert.equal(env.page.data.saving, false);
  assert.equal(env.page.data.saveError, '服务暂时不可用，请稍后重试');
  assert.equal(env.page.data.siteForm.work_order_status, '失败也要保留的状态');
  assert.equal(env.page.data.siteForm.confirmed_by, '输入确认人');
  assert.equal(env.page.data.siteFormDirty, true);
  assert.equal(env.page.data.detail.version, 7);
  const firstAttempt = captured;
  assert.equal(env.page.data.history.length, 0);

  fail = false;
  await env.page.saveSiteStatus();
  assert.deepEqual(captured, firstAttempt);
  assert.equal(env.page.data.saving, false);
  assert.equal(env.page.data.saveError, '');
  assert.match(env.page.data.saveMessage, /已刷新/);
  assert.equal(env.page.data.detail.version, 8);
  assert.equal(env.page.data.detail.confirmed_by_text, '服务端规范化后的确认人');
  assert.equal(env.page.data.siteForm.confirmed_by, '服务端规范化后的确认人');
  assert.equal(env.page.data.history.length, 1);
});

test('M196 409 keeps input and permits retry; 403 stops editing without echoing server text or sending further writes', async () => {
  let patchMode = '409';
  let patches = 0;
  const env = createEnv(SESSION_WRITE, async (options) => {
    const info = requestInfo(options);
    if (info.method === 'GET' && info.pathname === buildDailyNeedPath(NEED_ID)) {
      return makeDetail();
    }
    if (info.method === 'GET' && info.pathname === buildDailyNeedHistoryPath(NEED_ID)) {
      return { items: [], total: 0 };
    }
    if (info.method === 'PATCH' && info.pathname === buildDailyNeedSiteStatusPath(NEED_ID)) {
      patches += 1;
      if (patchMode === '409') throw httpError(409, 'raw secret conflict body');
      throw httpError(403, 'raw forbidden details');
    }
    throw httpError(404);
  });
  await startPage(env);
  await env.page.openDetail(eventOf({ id: NEED_ID }));
  env.page.onSiteFieldInput(eventOf({ field: 'arrival_status' }, '现场确认已到'));
  await env.page.saveSiteStatus();
  assert.equal(patches, 1);
  assert.equal(env.page.data.saving, false);
  assert.equal(env.page.data.canWrite, true);
  assert.match(env.page.data.saveError, /保存冲突/);
  assert.match(env.page.data.saveError, /当前输入已保留/);
  assert.equal(env.page.data.saveError.includes('raw secret'), false);
  assert.equal(env.page.data.siteForm.arrival_status, '现场确认已到');
  assert.equal(env.page.data.detail.version, 7);

  patchMode = '403';
  await env.page.saveSiteStatus();
  assert.equal(patches, 2);
  assert.equal(env.page.data.canWrite, false);
  assert.equal(env.page.data.saveError, '当前账号没有该作业权限');
  assert.equal(env.page.data.saveError.includes('raw forbidden'), false);
  assert.equal(env.page.data.siteForm.arrival_status, '现场确认已到');
  await env.page.saveSiteStatus();
  assert.equal(patches, 2);
  assert.equal(env.page.data.saving, false);
});

test('M196 detail/history refresh failure keeps latest success for retry; pull-down refreshes both and always stops', async () => {
  let fail = false;
  let detailVersion = 7;
  let history = [makeSiteHistory()];
  const env = createEnv(SESSION_READ, async (options) => {
    const info = requestInfo(options);
    if (info.method === 'GET' && info.pathname === DAILY_PATH) {
      return { items: [makeItem(1)], total: 1 };
    }
    if (info.method === 'GET' && info.pathname === buildDailyNeedPath(NEED_ID)) {
      if (fail) throw httpError(500, 'temporary');
      return makeDetail({ version: detailVersion });
    }
    if (info.method === 'GET' && info.pathname === buildDailyNeedHistoryPath(NEED_ID)) {
      if (fail) throw httpError(500, 'temporary');
      return { items: clone(history), total: history.length };
    }
    throw httpError(404);
  });
  await startPage(env);
  await env.page.openDetail(eventOf({ id: NEED_ID }));
  assert.equal(env.page.data.detail.version, 7);
  assert.equal(env.page.data.history.length, 1);
  fail = true;
  await env.page.onRefreshDetail();
  assert.equal(env.page.data.detail.version, 7);
  assert.equal(env.page.data.history.length, 1);
  assert.match(env.page.data.detailRefreshError, /已保留当前详情/);
  assert.match(env.page.data.historyError, /已保留当前历史/);
  fail = false;
  detailVersion = 9;
  history = [...history, makeSiteHistory({
    id: 'history-3',
    at: '2026-12-28T06:00:00Z',
    actor_name: '现场员工乙',
  })];
  await env.page.onPullDownRefresh();
  assert.equal(env.page.data.detail.version, 9);
  assert.equal(env.page.data.history.length, 2);
  assert.equal(env.page.data.detailRefreshError, '');
  assert.equal(env.page.data.historyError, '');
  assert.equal(env.stopPullDownRefresh, 1);
  assert.equal(env.page.data.listLoading, false);
});

test('M196 assignment helpers keep every group in order, require full pairs and only expose enabled masters', () => {
  assert.equal(buildDailyNeedAssignmentsPath('need/1'), `${DAILY_PATH}/need%2F1/assignments`);
  assert.equal(
    buildDailyNeedApplicationSubmitPath('need/1'),
    `${DAILY_PATH}/need%2F1/application/submit`,
  );
  const resources = normalizeDeliveryOptions({ items: RESOURCE_ITEMS });
  assert.deepEqual(resources, [
    { id: 'r1', name: '配送资源甲' },
    { id: 'r2', name: '配送资源乙' },
    { id: 'r3', name: '配送资源丙' },
    { id: 'r4', name: '配送资源丁（启用）' },
  ]);
  assert.equal(resources.some((item) => item.id === 'r5'), false);
  const scoped = normalizeDeliveryOptions({
    items: [
      ...RESOURCE_ITEMS,
      { id: 'cross', name: '跨仓资源', is_active: true, warehouse_id: 99 },
    ],
  }, 11);
  assert.equal(scoped.some((item) => item.id === 'cross'), false);
  assert.deepEqual(scoped.map((item) => item.id), ['r1', 'r2', 'r3', 'r4']);
  assert.throws(
    () => normalizeDeliveryOptions({ items: 'not-an-array' }),
    /基础资料返回格式不正确/,
  );
  assert.equal(isEditableApplicationStatus('DRAFT'), true);
  assert.equal(isEditableApplicationStatus('REJECTED'), true);
  assert.equal(isEditableApplicationStatus('PENDING'), false);
  assert.equal(isEditableApplicationStatus('APPROVED'), false);
  assert.equal(savedAssignmentsValid(makeDetail()), true);
  assert.equal(savedAssignmentsValid(makeDetail({ assignments: [] })), false);
  assert.equal(savedAssignmentsValid(makeDetail({
    assignments: [{ resource_id: 'r1', worker_id: '' }],
  })), false);

  const rows = [
    { resourceId: 'r1', workerId: 'w1' },
    { resourceId: 'r2', workerId: 'w2' },
    { resourceId: 'r3', workerId: 'w3' },
    { resourceId: 'r4', workerId: 'w4' },
    { resourceId: 'r1', workerId: 'w2' },
  ];
  const built = buildAssignmentsPayload(rows);
  assert.equal(built.error, '');
  assert.deepEqual(built.payload, {
    assignments: [
      { resource_id: 'r1', worker_id: 'w1' },
      { resource_id: 'r2', worker_id: 'w2' },
      { resource_id: 'r3', worker_id: 'w3' },
      { resource_id: 'r4', worker_id: 'w4' },
      { resource_id: 'r1', worker_id: 'w2' },
    ],
  });
  assert.equal(buildAssignmentsPayload([]).payload, null);
  assert.match(buildAssignmentsPayload([{ resourceId: 'r1', workerId: '' }]).error, /第 1 组/);
  assert.equal(
    buildAssignmentsPayload([rows[0], rows[0]]).payload.assignments.length,
    2,
  );
});

test('M196 active master options load only for editable DRAFT/REJECTED writers, never for viewers or locked states', async () => {
  function detailOnlyHandler(detail) {
    return async (options) => {
      const info = requestInfo(options);
      if (info.method === 'GET' && info.pathname === DAILY_PATH) {
        return { items: [makeItem(1, { id: NEED_ID, application_status: detail.application_status })], total: 1 };
      }
      if (info.method === 'GET' && info.pathname === buildDailyNeedPath(NEED_ID)) {
        return clone(detail);
      }
      if (info.method === 'GET' && info.pathname === buildDailyNeedHistoryPath(NEED_ID)) {
        return { items: [], total: 0 };
      }
      throw httpError(404, 'unexpected request');
    };
  }

  for (const status of ['DRAFT', 'REJECTED']) {
    const env = createEnv(SESSION_WRITE, detailOnlyHandler(makeDetail({
      application_status: status,
    })));
    await startPage(env);
    await env.page.openDetail(eventOf({ id: NEED_ID }));
    const masterRequests = env.requests.filter((item) => (
      item.path.startsWith(`${buildDeliveryResourcesPath(WAREHOUSE_ID).split('?')[0]}?`)
      || item.path.startsWith(`${buildDeliveryWorkersPath(WAREHOUSE_ID).split('?')[0]}?`)
    ));
    assert.equal(masterRequests.length, 2, status);
    assert.equal(masterRequests.every((item) => requestInfo(item).method === 'GET'), true);
    assert.equal(masterRequests.every((item) => requestInfo(item).params.warehouse_id === '11'), true);
    assert.equal(env.page.data.assignmentEditable, true, status);
    assert.equal(env.page.data.assignmentOptionsLoaded, true, status);
    assert.equal(env.page.data.assignmentOptionsError, '', status);
    assert.deepEqual(env.page.data.resourceOptions.map((item) => item.id), ['r1', 'r2', 'r3', 'r4']);
    assert.deepEqual(env.page.data.workerOptions.map((item) => item.id), ['w1', 'w2', 'w3', 'w4']);
    assert.equal(env.page.data.resourceOptions.some((item) => item.name.includes('已停用')), false);
    assert.equal(env.page.data.workerOptions.some((item) => item.name.includes('已停用')), false);
    assert.equal(env.page.data.canSubmitApplication, true, status);
    const masterWrites = env.requests.filter((item) => (
      item.path.includes('/delivery-resources') || item.path.includes('/delivery-workers')
    ) && requestInfo(item).method !== 'GET');
    assert.deepEqual(masterWrites, []);
  }

  for (const status of ['PENDING', 'APPROVED']) {
    for (const session of [SESSION_WRITE, SESSION_READ]) {
      const env = createEnv(session, detailOnlyHandler(makeDetail({
        application_status: status,
      })));
      await startPage(env);
      await env.page.openDetail(eventOf({ id: NEED_ID }));
      const masterRequests = env.requests.filter((item) => (
        item.path.includes('/delivery-resources') || item.path.includes('/delivery-workers')
      ));
      assert.equal(masterRequests.length, 0, `${session.user.role}/${status}`);
      assert.equal(env.page.data.assignmentEditable, false);
      assert.equal(env.page.data.canSubmitApplication, false);
      assert.equal(env.page.data.assignmentRows.length, 0);
      const before = env.requests.length;
      await env.page.onSubmitApplication();
      await env.page.onSaveAssignments();
      assert.equal(env.requests.length, before);
    }
  }

  const viewer = createEnv(SESSION_READ, detailOnlyHandler(makeDetail({
    application_status: 'REJECTED',
  })));
  await startPage(viewer);
  await viewer.page.openDetail(eventOf({ id: NEED_ID }));
  assert.equal(viewer.page.data.assignmentEditable, false);
  assert.equal(viewer.page.data.canSubmitApplication, false);
  assert.equal(viewer.requests.some((item) => (
    item.path.includes('/delivery-resources') || item.path.includes('/delivery-workers')
  )), false);
  const beforeViewerSubmit = viewer.requests.length;
  await viewer.page.onSubmitApplication();
  await viewer.page.onSaveAssignments();
  assert.equal(viewer.requests.length, beforeViewerSubmit);
});

test('M196 assignment editor adds and removes arbitrary groups above three, preserves selection on failure and saves all groups in order', async () => {
  let currentDetail = makeDetail({
    application_status: 'DRAFT',
    assignments: [],
    rejection_reason: '',
  });
  let histories = [];
  let failPut = true;
  const putPayloads = [];
  const env = createEnv(SESSION_WRITE, async (options) => {
    const info = requestInfo(options);
    if (info.method === 'GET' && info.pathname === DAILY_PATH) {
      return { items: [makeItem(1, { id: NEED_ID, application_status: 'DRAFT' })], total: 1 };
    }
    if (info.method === 'GET' && info.pathname === buildDailyNeedPath(NEED_ID)) {
      return clone(currentDetail);
    }
    if (info.method === 'GET' && info.pathname === buildDailyNeedHistoryPath(NEED_ID)) {
      return { items: clone(histories), total: histories.length };
    }
    if (info.method === 'PUT' && info.pathname === buildDailyNeedAssignmentsPath(NEED_ID)) {
      putPayloads.push(clone(info.data));
      if (failPut) throw httpError(500, 'temporary assignment failure');
      currentDetail = {
        ...currentDetail,
        version: currentDetail.version + 1,
        assignments: info.data.assignments.map((item) => ({
          ...item,
          resource_name: RESOURCE_ITEMS.find((entry) => entry.id === item.resource_id).name,
          worker_name: WORKER_ITEMS.find((entry) => entry.id === item.worker_id).name,
        })),
      };
      histories = [makeSiteHistory({
        id: 'history-assignments',
        type: 'ASSIGNMENTS_UPDATED',
        changes: {
          from: [],
          to: clone(currentDetail.assignments),
        },
      })];
      return clone(currentDetail);
    }
    throw httpError(404, 'unexpected request');
  });
  await startPage(env);
  await env.page.openDetail(eventOf({ id: NEED_ID }));
  assert.equal(env.page.data.assignmentEditable, true);
  assert.equal(env.page.data.assignmentRows.length, 1);
  assert.equal(env.page.data.assignmentRows[0].resourceId, '');
  assert.equal(env.page.data.canSubmitApplication, false);
  await env.page.onSubmitApplication();
  assert.equal(env.requests.some((item) => requestInfo(item).method === 'POST'), false);
  const beforeBlankSave = env.requests.length;
  await env.page.onSaveAssignments();
  assert.equal(env.requests.length, beforeBlankSave);
  assert.match(env.page.data.assignmentError, /第 1 组/);

  const pickResource = (row, option) => env.page.onAssignmentResourceChange(
    eventOf({ index: row }, option),
  );
  const pickWorker = (row, option) => env.page.onAssignmentWorkerChange(
    eventOf({ index: row }, option),
  );
  pickResource(0, 0);
  pickWorker(0, 0);
  const remainingPicks = [[1, 1], [2, 2], [3, 3], [0, 1]];
  for (const [resourceIndex, workerIndex] of remainingPicks) {
    env.page.onAddAssignment();
    const row = env.page.data.assignmentRows.length - 1;
    pickResource(row, resourceIndex);
    pickWorker(row, workerIndex);
  }
  env.page.onAddAssignment();
  assert.equal(env.page.data.assignmentRows.length, 6);
  env.page.onRemoveAssignment(eventOf({ index: 5 }));
  assert.equal(env.page.data.assignmentRows.length, 5);
  const expected = [
    { resource_id: 'r1', worker_id: 'w1' },
    { resource_id: 'r2', worker_id: 'w2' },
    { resource_id: 'r3', worker_id: 'w3' },
    { resource_id: 'r4', worker_id: 'w4' },
    { resource_id: 'r1', worker_id: 'w2' },
  ];
  assert.deepEqual(
    env.page.data.assignmentRows.map((row) => ({
      resource_id: row.resourceId,
      worker_id: row.workerId,
    })),
    expected,
  );
  assert.equal(env.page.data.assignmentsDirty, true);
  assert.equal(env.page.data.canSubmitApplication, false);

  await env.page.onSaveAssignments();
  assert.equal(putPayloads.length, 1);
  assert.deepEqual(putPayloads[0], { assignments: expected });
  assert.equal(env.page.data.assignmentSaving, false);
  assert.match(env.page.data.assignmentError, /服务暂时不可用/);
  assert.equal(env.page.data.assignmentSuccess, '');
  assert.equal(env.page.data.assignmentsDirty, true);
  assert.deepEqual(
    env.page.data.assignmentRows.map((row) => ({
      resource_id: row.resourceId,
      worker_id: row.workerId,
    })),
    expected,
  );

  failPut = false;
  await env.page.onSaveAssignments();
  assert.equal(putPayloads.length, 2);
  assert.deepEqual(putPayloads[1], putPayloads[0]);
  assert.deepEqual(Object.keys(putPayloads[1].assignments[0]).sort(), ['resource_id', 'worker_id']);
  assert.equal(env.page.data.assignmentError, '');
  assert.match(env.page.data.assignmentSuccess, /资源安排已保存/);
  assert.equal(env.page.data.assignmentSaving, false);
  assert.equal(env.page.data.assignmentsDirty, false);
  assert.equal(env.page.data.assignmentRows.length, 5);
  assert.equal(env.page.data.detail.assignments.length, 5);
  assert.deepEqual(
    env.page.data.detail.assignments.map((item) => ({
      resource_id: item.resource_id,
      worker_id: item.worker_id,
    })),
    expected,
  );
  assert.equal(env.page.data.canSubmitApplication, true);
  const writes = env.requests
    .filter((item) => requestInfo(item).method !== 'GET')
    .map((item) => `${requestInfo(item).method} ${requestInfo(item).pathname}`);
  assert.deepEqual(writes, [
    `PUT ${buildDailyNeedAssignmentsPath(NEED_ID)}`,
    `PUT ${buildDailyNeedAssignmentsPath(NEED_ID)}`,
  ]);
});

test('M196 submit sends one POST, double-click is guarded, success re-fetches detail/history/list and locks assignment entry', async () => {
  let currentDetail = makeDetail({ application_status: 'DRAFT', rejection_reason: '' });
  let histories = [{
    id: 'history-created',
    type: 'CREATED',
    actor_name: '创建人甲',
    at: '2026-12-28T00:00:00Z',
    from_status: null,
    to_status: 'DRAFT',
    changes: {},
  }];
  let listItems = [makeItem(1, { id: NEED_ID, application_status: 'DRAFT' })];
  let detailGets = 0;
  let historyGets = 0;
  let listGets = 0;
  let postCalls = 0;
  let postPayloads = [];
  const postGate = deferred();
  const env = createEnv(SESSION_WRITE, async (options) => {
    const info = requestInfo(options);
    if (info.method === 'GET' && info.pathname === DAILY_PATH) {
      listGets += 1;
      return { items: clone(listItems), total: listItems.length };
    }
    if (info.method === 'GET' && info.pathname === buildDailyNeedPath(NEED_ID)) {
      detailGets += 1;
      return clone(currentDetail);
    }
    if (info.method === 'GET' && info.pathname === buildDailyNeedHistoryPath(NEED_ID)) {
      historyGets += 1;
      return { items: clone(histories), total: histories.length };
    }
    if (info.method === 'POST'
      && info.pathname === buildDailyNeedApplicationSubmitPath(NEED_ID)) {
      postCalls += 1;
      postPayloads.push(clone(info.data));
      currentDetail = {
        ...currentDetail,
        application_status: 'PENDING',
        version: currentDetail.version + 1,
        submitted_by: 'outbound-196',
        submitted_at: '2026-12-28T07:00:00Z',
        decided_by: null,
        decided_at: null,
        rejection_reason: null,
      };
      histories = [...histories, makeSiteHistory({
        id: 'history-submitted',
        type: 'SUBMITTED',
        at: '2026-12-28T07:00:00Z',
        actor_name: 'outbound-196',
        from_status: 'DRAFT',
        to_status: 'PENDING',
        changes: { attempt_no: { from: 0, to: 1 } },
      })];
      listItems = [makeItem(1, { id: NEED_ID, application_status: 'PENDING' })];
      return postGate.promise;
    }
    throw httpError(404, 'unexpected request');
  });
  await startPage(env);
  await env.page.openDetail(eventOf({ id: NEED_ID }));
  assert.equal(env.page.data.canSubmitApplication, true);
  assert.equal(env.page.data.assignmentEditable, true);
  const before = {
    detailGets,
    historyGets,
    listGets,
  };
  const submit = env.page.onSubmitApplication();
  assert.equal(env.page.data.submittingApplication, true);
  assert.equal(env.page.data.canSubmitApplication, false);
  const duplicate = env.page.onSubmitApplication();
  assert.equal(await duplicate, undefined);
  await flush();
  assert.equal(postCalls, 1);
  assert.equal(postPayloads.length, 1);
  assert.equal(env.page.data.submittingApplication, true);

  postGate.resolve(clone(currentDetail));
  await submit;
  await flush();
  assert.equal(postCalls, 1);
  assert.equal(env.page.data.submittingApplication, false);
  assert.equal(env.page.data.submitError, '');
  assert.match(env.page.data.submitSuccess, /申请已提交/);
  assert.match(env.page.data.submitSuccess, /已刷新/);
  assert.equal(env.page.data.detail.application_status, 'PENDING');
  assert.equal(env.page.data.detail.application_status_text, '待审批');
  assert.equal(env.page.data.assignmentEditable, false);
  assert.equal(env.page.data.canSubmitApplication, false);
  assert.equal(env.page.data.assignmentRows.length, 0);
  assert.equal(env.page.data.history.at(-1).type, 'SUBMITTED');
  assert.equal(env.page.data.items[0].application_status, 'PENDING');
  assert.equal(detailGets, before.detailGets + 1);
  assert.equal(historyGets, before.historyGets + 1);
  assert.equal(listGets, before.listGets + 1);
  const newWrites = env.requests
    .filter((item) => requestInfo(item).method !== 'GET')
    .map((item) => `${requestInfo(item).method} ${requestInfo(item).pathname}`);
  assert.deepEqual(newWrites, [`POST ${buildDailyNeedApplicationSubmitPath(NEED_ID)}`]);
  const afterSubmit = env.requests.length;
  await env.page.onSubmitApplication();
  await env.page.onSaveAssignments();
  assert.equal(env.requests.length, afterSubmit);
  assert.equal(postCalls, 1);
  assert.equal(env.requests.some((item) => (
    item.path.includes('/application/approve') || item.path.includes('/application/reject')
  )), false);
});

test('M196 submit 409 refreshes latest PENDING state without auto-resubmit; 422 refreshes and keeps the saved arrangement editable', async () => {
  let postCalls = 0;
  let detailGets = 0;
  let historyGets = 0;
  let listGets = 0;
  let currentDetail = makeDetail({ application_status: 'DRAFT', rejection_reason: '' });
  let listItems = [makeItem(1, { id: NEED_ID, application_status: 'DRAFT' })];
  const env = createEnv(SESSION_WRITE, async (options) => {
    const info = requestInfo(options);
    if (info.method === 'GET' && info.pathname === DAILY_PATH) {
      listGets += 1;
      return { items: clone(listItems), total: listItems.length };
    }
    if (info.method === 'GET' && info.pathname === buildDailyNeedPath(NEED_ID)) {
      detailGets += 1;
      return clone(currentDetail);
    }
    if (info.method === 'GET' && info.pathname === buildDailyNeedHistoryPath(NEED_ID)) {
      historyGets += 1;
      return { items: [], total: 0 };
    }
    if (info.method === 'POST'
      && info.pathname === buildDailyNeedApplicationSubmitPath(NEED_ID)) {
      postCalls += 1;
      currentDetail = {
        ...currentDetail,
        application_status: 'PENDING',
        version: currentDetail.version + 1,
      };
      listItems = [makeItem(1, { id: NEED_ID, application_status: 'PENDING' })];
      throw httpReasonError(409, 'NOT_EDITABLE', 'raw server conflict detail');
    }
    throw httpError(404, 'unexpected request');
  });
  await startPage(env);
  await env.page.openDetail(eventOf({ id: NEED_ID }));
  const before = { detailGets, historyGets, listGets };
  await env.page.onSubmitApplication();
  assert.equal(postCalls, 1);
  assert.equal(env.page.data.submittingApplication, false);
  assert.match(env.page.data.submitError, /当前申请状态已变化/);
  assert.match(env.page.data.submitError, /已刷新最新详情/);
  assert.equal(env.page.data.submitError.includes('raw server'), false);
  assert.equal(env.page.data.submitSuccess, '');
  assert.equal(env.page.data.detail.application_status, 'PENDING');
  assert.equal(env.page.data.assignmentEditable, false);
  assert.equal(env.page.data.canSubmitApplication, false);
  assert.equal(detailGets, before.detailGets + 1);
  assert.equal(historyGets, before.historyGets + 1);
  assert.equal(listGets, before.listGets + 1);
  await env.page.onSubmitApplication();
  assert.equal(postCalls, 1);

  let postCalls422 = 0;
  let detailGets422 = 0;
  let historyGets422 = 0;
  let listGets422 = 0;
  const current422 = makeDetail({
    application_status: 'REJECTED',
    assignments: [{
      resource_id: 'r1',
      worker_id: 'w1',
      resource_name: '配送资源甲',
      worker_name: '配送员甲',
    }],
    rejection_reason: '资源需要调整',
    version: 2,
  });
  const env422 = createEnv(SESSION_WRITE, async (options) => {
    const info = requestInfo(options);
    if (info.method === 'GET' && info.pathname === DAILY_PATH) {
      listGets422 += 1;
      return {
        items: [makeItem(1, { id: NEED_ID, application_status: 'REJECTED' })],
        total: 1,
      };
    }
    if (info.method === 'GET' && info.pathname === buildDailyNeedPath(NEED_ID)) {
      detailGets422 += 1;
      return clone(current422);
    }
    if (info.method === 'GET' && info.pathname === buildDailyNeedHistoryPath(NEED_ID)) {
      historyGets422 += 1;
      return { items: [], total: 0 };
    }
    if (info.method === 'POST'
      && info.pathname === buildDailyNeedApplicationSubmitPath(NEED_ID)) {
      postCalls422 += 1;
      throw httpError(422, 'raw server validation detail');
    }
    throw httpError(404, 'unexpected request');
  });
  await startPage(env422);
  await env422.page.openDetail(eventOf({ id: NEED_ID }));
  assert.equal(env422.page.data.detail.rejection_reason_text, '资源需要调整');
  assert.equal(env422.page.data.canSubmitApplication, true);
  const before422 = { detailGets422, historyGets422, listGets422 };
  await env422.page.onSubmitApplication();
  assert.equal(postCalls422, 1);
  assert.equal(env422.page.data.submittingApplication, false);
  assert.match(env422.page.data.submitError, /资源安排已失效|信息不完整/);
  assert.match(env422.page.data.submitError, /已刷新最新详情/);
  assert.equal(env422.page.data.submitError.includes('raw server'), false);
  assert.equal(env422.page.data.detail.application_status, 'REJECTED');
  assert.equal(env422.page.data.canSubmitApplication, true);
  assert.equal(env422.page.data.assignmentEditable, true);
  assert.equal(env422.page.data.assignmentsDirty, false);
  assert.equal(detailGets422, before422.detailGets422 + 1);
  assert.equal(historyGets422, before422.historyGets422 + 1);
  assert.equal(listGets422, before422.listGets422 + 1);
  const postsAfter422 = env422.requests.filter((item) => requestInfo(item).method === 'POST').length;
  assert.equal(postsAfter422, 1);
});


test('M196 REJECTED can change a saved assignment, save it and resubmit; PENDING locks the entry and no approval endpoint is called', async () => {
  let currentDetail = makeDetail({
    application_status: 'REJECTED',
    rejection_reason: '配送员不合适，请调整',
    version: 4,
    assignments: [{
      resource_id: 'r1',
      worker_id: 'w1',
      resource_name: '配送资源甲',
      worker_name: '配送员甲',
    }],
  });
  let putCalls = 0;
  let postCalls = 0;
  let histories = [];
  const env = createEnv(SESSION_WRITE, async (options) => {
    const info = requestInfo(options);
    if (info.method === 'GET' && info.pathname === DAILY_PATH) {
      return {
        items: [makeItem(1, { id: NEED_ID, application_status: currentDetail.application_status })],
        total: 1,
      };
    }
    if (info.method === 'GET' && info.pathname === buildDailyNeedPath(NEED_ID)) {
      return clone(currentDetail);
    }
    if (info.method === 'GET' && info.pathname === buildDailyNeedHistoryPath(NEED_ID)) {
      return { items: clone(histories), total: histories.length };
    }
    if (info.method === 'PUT' && info.pathname === buildDailyNeedAssignmentsPath(NEED_ID)) {
      putCalls += 1;
      currentDetail = {
        ...currentDetail,
        version: currentDetail.version + 1,
        assignments: info.data.assignments.map((item) => ({
          ...item,
          resource_name: RESOURCE_ITEMS.find((entry) => entry.id === item.resource_id).name,
          worker_name: WORKER_ITEMS.find((entry) => entry.id === item.worker_id).name,
        })),
      };
      return clone(currentDetail);
    }
    if (info.method === 'POST'
      && info.pathname === buildDailyNeedApplicationSubmitPath(NEED_ID)) {
      postCalls += 1;
      currentDetail = {
        ...currentDetail,
        application_status: 'PENDING',
        decided_by: null,
        decided_at: null,
        rejection_reason: null,
        version: currentDetail.version + 1,
      };
      histories = [makeSiteHistory({
        id: 'history-resubmitted',
        type: 'SUBMITTED',
        from_status: 'REJECTED',
        to_status: 'PENDING',
      })];
      return clone(currentDetail);
    }
    throw httpError(404, 'unexpected request');
  });
  await startPage(env);
  await env.page.openDetail(eventOf({ id: NEED_ID }));
  assert.equal(env.page.data.detail.rejection_reason_text, '配送员不合适，请调整');
  assert.equal(env.page.data.canSubmitApplication, true);
  assert.equal(env.page.data.assignmentRows[0].workerId, 'w1');

  env.page.onAssignmentWorkerChange(eventOf({ index: 0 }, 1));
  assert.equal(env.page.data.assignmentRows[0].workerId, 'w2');
  assert.equal(env.page.data.assignmentRows[0].workerName, '配送员乙');
  assert.equal(env.page.data.assignmentsDirty, true);
  assert.equal(env.page.data.canSubmitApplication, false);
  await env.page.onSubmitApplication();
  assert.equal(postCalls, 0);

  await env.page.onSaveAssignments();
  assert.equal(putCalls, 1);
  assert.equal(env.page.data.detail.assignments[0].worker_name, '配送员乙');
  assert.equal(env.page.data.assignmentsDirty, false);
  assert.equal(env.page.data.canSubmitApplication, true);
  assert.match(env.page.data.assignmentSuccess, /资源安排已保存/);

  await env.page.onSubmitApplication();
  assert.equal(postCalls, 1);
  assert.equal(env.page.data.detail.application_status, 'PENDING');
  assert.equal(env.page.data.canSubmitApplication, false);
  assert.equal(env.page.data.assignmentEditable, false);
  assert.match(env.page.data.submitSuccess, /申请已提交/);
  const writes = env.requests
    .filter((item) => requestInfo(item).method !== 'GET')
    .map((item) => `${requestInfo(item).method} ${requestInfo(item).pathname}`);
  assert.deepEqual(writes, [
    `PUT ${buildDailyNeedAssignmentsPath(NEED_ID)}`,
    `POST ${buildDailyNeedApplicationSubmitPath(NEED_ID)}`,
  ]);
  assert.equal(env.requests.some((item) => (
    item.path.includes('/application/approve') || item.path.includes('/application/reject')
  )), false);
});

test('M196 master option failure is readable, preserves the detail, and retry recovers only enabled options', async () => {
  let failMaster = true;
  const env = createEnv(SESSION_WRITE, async (options) => {
    const info = requestInfo(options);
    if (info.method === 'GET' && info.pathname === DAILY_PATH) {
      return { items: [], total: 0 };
    }
    if (info.method === 'GET' && info.pathname === buildDailyNeedPath(NEED_ID)) {
      return makeDetail({ application_status: 'DRAFT', rejection_reason: '' });
    }
    if (info.method === 'GET' && info.pathname === buildDailyNeedHistoryPath(NEED_ID)) {
      return { items: [], total: 0 };
    }
    throw httpError(404, 'unexpected request');
  }, {
    masterHandler: (info) => {
      if (info.method === 'GET' && (
        info.pathname === buildDeliveryResourcesPath(WAREHOUSE_ID).split('?')[0]
        || info.pathname === buildDeliveryWorkersPath(WAREHOUSE_ID).split('?')[0]
      )) {
        if (failMaster) throw httpError(500, 'master unavailable');
        return masterResponse(info);
      }
      return null;
    },
  });
  await startPage(env);
  await env.page.openDetail(eventOf({ id: NEED_ID }));
  assert.equal(env.page.data.detail.id, NEED_ID);
  assert.equal(env.page.data.assignmentEditable, true);
  assert.equal(env.page.data.assignmentOptionsLoaded, false);
  assert.match(env.page.data.assignmentOptionsError, /基础资料加载失败：服务暂时不可用/);
  assert.equal(env.page.data.assignmentRows.length >= 1, true);
  const before = env.requests.length;
  failMaster = false;
  await env.page.onRetryAssignmentOptions();
  assert.equal(env.requests.length, before + 2);
  assert.equal(env.page.data.assignmentOptionsError, '');
  assert.equal(env.page.data.assignmentOptionsLoaded, true);
  assert.deepEqual(env.page.data.resourceOptions.map((item) => item.id), ['r1', 'r2', 'r3', 'r4']);
  assert.deepEqual(env.page.data.workerOptions.map((item) => item.id), ['w1', 'w2', 'w3', 'w4']);
});

test('M196 static write boundary, registration, WXML fields and event bindings are complete', () => {
  const root = path.join(__dirname, '..');
  const pageSource = fs.readFileSync(path.join(root, 'pages/prewarehouse-daily-needs/index.js'), 'utf8');
  const template = fs.readFileSync(path.join(root, 'pages/prewarehouse-daily-needs/index.wxml'), 'utf8');
  const helperSource = fs.readFileSync(path.join(root, 'utils/prewarehouse-daily-needs.js'), 'utf8');
  const config = JSON.parse(fs.readFileSync(path.join(root, 'pages/prewarehouse-daily-needs/index.json'), 'utf8'));
  const app = JSON.parse(fs.readFileSync(path.join(root, 'app.json'), 'utf8'));
  assert.equal(app.pages[0], 'pages/login/index');
  assert.ok(app.pages.includes('pages/prewarehouse-daily-needs/index'));
  assert.equal(config.navigationBarTitleText, '日需表');
  assert.equal(config.enablePullDownRefresh, true);
  assert.ok(template.includes('wx:if="{{canWrite}}"'));
  assert.ok(template.includes('保存现场状态'));
  assert.ok(template.includes('当前账号只读查看，不能手改现场状态，也不能修改资源安排或提交申请。'));
  assert.ok(template.includes('未选择'));
  assert.ok(template.includes('状态 from → to'));
  assert.ok(template.includes('changes 摘要'));
  for (const keyword of [
    '应用筛选', '清除筛选', '加载更多', '修改历史', '需求时间（原文）', '驳回原因',
    '保存资源安排', '提交申请', '添加一组资源与配送员', '删除这一组', '仅启用项',
    '出库联动（只读）', '未关联出库单', '申请记录（只读', '暂无申请记录',
    '本次提交时的安排快照', '0 组（未选择）', '手工完成时间', '出库签收时间',
    '当前申请审批意见',
  ]) {
    assert.ok(template.includes(keyword), keyword);
  }
  for (const binding of [
    '{{detail.outbound_link.order_id}}',
    '{{detail.outbound_link.order_status_text}}',
    '{{detail.outbound_link.logistics_status_text}}',
    '{{detail.outbound_link.signed_at_text}}',
    '{{detail.outbound_link.manual_completed_at_text}}',
    '{{detail.attempt_no_text}}',
    '{{detail.decision_note}}',
    '{{application.attempt_no_label}}',
    '{{application.status_text}}',
    '{{application.submitted_by_text}}',
    '{{application.submitted_at_text}}',
    '{{application.decided_by}}',
    '{{application.decided_at_text}}',
    '{{application.decision_note}}',
    '{{application.rejection_reason}}',
    '{{assignment.resource_name_text}} × {{assignment.worker_name_text}}',
  ]) {
    assert.ok(template.includes(binding), binding);
  }
  const outboundLinkStart = template.indexOf('出库联动（只读）');
  const applicationsStart = template.indexOf('申请记录（只读');
  const editableAssignmentsStart = template.indexOf('<block wx:if="{{assignmentEditable}}">');
  assert.equal(outboundLinkStart > 0, true);
  assert.equal(applicationsStart > outboundLinkStart, true);
  assert.equal(editableAssignmentsStart > applicationsStart, true);
  assert.equal(template.includes('{{{'), false);
  assert.equal(template.includes('<rich-text'), false);
  const fieldValues = [...template.matchAll(/data-field="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(fieldValues, SITE_FIELDS);
  const handlers = [...template.matchAll(/\b(?:bind|catch)(?:tap|input|change)="([^"]+)"/g)]
    .map((match) => match[1]);
  const pageDefinition = loadPage('pages/prewarehouse-daily-needs/index.js');
  for (const handler of handlers) {
    assert.equal(typeof pageDefinition[handler], 'function', handler);
  }
  for (const source of [pageSource, helperSource]) {
    assert.equal(/setInterval|setTimeout/.test(source), false);
    assert.equal(/wx\.(?:set|get|remove)Storage/.test(source), false);
  }
  for (const forbidden of ['/application/approve', '/application/reject']) {
    assert.equal(`${pageSource}\n${helperSource}`.includes(forbidden), false, forbidden);
  }
  const methods = [...pageSource.matchAll(/\bmethod\s*:\s*['"]([A-Z]+)['"]/g)].map((match) => match[1]);
  assert.deepEqual([...new Set(methods)].sort(), ['PATCH', 'POST', 'PUT']);
  for (const marker of [
    'buildDailyNeedSiteStatusPath',
    'buildDailyNeedAssignmentsPath',
    'buildDailyNeedApplicationSubmitPath',
    'buildDeliveryResourcesPath',
    'buildDeliveryWorkersPath',
  ]) {
    assert.ok(pageSource.includes(marker), marker);
  }
  assert.equal(template.includes('bindtap="saveSiteStatus"'), true);
  assert.equal(template.includes('catchtap="saveSiteStatus"'), false);
  for (const handler of [
    'onSaveAssignments', 'onSubmitApplication', 'onAddAssignment',
    'onRemoveAssignment', 'onAssignmentResourceChange',
    'onAssignmentWorkerChange', 'onRetryAssignmentOptions',
  ]) {
    assert.ok(template.includes(`bindtap="${handler}"`)
      || template.includes(`bindchange="${handler}"`), handler);
  }
});

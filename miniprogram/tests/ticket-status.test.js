const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  SUFFIX_STATUS_LABELS,
  statusErrorMessage,
  suffixViews,
  ticketFeature,
  ticketList,
  ticketView,
} = require('../utils/ticket-status');
const {
  installMock,
  instantiate,
  loadPage,
} = require('./page-harness');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function setupWx(extra = {}) {
  const toasts = [];
  const navigations = [];
  global.wx = {
    showToast: (options) => toasts.push(options),
    navigateTo: (options) => navigations.push(options),
    reLaunch: (options) => navigations.push(options),
    stopPullDownRefresh: () => {},
    ...extra,
  };
  return { toasts, navigations };
}

function setupSession(overrides = {}) {
  const session = {
    token: 'token-value',
    user: { username: 'viewer', role: 'VIEWER' },
    warehouseId: 1,
    ...overrides,
  };
  installMock('utils/session.js', {
    requireSession: () => session,
    clearSession: () => {},
  });
  return session;
}

function setupRequest(handler) {
  const calls = [];
  installMock('utils/request.js', {
    request: async (options) => {
      calls.push(options);
      return handler(options, calls);
    },
  });
  return calls;
}

function ticket(overrides = {}) {
  return {
    ticket_id: 'ticket-1',
    ticket_no: 'T-1',
    manufacturer_name: '江南厂',
    ship_no: 'H-01',
    engineering_no: 'E-2',
    production_drawing_no: 'D-3',
    material_code: 'M-4',
    item_name: '支架',
    item_spec: '80x80',
    declared_quantity: '4.000',
    received_quantity: '2.500',
    on_hand_quantity: '2.000',
    shortage_quantity: '1.500',
    status: 'RECEIVED',
    exception_types: [],
    suffixes: [],
    ...overrides,
  };
}

test('suffix statuses keep five distinct labels and classes', () => {
  const views = suffixViews([
    { tag_suffix: '1-1', status: 'IN_STOCK' },
    { tag_suffix: '1-2', status: 'EXCEPTION' },
    { tag_suffix: '1-3', status: 'PENDING' },
    { tag_suffix: '1-4', status: 'OUTBOUND' },
    { tag_suffix: '1-5', status: 'NOT_ARRIVED' },
  ]);
  assert.deepEqual(
    views.map((item) => item.status_label),
    ['已入库', '异常', '待确认', '已出库', '未到'],
  );
  assert.equal(views[0].status_class, 'chip-success');
  assert.equal(views[1].status_class, 'chip-danger');
  assert.equal(views[2].status_class, 'chip-warning');
  assert.equal(views[3].status_class, 'chip-info');
  assert.equal(views[4].status_class, 'chip-warning');
  assert.equal(SUFFIX_STATUS_LABELS.EXCEPTION, '异常');
});

test('suffix exceptions show readable types, quality, quantity and location', () => {
  const views = suffixViews([
    {
      tag_suffix: '1-1',
      status: 'EXCEPTION',
      exception_types: ['UNQUALIFIED', 'OVER', 'SHORTAGE'],
      actual_quantity: 3,
      quality_status: 'UNQUALIFIED',
      location_path: 'A区 / 01',
      record_source: 'FORMAL_PALLET',
    },
    {
      tag_suffix: '1-2',
      status: 'EXCEPTION',
      exception_types: ['NO_TICKET'],
      actual_quantity: '2.000',
      quality_status: 'QUALIFIED',
      record_source: 'STAGE1_SCAN',
    },
  ]);
  assert.deepEqual(views[0].exception_labels, ['不合格', '超收', '缺件']);
  assert.equal(views[0].exception_text, '不合格、超收、缺件');
  assert.equal(views[0].actual_quantity_text, '3');
  assert.equal(views[0].quality_label, '不合格');
  assert.equal(views[0].location_text, 'A区 / 01');
  assert.equal(views[0].source_label, '正式托盘');
  assert.deepEqual(views[1].exception_labels, ['无票']);
  assert.equal(views[1].actual_quantity_text, '2');
  assert.equal(views[1].source_label, '阶段1扫描');
});

test('duplicate suffixes keep every row and count them without dropping entries', () => {
  const views = suffixViews([
    {
      tag_suffix: '1-1',
      status: 'IN_STOCK',
      record_source: 'FORMAL_PALLET',
      pallet_id: 'p1',
    },
    {
      tag_suffix: '1-1',
      status: 'PENDING',
      record_source: 'STAGE1_SCAN',
      scan_id: 's2',
    },
    {
      tag_suffix: '1-1',
      status: 'EXCEPTION',
      exception_types: ['UNQUALIFIED'],
      record_source: 'STAGE1_SCAN',
      scan_id: 's3',
    },
  ]);
  assert.equal(views.length, 3);
  assert.equal(views[0].suffix_count, 3);
  assert.equal(views[0].is_duplicate, true);
  assert.equal(views[0].occurrence_text, '同后缀 1/3');
  assert.equal(views[1].occurrence_text, '同后缀 2/3');
  assert.equal(views[2].occurrence_text, '同后缀 3/3');
  assert.equal(new Set(views.map((item) => item.row_key)).size, 3);
});

test('a missing or unplanned suffix falls back without inventing one', () => {
  const view = suffixViews([
    {
      tag_suffix: null,
      status: 'NOT_ARRIVED',
      exception_types: ['SHORTAGE'],
      actual_quantity: null,
      record_source: 'SHORTAGE',
    },
  ])[0];
  assert.equal(view.suffix_text, '无后缀');
  assert.equal(view.suffix_missing, true);
  assert.equal(view.status_label, '未到');
  assert.equal(view.has_quantity, false);
  assert.equal(view.actual_quantity_text, '—');
  assert.equal(view.location_text, '未记录库位');
});

test('ticket features lead with manufacturer and line features then fall back to the ticket number', () => {
  const featured = ticketFeature(ticket());
  assert.equal(
    featured.feature_title,
    '厂家 江南厂 · 船号 H-01 · 工程 E-2 · 图号 D-3',
  );
  assert.equal(
    featured.feature_subtitle,
    '物料 M-4 · 品名 支架 · 规格 80x80 · T-1',
  );
  assert.equal(featured.feature_fallback, false);

  const secondaryOnly = ticketFeature({
    material_code: 'M-4',
    item_name: '支架',
    ticket_no: 'T-2',
  });
  assert.equal(secondaryOnly.feature_title, '物料 M-4 · 品名 支架');
  assert.equal(secondaryOnly.feature_subtitle, 'T-2');
  assert.equal(secondaryOnly.feature_fallback, false);

  const fallback = ticketFeature({ ticket_no: 'T-3' });
  assert.equal(fallback.feature_title, 'T-3');
  assert.equal(fallback.feature_subtitle, '');
  assert.equal(fallback.feature_fallback, true);

  const shortId = ticketFeature({
    ticket_id: '12345678-1234-5678-1234-1234567890ab',
  });
  assert.equal(shortId.feature_title, '票货 …567890ab');
  assert.equal(shortId.feature_fallback, true);
});

test('ticket quantities reuse the shared formatter and remove meaningless zeros', () => {
  const view = ticketView(ticket());
  assert.equal(view.declared_quantity_text, '4');
  assert.equal(view.received_quantity_text, '2.5');
  assert.equal(view.on_hand_quantity_text, '2');
  assert.equal(view.shortage_quantity_text, '1.5');
  const displayed = [
    view.declared_quantity_text,
    view.received_quantity_text,
    view.on_hand_quantity_text,
    view.shortage_quantity_text,
  ].join(' ');
  assert.ok(!displayed.includes('.000'));
});

test('missing ticket features fall back to the short internal id', () => {
  const view = ticketView({
    ticket_id: '12345678-1234-5678-1234-1234567890ab',
    suffixes: [],
  });
  assert.equal(view.feature_title, '票货 …567890ab');
  assert.equal(view.feature_fallback, true);
});

test('page loads the selected warehouse and searches by suffix, feature or ticket number', async () => {
  setupWx();
  setupSession({ warehouseId: 1 });
  const calls = setupRequest((options) => {
    if (options.path.includes('q=1-2')) {
      return { items: [], total: 0, limit: 50, offset: 0 };
    }
    return {
      items: [ticket({
        suffixes: [
          {
            tag_suffix: '1-1',
            status: 'IN_STOCK',
            actual_quantity: 2,
            record_source: 'FORMAL_PALLET',
          },
        ],
      })],
      total: 1,
      limit: 50,
      offset: 0,
    };
  });
  const page = instantiate(loadPage('pages/ticket-status/index.js'));
  page.onLoad({ warehouse_id: '7' });
  await flush();
  assert.equal(page.data.warehouseId, '7');
  assert.ok(calls[0].path.startsWith('/shipyard/inbound/ticket-status?'));
  assert.ok(calls[0].path.includes('warehouse_id=7'));
  assert.ok(calls[0].path.includes('limit=50'));
  assert.ok(calls[0].path.includes('offset=0'));
  assert.equal(calls[0].method, undefined);
  assert.equal(page.data.tickets.length, 1);
  assert.equal(page.data.tickets[0].suffixes[0].status_label, '已入库');

  page.onSearchInput({ detail: { value: '1-2' } });
  page.onSearchConfirm();
  await flush();
  assert.ok(calls[1].path.includes('q=1-2'));
  assert.equal(page.data.appliedQ, '1-2');
  assert.equal(page.data.tickets.length, 0);

  page.onSearchClear();
  await flush();
  assert.ok(!calls[2].path.includes('q='));
  assert.equal(page.data.q, '');
});

test('page loads more results without duplicating the current page', async () => {
  setupWx();
  setupSession({ warehouseId: 1 });
  const calls = setupRequest((options) => {
    const offset = options.path.includes('offset=1') ? 1 : 0;
    return {
      items: [ticket({
        ticket_id: `ticket-${offset}`,
        ticket_no: `T-${offset}`,
      })],
      total: 2,
      limit: 1,
      offset,
    };
  });
  const page = instantiate(loadPage('pages/ticket-status/index.js'));
  page.onLoad({ warehouse_id: '1' });
  await flush();
  assert.equal(page.data.tickets.length, 1);
  assert.equal(page.data.hasMore, true);

  page.onLoadMore();
  await flush();
  assert.equal(calls[1].path.includes('offset=1'), true);
  assert.deepEqual(
    page.data.tickets.map((item) => item.ticket_id),
    ['ticket-0', 'ticket-1'],
  );
  assert.equal(page.data.hasMore, false);
});

test('page reloads with the new warehouse after switching on home', async () => {
  setupWx();
  const session = setupSession({ warehouseId: 1 });
  const calls = setupRequest(() => ({
    items: [],
    total: 0,
    limit: 50,
    offset: 0,
  }));
  const page = instantiate(loadPage('pages/ticket-status/index.js'));
  page.onLoad({ warehouse_id: '1' });
  await flush();
  page.onShow();

  session.warehouseId = 22;
  page.onShow();
  await flush();
  assert.equal(page.data.warehouseId, '22');
  assert.equal(calls.length, 2);
  assert.ok(calls[1].path.includes('warehouse_id=22'));
  assert.ok(!calls[1].path.includes('warehouse_id=1'));
});

test('page shows local Chinese messages for 401, 403, 404 and network failures', async () => {
  const cases = [
    [{ statusCode: 401, message: 'backend unauthorized' }, '登录已过期，请重新登录'],
    [{ statusCode: 403, message: 'backend forbidden' }, '当前账号无权查看该仓库的票货状态'],
    [{ statusCode: 404, message: 'backend missing' }, '票货状态服务暂不可用，请确认服务已更新'],
    [{ statusCode: 0, networkError: true, message: 'request:fail' }, '网络连接失败，请检查网络后重试'],
    [{ statusCode: 500, message: 'backend exploded' }, '加载票货状态失败，请稍后重试'],
  ];
  for (const [error, expected] of cases) {
    setupWx();
    setupSession({ warehouseId: 1 });
    setupRequest(() => {
      throw error;
    });
    const page = instantiate(loadPage('pages/ticket-status/index.js'));
    page.onLoad({ warehouse_id: '1' });
    await flush();
    assert.equal(page.data.error, expected);
    assert.ok(!page.data.error.includes('backend'));
    assert.equal(page.data.tickets.length, 0);
  }
  assert.equal(statusErrorMessage({ statusCode: 400 }), '仓库参数不正确，请返回重新选择仓库');
});

test('retry clears a failed load and renders the fresh result', async () => {
  setupWx();
  setupSession({ warehouseId: 1 });
  let attempt = 0;
  setupRequest(() => {
    attempt += 1;
    if (attempt === 1) {
      const error = new Error('network');
      error.statusCode = 0;
      error.networkError = true;
      throw error;
    }
    return {
      items: [ticket()],
      total: 1,
      limit: 50,
      offset: 0,
    };
  });
  const page = instantiate(loadPage('pages/ticket-status/index.js'));
  page.onLoad({ warehouse_id: '1' });
  await flush();
  assert.ok(page.data.error);
  page.onRetry();
  await flush();
  assert.equal(page.data.error, '');
  assert.equal(page.data.tickets.length, 1);
});

test('a late response from an older search never overwrites the newer result', async () => {
  setupWx();
  setupSession({ warehouseId: 1 });
  const pending = [];
  installMock('utils/request.js', {
    request: (options) => new Promise((resolve, reject) => {
      pending.push({ options, resolve, reject });
    }),
  });
  const page = instantiate(loadPage('pages/ticket-status/index.js'));
  page.onLoad({ warehouse_id: '1' });
  assert.equal(pending.length, 1);

  page.onSearchConfirm();
  assert.equal(pending.length, 2);
  pending[1].resolve({
    items: [ticket({ ticket_id: 'new', ticket_no: 'T-NEW' })],
    total: 1,
    limit: 50,
    offset: 0,
  });
  await flush();
  assert.equal(page.data.tickets[0].ticket_id, 'new');

  pending[0].resolve({
    items: [ticket({ ticket_id: 'old', ticket_no: 'T-OLD' })],
    total: 1,
    limit: 50,
    offset: 0,
  });
  await flush();
  assert.equal(page.data.tickets[0].ticket_id, 'new');
  assert.equal(page.data.loading, false);
});

test('page stays read-only with no write or finalization handlers in its template', () => {
  const template = fs.readFileSync(
    path.join(__dirname, '..', 'pages/ticket-status/index.wxml'),
    'utf8',
  );
  const script = fs.readFileSync(
    path.join(__dirname, '..', 'pages/ticket-status/index.js'),
    'utf8',
  );
  assert.ok(template.includes('本页只读'));
  const handlers = [...template.matchAll(/bind\w+="([^"]+)"/g)]
    .map((match) => match[1]);
  const allowed = new Set([
    'onSearchConfirm',
    'onSearchClear',
    'onRetry',
    'onLoadMore',
    'onSearchInput',
  ]);
  handlers.forEach((handler) => assert.ok(allowed.has(handler), handler));
  assert.ok(!/\b(finalize|assignment|receiveWork|outboundOrder|inboundScan)\b/.test(script));
  assert.ok(!/method:\s*['"](POST|PUT|PATCH|DELETE)['"]/.test(script));
});

test('empty responses stay empty and never fabricate ticket rows', () => {
  const page = ticketList({ items: [], total: 0, limit: 50, offset: 0 });
  assert.equal(page.items.length, 0);
  assert.equal(page.total, 0);
  const page2 = ticketList({ items: undefined });
  assert.equal(page2.items.length, 0);
});

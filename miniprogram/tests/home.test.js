const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  installMock,
  instantiate,
  loadPage,
} = require('./page-harness');

let toasts;
let navigations;

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function loadHome(session, requestHandler) {
  installMock('utils/session.js', {
    requireSession: () => session,
    saveSession: (next) => next,
    clearSession: () => {},
  });
  installMock('utils/request.js', {
    request: async (options) => (
      requestHandler
        ? requestHandler(options)
        : { warehouses: [] }
    ),
  });
  toasts = [];
  navigations = [];
  global.wx = {
    showToast: (options) => toasts.push(options),
    navigateTo: (options) => navigations.push(options),
    reLaunch: (options) => navigations.push(options),
    showModal: () => {},
  };
  const page = instantiate(loadPage('pages/home/index.js'));
  page.onShow();
  return page;
}

test('legacy allowed_functions cannot open retired entries or create the new work cards', () => {
  for (const role of ['RECEIVER', 'OUTBOUND', 'VIEWER', 'SHIPYARD_MANAGER']) {
    const page = loadHome({
      user: {
        role,
        allowed_functions: ['shipyard_receive', 'shipyard_outbound'],
        allowed_pages: ['dashboard'],
      },
      warehouseId: 1,
    });
    assert.equal(page.data.canPrewarehouseCount, false, role);
    assert.equal(page.data.canPrewarehouseStock, false, role);
    assert.equal(page.data.canPrewarehouseOutbound, false, role);
    assert.equal(page.data.canOutbound, undefined, role);
    assert.equal(page.data.canInboundScan, undefined, role);
    assert.equal(page.data.canTicketStatus, undefined, role);
    assert.equal(page.data.canReceive, undefined, role);
    assert.equal(page.openOutbound, undefined, role);
    assert.equal(page.openInboundScan, undefined, role);
    assert.equal(page.openTicketStatus, undefined, role);
  }

  const missingPages = loadHome({
    user: {
      role: 'RECEIVER',
      allowed_functions: ['shipyard_receive', 'shipyard_outbound'],
    },
    warehouseId: 1,
  });
  assert.equal(missingPages.data.canPrewarehouseCount, false);
  assert.equal(missingPages.data.canPrewarehouseStock, false);
  assert.equal(missingPages.data.canPrewarehouseOutbound, false);
  assert.equal(missingPages.data.countPermissionLoading, true);
});

test('only inbound page access, warehouse and count role reveal the new work cards', () => {
  const cases = [
    ['RECEIVER', ['inbound'], 1, true, true],
    ['SHIPYARD_MANAGER', ['inbound'], 1, true, true],
    ['ADMIN', ['dashboard', 'inbound'], 1, true, true],
    ['OUTBOUND', ['inbound'], 1, false, true],
    ['VIEWER', ['inbound'], 1, false, true],
    ['RECEIVER', ['dashboard'], 1, false, false],
    ['SHIPYARD_MANAGER', [], 1, false, false],
    ['ADMIN', ['inbound'], null, false, false],
  ];

  for (const [role, allowedPages, warehouseId, canCount, canStock] of cases) {
    const page = loadHome({
      user: {
        role,
        allowed_functions: ['shipyard_receive', 'shipyard_outbound'],
        allowed_pages: allowedPages,
      },
      warehouseId,
    });
    const label = `${role}/${allowedPages.join(',')}/warehouse=${warehouseId}`;
    assert.equal(page.data.canPrewarehouseCount, canCount, `${label} count`);
    assert.equal(page.data.canPrewarehouseStock, canStock, `${label} stock`);
  }

  for (const role of ['RECEIVER', 'SHIPYARD_MANAGER', 'ADMIN']) {
    const page = loadHome({
      user: { role, allowed_functions: [], allowed_pages: ['inbound'] },
      warehouseId: 1,
    });
    assert.equal(page.data.canPrewarehouseCount, true, `${role} does not need old functions`);
    assert.equal(page.data.canPrewarehouseStock, true, `${role} stock`);
  }
});

test('the home has count, stock, outbound, logistics and daily-needs cards and no retired branches or copy', () => {
  const root = path.join(__dirname, '..', 'pages', 'home');
  const template = fs.readFileSync(path.join(root, 'index.wxml'), 'utf8');
  const script = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
  const styles = fs.readFileSync(path.join(root, 'index.wxss'), 'utf8');
  const actionCards = [...template.matchAll(/class="work-card[^"]*"[^>]*bindtap="([^"]+)"/g)]
    .map((match) => match[1]);

  assert.deepEqual(actionCards, [
    'openPrewarehouseCount',
    'openPrewarehouseStock',
    'openPrewarehouseOutbound',
    'openPrewarehouseOutboundLogistics',
    'openPrewarehouseDailyNeeds',
  ]);
  for (const text of [
    'wx:elif="{{canPrewarehouseCount}}"',
    'wx:if="{{canPrewarehouseStock}}"',
    'bindtap="openPrewarehouseCount"',
    'bindtap="openPrewarehouseStock"',
    'bindtap="openPrewarehouseOutbound"',
    'countPermissionLoading',
    'countPermissionError',
    'retryPrewarehouseCountPermission',
    '前置仓现场清点',
    'PREWAREHOUSE · DRAWING COUNTING',
    '按图号组拍吊牌清点，登记组级实收数量与实际库位',
    '前置仓在库状态',
    '前置仓出库',
    'PREWAREHOUSE · OUTBOUND CONFIRM',
    'canPrewarehouseOutbound',
    '整单出库物流',
    'PREWAREHOUSE · OUTBOUND LOGISTICS',
    '日需表',
    'PREWAREHOUSE · DAILY NEEDS',
    'bindtap="openPrewarehouseDailyNeeds"',
    '当前账号暂无现场作业权限，请联系主管分配权限。',
  ]) {
    assert.ok(template.includes(text), `home template includes ${text}`);
  }
  for (const retired of [
    'canOutbound',
    'canInboundScan',
    'canTicketStatus',
    'canReceive',
    'openOutbound',
    'openInboundScan',
    'openTicketStatus',
    'status-card',
    'scan-card',
    'outbound-card',
    '票货状态',
    '入库扫描登记',
    '出库与装车',
    '前置仓现场实收',
    '收货人',
    '出库人',
    '装车人',
  ]) {
    assert.equal(`${template}\n${script}\n${styles}`.includes(retired), false, retired);
  }
  for (const retiredPath of [
    '/pages/inbound-scan',
    '/pages/inbound-scan-work',
    '/pages/ticket-status',
    '/pages/outbound',
    '/pages/prewarehouse-receipt',
    '/utils/ticket-status',
  ]) {
    assert.equal(script.includes(retiredPath), false, retiredPath);
  }
});

test('the count entry checks loading, role, inbound page grant and warehouse before navigating', () => {
  for (const role of ['RECEIVER', 'SHIPYARD_MANAGER', 'ADMIN']) {
    const page = loadHome({
      user: { role, allowed_pages: ['inbound'] },
      warehouseId: 1,
    });
    assert.equal(page.data.canPrewarehouseCount, true, role);
    page.openPrewarehouseCount();
    assert.equal(navigations[0].url, '/pages/prewarehouse-count/index', role);
  }

  const noPage = loadHome({
    user: { role: 'RECEIVER', allowed_pages: ['dashboard'] },
    warehouseId: 1,
  });
  assert.equal(noPage.data.canPrewarehouseCount, false);
  noPage.openPrewarehouseCount();
  assert.equal(toasts[0].title, '当前账号没有该作业权限');
  assert.equal(navigations.length, 0);

  const noWarehouse = loadHome({
    user: { role: 'RECEIVER', allowed_pages: ['inbound'] },
    warehouseId: null,
  });
  assert.equal(noWarehouse.data.canPrewarehouseCount, false);
  noWarehouse.openPrewarehouseCount();
  assert.equal(toasts[0].title, '请先选择仓库');
  assert.equal(navigations.length, 0);

  for (const role of ['VIEWER', 'OUTBOUND']) {
    const denied = loadHome({
      user: { role, allowed_pages: ['inbound'] },
      warehouseId: 1,
    });
    assert.equal(denied.data.canPrewarehouseCount, false, role);
    denied.openPrewarehouseCount();
    assert.equal(toasts[0].title, '当前账号没有该作业权限', role);
    assert.equal(navigations.length, 0, role);
  }

  const missingPages = loadHome({
    user: { role: 'RECEIVER' },
    warehouseId: 1,
  });
  assert.equal(missingPages.data.countPermissionLoading, true);
  assert.equal(missingPages.data.canPrewarehouseCount, false);
  missingPages.openPrewarehouseCount();
  assert.equal(toasts[0].title, '正在确认清点权限，请稍后');
  assert.equal(navigations.length, 0);
});

test('the stock entry checks inbound page grant and warehouse, with no count-role restriction', () => {
  for (const role of ['RECEIVER', 'OUTBOUND', 'VIEWER']) {
    const page = loadHome({
      user: { role, allowed_pages: ['inbound'] },
      warehouseId: 1,
    });
    assert.equal(page.data.canPrewarehouseStock, true, role);
    page.openPrewarehouseStock();
    assert.equal(navigations[0].url, '/pages/prewarehouse-stock/index', role);
  }

  const noPage = loadHome({
    user: { role: 'RECEIVER', allowed_pages: ['dashboard'] },
    warehouseId: 1,
  });
  assert.equal(noPage.data.canPrewarehouseStock, false);
  noPage.openPrewarehouseStock();
  assert.equal(toasts[0].title, '当前账号没有该作业权限');
  assert.equal(navigations.length, 0);

  const noWarehouse = loadHome({
    user: { role: 'VIEWER', allowed_pages: ['inbound'] },
    warehouseId: null,
  });
  assert.equal(noWarehouse.data.canPrewarehouseStock, false);
  noWarehouse.openPrewarehouseStock();
  assert.equal(toasts[0].title, '请先选择仓库');
  assert.equal(navigations.length, 0);
});

test('home confirms missing allowed_pages before revealing the cards and sends no page request early', async () => {
  for (const role of ['RECEIVER', 'ADMIN']) {
    let resolveAuth;
    const authGate = new Promise((resolve) => {
      resolveAuth = resolve;
    });
    const calls = [];
    const page = loadHome({
      user: {
        role,
        allowed_functions: ['shipyard_receive', 'shipyard_outbound'],
      },
      warehouseId: 1,
    }, (options) => {
      calls.push(options.path);
      if (options.path === '/auth/me') return authGate;
      if (options.path === '/warehouses/list') return { warehouses: [] };
      return {};
    });

    assert.equal(page.data.canPrewarehouseCount, false, `${role} before /auth/me`);
    assert.equal(page.data.canPrewarehouseStock, false, `${role} before /auth/me`);
    assert.equal(page.data.countPermissionLoading, true, `${role} loading`);
    page.openPrewarehouseCount();
    assert.equal(navigations.length, 0);
    assert.equal(toasts[toasts.length - 1].title, '正在确认清点权限，请稍后');
    assert.equal(calls.some((item) => item.includes('counting')), false);
    assert.equal(calls.some((item) => item.includes('in-stock')), false);

    resolveAuth({ allowed_pages: ['dashboard', 'inbound'] });
    await flush();
    assert.equal(page.data.countPermissionLoading, false);
    assert.equal(page.data.canPrewarehouseCount, true, `${role} count after /auth/me`);
    assert.equal(page.data.canPrewarehouseStock, true, `${role} stock after /auth/me`);
    page.openPrewarehouseCount();
    page.openPrewarehouseStock();
    assert.equal(navigations[0].url, '/pages/prewarehouse-count/index');
    assert.equal(navigations[1].url, '/pages/prewarehouse-stock/index');
    assert.equal(calls.some((item) => item.includes('counting')), false);
    assert.equal(calls.some((item) => item.includes('in-stock')), false);
  }
});

test('home hides counting after /auth/me lacks inbound and exposes retry after auth failure or 403', async () => {
  const denied = loadHome({
    user: { role: 'RECEIVER', allowed_functions: ['shipyard_receive'] },
    warehouseId: 1,
  }, (options) => {
    if (options.path === '/auth/me') return { allowed_pages: ['dashboard'] };
    return { warehouses: [] };
  });
  assert.equal(denied.data.canPrewarehouseCount, false);
  await flush();
  assert.equal(denied.data.canPrewarehouseCount, false);
  assert.equal(denied.data.canPrewarehouseStock, false);
  assert.equal(denied.data.countPermissionLoading, false);
  assert.equal(denied.data.countPermissionError, '');
  denied.openPrewarehouseCount();
  assert.equal(toasts[0].title, '当前账号没有该作业权限');
  assert.equal(navigations.length, 0);

  let phase = 'network';
  const retrying = loadHome({
    user: { role: 'RECEIVER', allowed_functions: ['shipyard_receive'] },
    warehouseId: 1,
  }, (options) => {
    if (options.path !== '/auth/me') return { warehouses: [] };
    if (phase === 'network') {
      const error = new Error('network');
      error.statusCode = 0;
      error.networkError = true;
      throw error;
    }
    if (phase === '403') {
      const error = new Error('forbidden');
      error.statusCode = 403;
      throw error;
    }
    return { allowed_pages: ['dashboard', 'inbound'] };
  });
  await flush();
  assert.equal(retrying.data.countPermissionRetryable, true);
  assert.equal(retrying.data.countPermissionError, '无法确认当前账号的作业权限，请重试');
  assert.equal(retrying.data.canPrewarehouseCount, false);
  assert.equal(retrying.data.canPrewarehouseStock, false);
  retrying.openPrewarehouseCount();
  assert.equal(toasts[toasts.length - 1].title, '当前账号没有该作业权限');
  assert.equal(navigations.length, 0);

  phase = '403';
  await retrying.retryPrewarehouseCountPermission();
  assert.equal(retrying.data.countPermissionRetryable, true);
  assert.equal(retrying.data.countPermissionError, '当前账号没有该作业权限');
  assert.equal(retrying.data.canPrewarehouseCount, false);

  phase = 'ok';
  await retrying.retryPrewarehouseCountPermission();
  assert.equal(retrying.data.countPermissionRetryable, false);
  assert.equal(retrying.data.countPermissionError, '');
  assert.equal(retrying.data.canPrewarehouseCount, true);
  assert.equal(retrying.data.canPrewarehouseStock, true);
  retrying.openPrewarehouseCount();
  assert.equal(navigations[0].url, '/pages/prewarehouse-count/index');
});

test('switching warehouse preserves the two-card permission state and opens the selected warehouse page', () => {
  const page = loadHome({
    user: { role: 'RECEIVER', allowed_pages: ['inbound'] },
    warehouseId: 11,
  });
  page.setData({
    warehouses: [
      { warehouse_id: 11, warehouse_name: '一号仓' },
      { warehouse_id: 22, warehouse_name: '二号仓' },
    ],
  });
  page.onWarehouseChange({ detail: { value: 1 } });
  assert.equal(page.data.warehouseId, '22');
  assert.equal(page.data.warehouseName, '二号仓');
  assert.equal(page.data.canPrewarehouseCount, true);
  assert.equal(page.data.canPrewarehouseStock, true);
  page.openPrewarehouseStock();
  assert.equal(navigations[0].url, '/pages/prewarehouse-stock/index');
});

test('the daily-needs entry reuses the confirmed outbound grant and warehouse guard', () => {
  const handler = (options) => {
    if (options.path === '/warehouses/list') return { warehouses: [] };
    if (options.path.startsWith('/shipyard/prewarehouse/outbound-orders')) {
      return { orders: [], total: 0, offset: 0, limit: 200 };
    }
    return {};
  };
  for (const role of ['VIEWER', 'OUTBOUND', 'SHIPYARD_MANAGER', 'ADMIN']) {
    const page = loadHome({
      user: { role, allowed_pages: ['shipyard-outbound'] },
      warehouseId: 11,
    }, handler);
    assert.equal(page.data.canPrewarehouseOutbound, true, role);
    page.openPrewarehouseDailyNeeds();
    assert.equal(navigations.at(-1).url, '/pages/prewarehouse-daily-needs/index', role);
  }

  const noPage = loadHome({
    user: { role: 'OUTBOUND', allowed_pages: ['dashboard'] },
    warehouseId: 11,
  }, handler);
  assert.equal(noPage.data.canPrewarehouseOutbound, false);
  noPage.openPrewarehouseDailyNeeds();
  assert.equal(toasts.at(-1).title, '当前账号没有该作业权限');
  assert.equal(navigations.length, 0);

  const noWarehouse = loadHome({
    user: { role: 'OUTBOUND', allowed_pages: ['shipyard-outbound'] },
    warehouseId: null,
  }, handler);
  assert.equal(noWarehouse.data.canPrewarehouseOutbound, false);
  noWarehouse.openPrewarehouseDailyNeeds();
  assert.equal(toasts.at(-1).title, '请先选择仓库');
  assert.equal(navigations.length, 0);

  const missingPages = loadHome({
    user: { role: 'OUTBOUND' },
    warehouseId: 11,
  }, async (options) => {
    if (options.path === '/auth/me') return { allowed_pages: ['dashboard'] };
    return handler(options);
  });
  assert.equal(missingPages.data.canPrewarehouseOutbound, false);
  missingPages.openPrewarehouseDailyNeeds();
  assert.equal(navigations.length, 0);
});

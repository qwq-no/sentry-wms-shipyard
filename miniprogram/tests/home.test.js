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

test('a receiver keeps canReceive for inbound permission but sees no legacy receive entry', () => {
  const page = loadHome({
    user: {
      role: 'RECEIVER',
      allowed_functions: ['shipyard_receive'],
    },
    warehouseId: 1,
  });
  assert.equal(page.data.canReceive, true);
  assert.equal(page.data.canOutbound, false);
  assert.equal(page.data.canInboundScan, true);
  assert.equal(page.data.canTicketStatus, true);
});

test('an outbound operator only sees the outbound task entry', () => {
  const page = loadHome({
    user: {
      role: 'OUTBOUND',
      allowed_functions: ['shipyard_outbound'],
    },
    warehouseId: 1,
  });
  assert.equal(page.data.canReceive, false);
  assert.equal(page.data.canOutbound, true);
  assert.equal(page.data.canInboundScan, false);
  assert.equal(page.data.canTicketStatus, true);
});

test('managers and admins can open both inbound scan and outbound entries', () => {
  for (const role of ['SHIPYARD_MANAGER', 'ADMIN']) {
    const page = loadHome({
      user: {
        role,
        allowed_functions: ['shipyard_receive', 'shipyard_outbound'],
      },
      warehouseId: 1,
    });
    assert.equal(page.data.canReceive, true, role);
    assert.equal(page.data.canOutbound, true, role);
    assert.equal(page.data.canInboundScan, true, role);
    assert.equal(page.data.canTicketStatus, true, role);
  }
});

test('a viewer only sees the read-only ticket status entry', () => {
  const page = loadHome({
    user: {
      role: 'VIEWER',
      allowed_functions: [],
    },
    warehouseId: 1,
  });
  assert.equal(page.data.canReceive, false);
  assert.equal(page.data.canOutbound, false);
  assert.equal(page.data.canInboundScan, false);
  assert.equal(page.data.canTicketStatus, true);
});

test('missing allowed_functions falls back to the user role', () => {
  const expectations = {
    RECEIVER: [true, false, true, true],
    OUTBOUND: [false, true, false, true],
    SHIPYARD_MANAGER: [true, true, true, true],
    ADMIN: [true, true, true, true],
    VIEWER: [false, false, false, true],
  };
  for (const [role, [canReceive, canOutbound, canInboundScan, canTicketStatus]] of Object.entries(expectations)) {
    const page = loadHome({
      user: { role },
      warehouseId: 1,
    });
    assert.equal(page.data.canReceive, canReceive, `${role} receive`);
    assert.equal(page.data.canOutbound, canOutbound, `${role} outbound`);
    assert.equal(page.data.canInboundScan, canInboundScan, `${role} inbound scan`);
    assert.equal(page.data.canTicketStatus, canTicketStatus, `${role} ticket status`);
  }
});

test('the home template gates each card and shows the fallback sentence', () => {
  const template = fs.readFileSync(
    path.join(__dirname, '..', 'pages/home/index.wxml'),
    'utf8',
  );
  assert.ok(template.includes('wx:if="{{canOutbound}}"'));
  assert.ok(template.includes('wx:if="{{canInboundScan}}"'));
  assert.ok(template.includes('wx:if="{{canTicketStatus}}"'));
  assert.ok(template.includes('wx:if="{{canPrewarehouseReceipt}}"'));
  assert.ok(template.includes('wx:if="{{canPrewarehouseStock}}"'));
  assert.ok(template.includes('wx:if="{{!canOutbound && !canInboundScan && !canTicketStatus && !canPrewarehouseReceipt && !canPrewarehouseStock}}"'));
  assert.ok(template.includes('前置仓在库状态'));
  assert.ok(template.includes('当前账号暂无现场作业权限，请联系主管分配权限。'));
  assert.equal(
    (template.match(/class="work-card /g) || []).length,
    5,
    '首页保留原有现场作业卡并新增前置仓在库状态卡',
  );
});

test('the prewarehouse receipt entry checks role, inbound page grant and warehouse', () => {
  for (const role of ['RECEIVER', 'SHIPYARD_MANAGER', 'ADMIN']) {
    const page = loadHome({
      user: { role, allowed_functions: ['shipyard_receive'], allowed_pages: ['inbound'] },
      warehouseId: 1,
    });
    assert.equal(page.data.canPrewarehouseReceipt, true, role);
    page.openPrewarehouseReceipt();
    assert.equal(navigations[0].url, '/pages/prewarehouse-receipt/index');
  }

  const noPage = loadHome({
    user: { role: 'RECEIVER', allowed_pages: ['dashboard'] },
    warehouseId: 1,
  });
  assert.equal(noPage.data.canPrewarehouseReceipt, false);
  noPage.openPrewarehouseReceipt();
  assert.equal(toasts[0].title, '当前账号没有该作业权限');
  assert.equal(navigations.length, 0);

  const noWarehouse = loadHome({
    user: { role: 'RECEIVER', allowed_pages: ['inbound'] },
    warehouseId: null,
  });
  assert.equal(noWarehouse.data.canPrewarehouseReceipt, false);
  noWarehouse.openPrewarehouseReceipt();
  assert.equal(toasts[0].title, '请先选择仓库');
  assert.equal(navigations.length, 0);

  const viewer = loadHome({
    user: { role: 'VIEWER', allowed_pages: ['inbound'] },
    warehouseId: 1,
  });
  assert.equal(viewer.data.canPrewarehouseReceipt, false);
  viewer.openPrewarehouseReceipt();
  assert.equal(navigations.length, 0);

  const outbound = loadHome({
    user: { role: 'OUTBOUND', allowed_pages: ['inbound'] },
    warehouseId: 1,
  });
  assert.equal(outbound.data.canPrewarehouseReceipt, false);
});

test('home keeps the prewarehouse entry hidden before and after /auth/me lacks the inbound grant', async () => {
  const page = loadHome({
    user: { role: 'RECEIVER', allowed_functions: ['shipyard_receive'] },
    warehouseId: 1,
  }, (options) => {
    if (options.path === '/auth/me') return { allowed_pages: ['dashboard'] };
    return { warehouses: [] };
  });
  assert.equal(page.data.canPrewarehouseReceipt, false);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(page.data.canPrewarehouseReceipt, false);
});

test('home shows the prewarehouse entry only after /auth/me confirms the inbound grant', async () => {
  for (const role of ['RECEIVER', 'ADMIN']) {
    let resolveAuth;
    const authGate = new Promise((resolve) => {
      resolveAuth = resolve;
    });
    const calls = [];
    const page = loadHome({
      user: role === 'RECEIVER'
        ? { role, allowed_functions: ['shipyard_receive'] }
        : { role },
      warehouseId: 1,
    }, (options) => {
      calls.push(options.path);
      if (options.path === '/auth/me') return authGate;
      if (options.path === '/warehouses/list') return { warehouses: [] };
      return {};
    });

    assert.equal(page.data.canPrewarehouseReceipt, false, `${role} before /auth/me`);
    if (role === 'RECEIVER') {
      assert.equal(page.data.canInboundScan, true, '旧入库扫描入口的既有判定保持不变');
    }
    page.openPrewarehouseReceipt();
    assert.equal(navigations.length, 0);
    assert.equal(toasts[toasts.length - 1].title, '当前账号没有该作业权限');
    assert.equal(calls.some((item) => item.includes('prewarehouse')), false);

    resolveAuth({ allowed_pages: ['dashboard', 'inbound'] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(page.data.canPrewarehouseReceipt, true, `${role} after /auth/me`);
    page.openPrewarehouseReceipt();
    assert.equal(navigations[0].url, '/pages/prewarehouse-receipt/index');
  }
});

test('the inbound scan entry requires the inbound page grant and a selected warehouse', () => {
  const denied = loadHome({
    user: {
      role: 'RECEIVER',
      allowed_functions: ['shipyard_receive'],
      allowed_pages: ['dashboard'],
    },
    warehouseId: 1,
  });
  assert.equal(denied.data.canInboundScan, false);

  const noWarehouse = loadHome({
    user: {
      role: 'RECEIVER',
      allowed_functions: ['shipyard_receive'],
      allowed_pages: ['inbound'],
    },
    warehouseId: null,
  });
  assert.equal(noWarehouse.data.canInboundScan, false);

  const allowed = loadHome({
    user: {
      role: 'RECEIVER',
      allowed_functions: ['shipyard_receive'],
      allowed_pages: ['inbound'],
    },
    warehouseId: 1,
  });
  assert.equal(allowed.data.canInboundScan, true);
  allowed.openInboundScan();
  assert.equal(navigations[0].url, '/pages/inbound-scan/index');
});

test('home loads the inbound page grant from /auth/me when the login session lacks it', async () => {
  const session = {
    user: {
      role: 'RECEIVER',
      allowed_functions: ['shipyard_receive'],
    },
    warehouseId: 1,
  };
  const page = loadHome(session, (options) => {
    if (options.path === '/auth/me') {
      return { allowed_pages: ['dashboard'] };
    }
    return { warehouses: [] };
  });
  assert.equal(page.data.canPrewarehouseReceipt, false);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(page.data.canInboundScan, false);
  assert.equal(page.data.canPrewarehouseReceipt, false);

  const allowed = loadHome({
    user: {
      role: 'RECEIVER',
      allowed_functions: ['shipyard_receive'],
    },
    warehouseId: 1,
  }, (options) => {
    if (options.path === '/auth/me') {
      return { allowed_pages: ['dashboard', 'inbound'] };
    }
    return { warehouses: [] };
  });
  assert.equal(allowed.data.canPrewarehouseReceipt, false);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(allowed.data.canInboundScan, true);
  assert.equal(allowed.data.canPrewarehouseReceipt, true);
  allowed.openInboundScan();
  assert.equal(navigations[0].url, '/pages/inbound-scan/index');
});

test('ticket status entry opens with the current warehouse and requires one', () => {
  const page = loadHome({
    user: {
      role: 'VIEWER',
      allowed_functions: [],
    },
    warehouseId: 7,
  });
  assert.equal(page.data.canTicketStatus, true);
  page.openTicketStatus();
  assert.equal(
    navigations[0].url,
    '/pages/ticket-status/index?warehouse_id=7',
  );

  const noWarehouse = loadHome({
    user: {
      role: 'VIEWER',
      allowed_functions: [],
    },
    warehouseId: null,
  });
  noWarehouse.openTicketStatus();
  assert.equal(toasts[0].title, '请先选择仓库');
  assert.equal(navigations.length, 0);
});

test('ticket status entry is hidden and blocked for roles without query access', () => {
  const page = loadHome({
    user: {
      role: 'AUDITOR',
      allowed_functions: [],
    },
    warehouseId: 1,
  });
  assert.equal(page.data.canTicketStatus, false);
  page.openTicketStatus();
  assert.equal(toasts[0].title, '当前账号没有该查询权限');
  assert.equal(navigations.length, 0);
});

test('switching warehouse updates the ticket status entry target', () => {
  const page = loadHome({
    user: {
      role: 'RECEIVER',
      allowed_functions: ['shipyard_receive'],
    },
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
  page.openTicketStatus();
  assert.equal(
    navigations[0].url,
    '/pages/ticket-status/index?warehouse_id=22',
  );
});

test('blocked task methods toast and never navigate', () => {
  const page = loadHome({
    user: {
      role: 'AUDITOR',
      allowed_functions: [],
    },
    warehouseId: 1,
  });
  page.openOutbound();
  page.openInboundScan();
  page.openTicketStatus();
  assert.deepEqual(
    toasts.map((item) => item.title),
    [
      '当前账号没有该作业权限',
      '当前账号没有该作业权限',
      '当前账号没有该查询权限',
    ],
  );
  assert.equal(navigations.length, 0);
});

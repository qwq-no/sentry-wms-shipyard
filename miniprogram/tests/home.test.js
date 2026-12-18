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

test('a receiver only sees the receiving task entry', () => {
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
});

test('managers and admins see both work entries', () => {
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
  }
});

test('a role without field functions sees neither work entry', () => {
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
});

test('missing allowed_functions falls back to the user role', () => {
  const expectations = {
    RECEIVER: [true, false, true],
    OUTBOUND: [false, true, false],
    SHIPYARD_MANAGER: [true, true, true],
    ADMIN: [true, true, true],
    VIEWER: [false, false, false],
  };
  for (const [role, [canReceive, canOutbound, canInboundScan]] of Object.entries(expectations)) {
    const page = loadHome({
      user: { role },
      warehouseId: 1,
    });
    assert.equal(page.data.canReceive, canReceive, `${role} receive`);
    assert.equal(page.data.canOutbound, canOutbound, `${role} outbound`);
    assert.equal(page.data.canInboundScan, canInboundScan, `${role} inbound scan`);
  }
});

test('the home template gates each card and shows the fallback sentence', () => {
  const template = fs.readFileSync(
    path.join(__dirname, '..', 'pages/home/index.wxml'),
    'utf8',
  );
  assert.ok(template.includes('wx:if="{{canReceive}}"'));
  assert.ok(template.includes('wx:if="{{canOutbound}}"'));
  assert.ok(template.includes('wx:if="{{canInboundScan}}"'));
  assert.ok(template.includes('wx:if="{{!canReceive && !canOutbound && !canInboundScan}}"'));
  assert.ok(template.includes('当前账号暂无现场作业权限，请联系主管分配权限。'));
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
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(page.data.canInboundScan, false);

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
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(allowed.data.canInboundScan, true);
  allowed.openInboundScan();
  assert.equal(navigations[0].url, '/pages/inbound-scan/index');
});

test('blocked task methods toast and never navigate', () => {
  const page = loadHome({
    user: {
      role: 'VIEWER',
      allowed_functions: [],
    },
    warehouseId: 1,
  });
  page.openReceive();
  page.openOutbound();
  page.openInboundScan();
  assert.deepEqual(
    toasts.map((item) => item.title),
    ['当前账号没有该作业权限', '当前账号没有该作业权限', '当前账号没有该作业权限'],
  );
  assert.equal(navigations.length, 0);
});

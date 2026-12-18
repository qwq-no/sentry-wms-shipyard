const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  installMemoryStorage,
  installMock,
  instantiate,
  loadPage,
} = require('./page-harness');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function ticket(overrides = {}) {
  return {
    ticket_id: 'ticket-1',
    ticket_no: 'T-1',
    item_name: '船用支架',
    item_spec: 'A',
    status: 'EXPECTED',
    declared_quantity: '4.000',
    received_quantity: '0.000',
    expected_pallet_count: 2,
    pallet_count: 0,
    location_path_snapshot: 'A 区 / A1',
    ...overrides,
  };
}

function manifestPayload(tickets = [ticket()]) {
  return {
    manifest: {
      manifest_id: 'manifest-1',
      manifest_no: 'IN-1',
      source_file_name: 'IN-1.xlsx',
      status: 'CONFIRMED',
    },
    tickets,
  };
}

function setupWx(overrides = {}) {
  const navigations = [];
  const backs = [];
  const toasts = [];
  const modals = [];
  global.wx = {
    navigateTo: (options) => navigations.push(options),
    navigateBack: (options) => backs.push(options),
    showToast: (options) => toasts.push(options),
    showModal: (options) => modals.push(options),
    stopPullDownRefresh: () => {},
    pageScrollTo: () => {},
    ...overrides,
  };
  installMemoryStorage(global.wx);
  return {
    navigations, backs, toasts, modals,
  };
}

function installSession() {
  const session = { user: { username: 'receiver' }, warehouseId: 1 };
  installMock('utils/session.js', { requireSession: () => session });
  return session;
}

function installRequest(handler) {
  const calls = [];
  installMock('utils/request.js', {
    request: async (options) => {
      calls.push(options);
      return handler(options, calls);
    },
    upload: async () => ({}),
  });
  return calls;
}

test('manifest list navigates to ticket tasks with manifest_id', () => {
  installSession();
  installRequest(async () => ({ manifests: [] }));
  const { navigations, toasts } = setupWx();
  const page = instantiate(loadPage('pages/receive/index.js'));

  page.onManifestTap({ currentTarget: { dataset: { id: 'manifest-1' } } });

  assert.equal(navigations.length, 1);
  assert.equal(
    navigations[0].url,
    '/pages/receive-tasks/index?manifest_id=manifest-1',
  );
  assert.equal(toasts.length, 0);
});

test('manifest list blocks navigation without a manifest id', () => {
  installSession();
  installRequest(async () => ({ manifests: [] }));
  const { navigations, toasts } = setupWx();
  const page = instantiate(loadPage('pages/receive/index.js'));

  page.onManifestTap({ currentTarget: { dataset: {} } });

  assert.equal(navigations.length, 0);
  assert.match(toasts[0].title, /清单参数缺失/);
});

test('manifest list refreshes once on first show and again when returning', async () => {
  installSession();
  const calls = installRequest(async (options) => {
    if (options.path.includes('/summary')) {
      return {
        pending_ticket_count: 1,
        pending_quantity: '4',
        partial_line_count: 0,
        overdue_ticket_count: 0,
      };
    }
    return { manifests: [] };
  });
  setupWx();
  const page = instantiate(loadPage('pages/receive/index.js'));

  page.onLoad();
  await flush();
  const afterLoad = calls.length;
  assert.equal(afterLoad, 2);

  page.onShow();
  await flush();
  assert.equal(calls.length, afterLoad);

  page.onShow();
  await flush();
  assert.equal(calls.length, afterLoad + 2);
});

test('ticket tasks requires a manifest id and returns with a local hint', () => {
  installSession();
  const calls = installRequest(async () => manifestPayload());
  const { backs, toasts } = setupWx();
  const page = instantiate(loadPage('pages/receive-tasks/index.js'));

  page.onLoad({});

  assert.equal(calls.length, 0);
  assert.equal(page.data.selectedManifest, null);
  assert.match(toasts[0].title, /缺少清单参数/);
  assert.equal(backs.length, 1);
});

test('ticket tasks shows the manifest tickets after loading', async () => {
  installSession();
  installRequest(async () => manifestPayload());
  setupWx();
  const page = instantiate(loadPage('pages/receive-tasks/index.js'));

  await page.openManifest('manifest-1');

  assert.equal(page.data.loading, false);
  assert.equal(page.data.busy, false);
  assert.equal(page.data.error, '');
  assert.equal(page.data.selectedManifest.tickets.length, 1);
  assert.equal(page.data.selectedManifest.tickets[0].ticket_no, 'T-1');
});

test('ticket tasks returns to the manifest list when the manifest is missing or forbidden', async () => {
  for (const [statusCode, expected] of [[404, /清单不存在/], [403, /没有权限/]]) {
    installSession();
    installRequest(async () => {
      const error = new Error('manifest failed');
      error.statusCode = statusCode;
      throw error;
    });
    const { backs, toasts } = setupWx();
    const page = instantiate(loadPage('pages/receive-tasks/index.js'));

    await page.openManifest('manifest-1');

    assert.equal(page.data.selectedManifest, null);
    assert.match(toasts.at(-1).title, expected);
    assert.equal(backs.length, 1, String(statusCode));
  }
});

test('ticket tasks keeps an inline error with retry for other load failures', async () => {
  installSession();
  installRequest(async () => {
    const error = new Error('服务暂不可用，请稍后重试');
    error.statusCode = 503;
    throw error;
  });
  const { backs, toasts } = setupWx();
  const page = instantiate(loadPage('pages/receive-tasks/index.js'));

  await page.openManifest('manifest-1');

  assert.equal(backs.length, 0);
  assert.equal(page.data.error, '服务暂不可用，请稍后重试');
  assert.match(toasts[0].title, /服务暂不可用/);
});

test('ticket tasks refreshes the manifest detail when returning from work', async () => {
  installSession();
  const calls = installRequest(async () => manifestPayload());
  setupWx();
  const page = instantiate(loadPage('pages/receive-tasks/index.js'));
  page.data.session = { user: { username: 'receiver' }, warehouseId: 1 };
  page.data.manifestId = 'manifest-1';
  page.draftScope = 'receipt:receiver:1';

  page.onShow();
  await flush();
  assert.equal(calls.length, 0);
  assert.equal(page.hasShown, true);

  page.onShow();
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(page.data.selectedManifest.tickets[0].ticket_id, 'ticket-1');
});

test('ticket cards navigate to the receiving workbench with manifest and ticket ids', () => {
  installSession();
  installRequest(async () => manifestPayload());
  const { navigations } = setupWx();
  const page = instantiate(loadPage('pages/receive-tasks/index.js'));
  page.data.manifestId = 'manifest-1';
  page.data.selectedManifest = {
    manifest: { manifest_id: 'manifest-1' },
    tickets: [ticket()],
  };

  page.onTicketTap({ currentTarget: { dataset: { id: 'ticket-1' } } });

  assert.equal(navigations.length, 1);
  assert.equal(
    navigations[0].url,
    '/pages/receive-work/index?manifest_id=manifest-1&ticket_id=ticket-1',
  );
});

test('ticket tasks refuses to open a ticket that cannot be received', () => {
  installSession();
  installRequest(async () => manifestPayload());
  const { navigations, toasts } = setupWx();
  const page = instantiate(loadPage('pages/receive-tasks/index.js'));
  page.data.manifestId = 'manifest-1';
  page.data.selectedManifest = {
    manifest: { manifest_id: 'manifest-1' },
    tickets: [ticket({ status: 'CLOSED' })],
  };

  page.startTicket({ currentTarget: { dataset: { id: 'ticket-1' } } });

  assert.equal(navigations.length, 0);
  assert.match(toasts[0].title, /不能收货/);
});

test('shortage action inside a ticket card does not navigate to the workbench', () => {
  installSession();
  installRequest(async () => manifestPayload());
  const { navigations, toasts } = setupWx();
  const page = instantiate(loadPage('pages/receive-tasks/index.js'));
  page.data.manifestId = 'manifest-1';
  page.data.selectedManifest = {
    manifest: { manifest_id: 'manifest-1' },
    tickets: [ticket({ shortage_status: 'PENDING_REPORT', short_quantity: '1.000' })],
  };

  page.openShortage({ currentTarget: { dataset: { id: 'ticket-1' } } });

  assert.equal(page.data.shortageVisible, true);
  assert.equal(navigations.length, 0);
  assert.equal(toasts.length, 0);
});

test('receiving workbench requires manifest and ticket ids', () => {
  installSession();
  const calls = installRequest(async () => manifestPayload());
  const { backs, toasts } = setupWx();
  const page = instantiate(loadPage('pages/receive-work/index.js'));

  page.onLoad({ manifest_id: 'manifest-1' });

  assert.equal(calls.length, 0);
  assert.equal(page.data.selectedTicket, null);
  assert.match(toasts[0].title, /缺少清单或票货参数/);
  assert.equal(backs.length, 1);
});

test('receiving workbench returns to ticket tasks when the ticket is missing or forbidden', async () => {
  for (const [statusCode, expected] of [[404, /票货不存在/], [403, /没有权限/]]) {
    installSession();
    installRequest(async () => {
      const error = new Error('ticket failed');
      error.statusCode = statusCode;
      throw error;
    });
    const { backs, toasts } = setupWx();
    const page = instantiate(loadPage('pages/receive-work/index.js'));

    await page.loadTicket('manifest-1', 'ticket-1');

    assert.equal(page.data.selectedTicket, null);
    assert.match(toasts.at(-1).title, expected);
    assert.equal(backs.length, 1, String(statusCode));
  }
});

test('receiving workbench returns when the ticket is absent from the manifest', async () => {
  installSession();
  installRequest(async () => manifestPayload([]));
  const { backs, toasts } = setupWx();
  const page = instantiate(loadPage('pages/receive-work/index.js'));

  await page.loadTicket('manifest-1', 'ticket-1');

  assert.equal(page.data.selectedTicket, null);
  assert.match(toasts.at(-1).title, /票货不存在/);
  assert.equal(backs.length, 1);
});

test('receiving workbench clears a draft that belongs to another ticket', () => {
  installSession();
  installRequest(async () => manifestPayload());
  setupWx();
  const workflow = require('../utils/workflow');
  const page = instantiate(loadPage('pages/receive-work/index.js'));
  page.data.session = { user: { username: 'receiver' }, warehouseId: 1 };
  page.data.manifestId = 'manifest-1';
  page.draftScope = 'receipt:receiver:1';
  page.data.scans = [{ suffix: '9-9' }];
  page.data.selectedTicket = ticket({ ticket_id: 'old-ticket' });
  page.persistDraft();
  workflow.getOrCreateSubmissionKey(
    'receipt-submit:receiver:ticket-1',
    'receipt',
  );

  page.applyTicket(ticket());

  assert.equal(workflow.readDraft('receipt:receiver:1'), null);
  assert.equal(
    workflow.hasSubmissionKey('receipt-submit:receiver:ticket-1'),
    false,
  );
  assert.equal(page.data.selectedTicket.ticket_id, 'ticket-1');
  assert.deepEqual(page.data.scans, []);
});

test('receiving workbench restores the matching draft on entry', () => {
  installSession();
  installRequest(async () => manifestPayload());
  setupWx();
  const workflow = require('../utils/workflow');
  const page = instantiate(loadPage('pages/receive-work/index.js'));
  page.data.session = { user: { username: 'receiver' }, warehouseId: 1 };
  page.data.manifestId = 'manifest-1';
  page.draftScope = 'receipt:receiver:1';
  workflow.writeDraft('receipt:receiver:1', {
    manifest_id: 'manifest-1',
    ticket_id: 'ticket-1',
    scans: [{ suffix: '1-1' }],
    quantity: '2',
    difference_reason: '少 2 件',
    submit_uncertain: true,
  });
  workflow.getOrCreateSubmissionKey(
    'receipt-submit:receiver:ticket-1',
    'receipt',
  );

  page.applyTicket(ticket());

  assert.equal(page.data.scans.length, 1);
  assert.equal(page.data.quantity, '2');
  assert.equal(page.data.differenceReason, '少 2 件');
  assert.equal(page.data.submitUncertain, true);
  assert.equal(
    workflow.hasSubmissionKey('receipt-submit:receiver:ticket-1'),
    true,
  );
});

test('the three receiving pages have distinct titles and no stacked old sections', () => {
  const root = path.resolve(__dirname, '..');
  const titles = [
    ['pages/receive', '到货清单'],
    ['pages/receive-tasks', '票货任务'],
    ['pages/receive-work', '正在收货'],
  ];
  for (const [page, expected] of titles) {
    const config = JSON.parse(
      fs.readFileSync(path.join(root, `${page}/index.json`), 'utf8'),
    );
    assert.equal(config.navigationBarTitleText, expected);
  }

  const listWxml = fs.readFileSync(
    path.join(root, 'pages/receive/index.wxml'),
    'utf8',
  );
  assert.equal(listWxml.includes('ticket-workbench'), false);
  assert.equal(listWxml.includes('票货任务 · '), false);
  assert.equal(listWxml.includes('正在收货 · '), false);
  assert.ok(listWxml.includes('wx:for="{{visibleManifests}}"'));

  const tasksWxml = fs.readFileSync(
    path.join(root, 'pages/receive-tasks/index.wxml'),
    'utf8',
  );
  assert.ok(tasksWxml.includes('catchtap="startTicket"'));
  assert.ok(tasksWxml.includes('catchtap="openShortage"'));
  assert.ok(tasksWxml.includes('继续补收货'));
});

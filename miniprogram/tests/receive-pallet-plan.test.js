const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  installMemoryStorage,
  installMock,
  instantiate,
  loadPage,
} = require('./page-harness');

function installSession() {
  const session = { user: { username: 'receiver' }, warehouseId: 1 };
  installMock('utils/session.js', { requireSession: () => session });
  return session;
}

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
    expected_tag_suffixes: ['1-1', '1-2'],
    pallet_count: 0,
    location_path_snapshot: 'A 区 / A1',
    ...overrides,
  };
}

function makeReceivingPage(postError) {
  const session = installSession();
  const requests = [];
  const modals = [];
  const toasts = [];
  installMock('utils/request.js', {
    request: async (options) => {
      requests.push(options);
      if (options.method === 'POST') throw postError;
      return { manifests: [], tickets: [] };
    },
    upload: async () => ({}),
  });
  global.wx = {
    showToast: (options) => toasts.push(options),
    showModal: (options) => modals.push(options),
    navigateBack: () => {},
  };
  installMemoryStorage(global.wx);

  const page = instantiate(loadPage('pages/receive-work/index.js'));
  page.data.session = session;
  page.data.warehouseId = 1;
  page.data.manifestId = 'manifest-1';
  page.draftScope = 'receipt:receiver:1';
  page.data.selectedTicket = ticket();
  page.data.scans = [
    {
      suffix: '1-1',
      recognition: { recognition_id: 'recognition-1' },
      photo: { photo_id: 'photo-1' },
    },
    {
      suffix: '1-3',
      recognition: { recognition_id: 'recognition-3' },
      photo: { photo_id: 'photo-3' },
    },
  ];
  page.data.quantity = '4';
  page.data.differenceReason = '';
  return {
    page, requests, modals, toasts,
  };
}

test('receiving manifest keeps the planned suffixes for the workbench', async () => {
  const session = installSession();
  installMock('utils/request.js', {
    request: async () => ({
      manifest: { manifest_id: 'manifest-1', manifest_no: 'IN-1' },
      tickets: [ticket()],
    }),
    upload: async () => ({}),
  });
  global.wx = {
    showToast: () => {},
    showModal: () => {},
    pageScrollTo: () => {},
  };
  installMemoryStorage(global.wx);

  const page = instantiate(loadPage('pages/receive-tasks/index.js'));
  page.data.session = session;
  page.data.warehouseId = 1;
  page.data.manifestId = 'manifest-1';
  page.draftScope = 'receipt:receiver:1';

  await page.openManifest('manifest-1');
  const manifestTicket = page.data.selectedManifest.tickets[0];
  assert.deepEqual(manifestTicket.expected_tag_suffixes, ['1-1', '1-2']);
  assert.equal(manifestTicket.expected_suffix_text, '1-1、1-2');
  assert.equal(
    manifestTicket.pallet_progress_text,
    '0 / 2 托 · 预计后缀 1-1、1-2',
  );

  const work = instantiate(loadPage('pages/receive-work/index.js'));
  work.data.session = session;
  work.data.warehouseId = 1;
  work.data.manifestId = 'manifest-1';
  work.data.ticketId = 'ticket-1';
  work.draftScope = 'receipt:receiver:1';
  await work.loadTicket('manifest-1', 'ticket-1');
  assert.equal(work.data.selectedTicket.expected_suffix_text, '1-1、1-2');
  assert.equal(work.data.palletProgressText, '0 / 2 托 · 预计后缀 1-1、1-2');
});

test('receiving manifest marks an empty suffix plan without inventing suffixes', async () => {
  const session = installSession();
  installMock('utils/request.js', {
    request: async () => ({
      manifest: { manifest_id: 'manifest-1', manifest_no: 'IN-1' },
      tickets: [ticket({ expected_tag_suffixes: [] })],
    }),
    upload: async () => ({}),
  });
  global.wx = { showToast: () => {}, showModal: () => {} };
  installMemoryStorage(global.wx);

  const page = instantiate(loadPage('pages/receive-tasks/index.js'));
  page.data.session = session;

  await page.openManifest('manifest-1');
  const manifestTicket = page.data.selectedManifest.tickets[0];
  assert.deepEqual(manifestTicket.expected_tag_suffixes, []);
  assert.equal(manifestTicket.expected_suffix_text, '未配置');
  assert.equal(manifestTicket.pallet_progress_text, '0 / 2 托');
});

test('receiving explains a suffix outside the ticket pallet plan', () => {
  installSession();
  installMock('utils/request.js', {
    request: async () => ({}),
    upload: async () => ({}),
  });
  const modals = [];
  global.wx = { showModal: (options) => modals.push(options) };

  const page = instantiate(loadPage('pages/receive-work/index.js'));
  page.showLabelError([{
    field: 'tag_suffix',
    reason: 'NOT_IN_PALLET_PLAN',
    expected: ['1-1', '1-2'],
    actual: '1-3',
  }]);

  assert.equal(modals.length, 1);
  assert.match(
    modals[0].content,
    /托盘后缀 1-3 不在本票预计清单内（预计 1-1、1-2）/,
  );
  assert.ok(!modals[0].content.includes('[object'));
});

test('receiving confirmation shows missing and unexpected suffixes from the error', async () => {
  const error = new Error('整票数量已到齐，但托盘后缀与预计清单不一致');
  error.statusCode = 422;
  error.response = {
    statusCode: 422,
    data: {
      error: 'pallet_validation_failed',
      message: error.message,
      missing_tag_suffixes: ['1-2'],
      unexpected_tag_suffixes: ['1-3'],
    },
  };
  const { page, modals } = makeReceivingPage(error);
  const workflow = require('../utils/workflow');

  await page.confirmReceipt();

  assert.equal(modals.length, 1);
  assert.equal(modals[0].title, '托盘与预计清单不一致');
  assert.match(modals[0].content, /整票数量已到齐，但托盘后缀与预计清单不一致/);
  assert.match(modals[0].content, /缺少预计后缀：1-2/);
  assert.match(modals[0].content, /清单外后缀：1-3/);
  assert.equal(page.data.scans.length, 2);
  assert.equal(
    workflow.hasSubmissionKey('receipt-submit:receiver:ticket-1'),
    false,
  );
});

test('receiving confirmation keeps the original message when suffix details are absent', async () => {
  const error = new Error('收货校验失败');
  error.statusCode = 422;
  error.response = {
    statusCode: 422,
    data: {
      error: 'pallet_validation_failed',
      message: '收货校验失败',
      missing_tag_suffixes: [],
      unexpected_tag_suffixes: [],
    },
  };
  const { page, modals, toasts } = makeReceivingPage(error);

  await page.confirmReceipt();

  assert.equal(modals.length, 0);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].title, '收货校验失败');
});

test('receive workbench renders the planned suffix field and wraps long lists', () => {
  const wxml = fs.readFileSync(
    path.resolve(__dirname, '../pages/receive-work/index.wxml'),
    'utf8',
  );
  const wxss = fs.readFileSync(
    path.resolve(__dirname, '../pages/receive-work/index.wxss'),
    'utf8',
  );

  assert.ok(wxml.includes('<view class="label">预计后缀</view>'));
  assert.ok(wxml.includes('selectedTicket.expected_suffix_text'));
  assert.match(
    wxss,
    /\.plan-suffix-value\s*\{[^}]*word-break:\s*break-all;/s,
  );
  assert.match(wxss, /\.next-suffix\s*\{[^}]*word-break:\s*break-all;/s);
});

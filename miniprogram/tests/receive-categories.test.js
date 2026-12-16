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

function manifest(id, status, createdAt, overrides = {}) {
  return {
    manifest_id: id,
    manifest_no: `IN-${id}`,
    source_file_name: `${id}.xlsx`,
    status,
    line_count: 1,
    created_at: createdAt,
    ...overrides,
  };
}

function fullManifestSet() {
  return [
    manifest('confirmed-1', 'CONFIRMED', '2026-12-16T08:00:00Z'),
    manifest('partial-1', 'PARTIAL', '2026-12-16T09:00:00Z'),
    manifest('parsed-1', 'PARSED', '2026-12-16T10:00:00Z'),
    manifest('closed-1', 'CLOSED', '2026-12-16T11:00:00Z'),
    manifest('void-1', 'VOID', '2026-12-16T12:00:00Z'),
  ];
}

function makePage(handler) {
  const session = {
    user: { username: 'receiver' },
    warehouseId: 1,
  };
  installMock('utils/session.js', { requireSession: () => session });
  installMock('utils/request.js', {
    request: async (options) => handler(options),
    upload: async () => ({}),
  });
  global.wx = {
    showToast: () => {},
    showModal: () => {},
    stopPullDownRefresh: () => {},
  };
  installMemoryStorage(global.wx);
  const page = instantiate(loadPage('pages/receive/index.js'));
  page.data.session = session;
  page.data.warehouseId = 1;
  page.draftScope = 'receipt:receiver:1';
  return page;
}

function tapCategory(page, category) {
  page.onCategoryTap({ currentTarget: { dataset: { category } } });
}

test('default category shows only CONFIRMED while manifests keeps the full list', async () => {
  const page = makePage(async () => ({ manifests: fullManifestSet() }));

  assert.equal(page.data.category, 'confirmed');
  await page.loadManifests();

  assert.equal(page.data.manifests.length, 5);
  assert.deepEqual(
    page.data.manifests.map((item) => item.status),
    ['CONFIRMED', 'PARTIAL', 'PARSED', 'CLOSED', 'VOID'],
  );
  assert.deepEqual(
    page.data.visibleManifests.map((item) => item.status),
    ['CONFIRMED'],
  );
});

test('each category only shows its own manifest status', async () => {
  const page = makePage(async () => ({ manifests: fullManifestSet() }));
  await page.loadManifests();

  const cases = [
    ['confirmed', 'CONFIRMED'],
    ['partial', 'PARTIAL'],
    ['parsed', 'PARSED'],
    ['closed', 'CLOSED'],
    ['void', 'VOID'],
  ];
  for (const [category, status] of cases) {
    tapCategory(page, category);
    assert.equal(page.data.category, category);
    assert.equal(page.data.visibleManifests.length, 1);
    assert.equal(page.data.visibleManifests[0].status, status);
  }
  assert.equal(page.data.visibleManifests[0].status_label, '已作废');
});

test('visible manifests sort deterministically by time then manifest_id', async () => {
  const rows = [
    manifest('closed-b', 'CLOSED', '2026-12-16T10:00:00.000Z'),
    manifest('closed-a', 'CLOSED', '2026-12-16T10:00:00Z'),
    manifest('closed-c', 'CLOSED', '2026-12-16T12:00:00Z'),
    manifest('closed-m', 'CLOSED', null),
    manifest('closed-z', 'CLOSED', 'not-a-date'),
  ];
  const page = makePage(async () => ({ manifests: rows.map((item) => ({ ...item })) }));
  page.data.category = 'closed';

  await page.loadManifests();

  const expected = ['closed-c', 'closed-a', 'closed-b', 'closed-m', 'closed-z'];
  assert.deepEqual(
    page.data.visibleManifests.map((item) => item.manifest_id),
    expected,
  );
  assert.deepEqual(
    page.data.manifests.map((item) => item.manifest_id),
    rows.map((item) => item.manifest_id),
  );

  await page.loadManifests();
  assert.deepEqual(
    page.data.visibleManifests.map((item) => item.manifest_id),
    expected,
  );
});

test('switching category keeps the selected manifest and receipt draft', async () => {
  const page = makePage(async () => ({ manifests: fullManifestSet() }));
  await page.loadManifests();
  const selectedManifest = { manifest: { manifest_id: 'confirmed-1' }, tickets: [] };
  page.data.selectedManifestId = 'confirmed-1';
  page.data.selectedManifest = selectedManifest;
  page.data.selectedTicket = { ticket_id: 'ticket-1' };
  page.data.scans = [{ suffix: '1-1' }];
  page.data.quantity = '2';
  page.data.differenceReason = '少 2 件';

  tapCategory(page, 'closed');

  assert.equal(page.data.category, 'closed');
  assert.equal(page.data.visibleManifests[0].manifest_id, 'closed-1');
  assert.equal(page.data.selectedManifestId, 'confirmed-1');
  assert.equal(page.data.selectedManifest, selectedManifest);
  assert.deepEqual(page.data.selectedTicket, { ticket_id: 'ticket-1' });
  assert.deepEqual(page.data.scans, [{ suffix: '1-1' }]);
  assert.equal(page.data.quantity, '2');
  assert.equal(page.data.differenceReason, '少 2 件');
});

test('receive WXML renders five category tabs and the filtered list', () => {
  const wxml = fs.readFileSync(
    path.resolve(__dirname, '../pages/receive/index.wxml'),
    'utf8',
  );

  assert.ok(wxml.includes('<view class="section-title">到货清单</view>'));
  assert.ok(!wxml.includes('<view class="section-title">待收货清单</view>'));
  assert.ok(wxml.includes('wx:for="{{visibleManifests}}"'));
  assert.ok(!wxml.includes('data-category="all"'));
  assert.ok(!wxml.includes('>全部</view>'));

  const labels = ['待收货', '部分到货', '待确认', '已到齐', '已作废'];
  let cursor = 0;
  for (const label of labels) {
    const position = wxml.indexOf(`>${label}</view>`, cursor);
    assert.ok(position >= cursor, `missing or out-of-order tab: ${label}`);
    cursor = position + 1;
  }
});

test('reloading manifests keeps the selected category and reapplies its filter', async () => {
  let rows = fullManifestSet();
  const page = makePage(async () => ({ manifests: rows.map((item) => ({ ...item })) }));
  await page.loadManifests();
  tapCategory(page, 'partial');

  rows = [
    manifest('partial-old', 'PARTIAL', '2026-12-16T08:00:00Z'),
    manifest('partial-new', 'PARTIAL', '2026-12-16T13:00:00Z'),
    manifest('closed-2', 'CLOSED', '2026-12-16T14:00:00Z'),
  ];
  await page.loadManifests();

  assert.equal(page.data.category, 'partial');
  assert.deepEqual(
    page.data.visibleManifests.map((item) => item.manifest_id),
    ['partial-new', 'partial-old'],
  );
  assert.deepEqual(
    page.data.manifests.map((item) => item.manifest_id),
    ['partial-old', 'partial-new', 'closed-2'],
  );
});

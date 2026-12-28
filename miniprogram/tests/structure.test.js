const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const app = JSON.parse(fs.readFileSync(path.join(root, 'app.json'), 'utf8'));

function listFiles(directory) {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(full));
    else files.push(full);
  }
  return files;
}

test('every declared mini-program page has its four source files', () => {
  for (const page of app.pages) {
    for (const extension of ['js', 'json', 'wxml', 'wxss']) {
      const filePath = path.join(root, `${page}.${extension}`);
      assert.equal(
        fs.existsSync(filePath),
        true,
        `${page}.${extension}`,
      );
      if (extension === 'json') {
        assert.doesNotThrow(() => JSON.parse(fs.readFileSync(filePath, 'utf8')));
      }
    }
  }
});

test('only login, home, counting, stock and outbound pages and helpers remain', () => {
  assert.deepEqual(app.pages, [
    'pages/login/index',
    'pages/home/index',
    'pages/prewarehouse-count/index',
    'pages/prewarehouse-stock/index',
    'pages/prewarehouse-outbound/index',
    'pages/prewarehouse-outbound-logistics/index',
    'pages/prewarehouse-daily-needs/index',
  ]);
  assert.deepEqual(
    fs.readdirSync(path.join(root, 'pages')).sort(),
    [
      'home',
      'login',
      'prewarehouse-count',
      'prewarehouse-daily-needs',
      'prewarehouse-outbound',
      'prewarehouse-outbound-logistics',
      'prewarehouse-stock',
    ],
  );
  assert.deepEqual(
    fs.readdirSync(path.join(root, 'utils')).sort(),
    [
      'home-daily-needs-summary.js',
      'home-outbound-counts.js',
      'prewarehouse-count.js',
      'prewarehouse-daily-needs.js',
      'prewarehouse-outbound-logistics.js',
      'prewarehouse-outbound.js',
      'prewarehouse-stock.js',
      'quantity.js',
      'request.js',
      'session.js',
      'time.js',
    ],
  );
});

test('retired pages, helpers, dedicated tests and old E2E artifacts are removed', () => {
  const removed = [
    'pages/inbound-scan',
    'pages/inbound-scan-work',
    'pages/ticket-status',
    'pages/outbound',
    'pages/prewarehouse-receipt',
    'utils/inbound-scan.js',
    'utils/ticket-status.js',
    'utils/prewarehouse-receipt.js',
    'utils/workflow.js',
    'utils/payload.js',
    'utils/pallet.js',
    'utils/idempotency.js',
    'tests/inbound-scan.test.js',
    'tests/outbound-exception.test.js',
    'tests/outbound-handover.test.js',
    'tests/page-flows.test.js',
    'tests/pallet.test.js',
    'tests/payload.test.js',
    'tests/prewarehouse-receipt.test.js',
    'tests/ticket-status.test.js',
    'tests/workflow.test.js',
    'e2e/prewarehouse-receipt.js',
    'e2e/run.js',
    'e2e/videos.js',
    'e2e/record.ps1',
    'e2e/fixtures',
    'e2e/lib/prewarehouse-fixture.js',
    'e2e/lib/inbound-fixture.js',
    'e2e/lib/stock-tickets.js',
  ];
  for (const relativePath of removed) {
    assert.equal(
      fs.existsSync(path.join(root, relativePath)),
      false,
      `${relativePath} is removed`,
    );
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.scripts), ['test']);
});

test('active UI code references no retired page, helper or old shipyard endpoint', () => {
  const activeFiles = [
    ...listFiles(path.join(root, 'pages')).filter((file) => /\.(?:js|json|wxml|wxss)$/.test(file)),
    ...listFiles(path.join(root, 'utils')).filter((file) => file.endsWith('.js')),
  ];
  const forbidden = [
    'wx.scanCode',
    '/pages/inbound-scan',
    '/pages/inbound-scan-work',
    '/pages/ticket-status',
    '/pages/outbound',
    '/pages/prewarehouse-receipt',
    'utils/inbound-scan',
    'utils/ticket-status',
    'utils/prewarehouse-receipt',
    'utils/workflow',
    'utils/payload',
    'utils/pallet',
    'utils/idempotency',
    '/shipyard/inbound/',
    '/shipyard/outbound/',
    '/shipyard/prewarehouse/pallet-groups',
    '/shipyard/prewarehouse/receipts',
    '/shipyard/prewarehouse/counting',
  ];
  for (const file of activeFiles) {
    const source = fs.readFileSync(file, 'utf8');
    const relativePath = path.relative(root, file).replaceAll('\\', '/');
    for (const marker of forbidden) {
      assert.equal(source.includes(marker), false, `${relativePath} contains ${marker}`);
    }
  }

  const harness = fs.readFileSync(path.join(root, 'e2e', 'lib', 'harness.js'), 'utf8');
  for (const marker of [
    "'inbound-scan'",
    "'ticket-status'",
    "'outbound'",
    "'prewarehouse-receipt'",
    '.scan-card',
    '.status-card',
    '.outbound-card',
    '.prewarehouse-card',
  ]) {
    assert.equal(harness.includes(marker), false, `harness contains ${marker}`);
  }
  assert.ok(harness.includes("'prewarehouse-count'"));
  assert.ok(harness.includes("'prewarehouse-stock'"));
});

test('home exposes the prewarehouse work cards including whole-order logistics', () => {
  const template = fs.readFileSync(
    path.join(root, 'pages/home/index.wxml'),
    'utf8',
  );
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
    '前置仓现场清点',
    '前置仓在库状态',
    '前置仓出库',
    '整单出库物流',
    '日需表',
    'PREWAREHOUSE · DRAWING COUNTING',
    'wx:elif="{{canPrewarehouseCount}}"',
    'wx:if="{{canPrewarehouseStock}}"',
    'wx:if="{{canPrewarehouseOutbound}}"',
    'PREWAREHOUSE · OUTBOUND LOGISTICS',
    'PREWAREHOUSE · DAILY NEEDS',
    'retryPrewarehouseCountPermission',
    '当前账号暂无现场作业权限，请联系主管分配权限。',
  ]) {
    assert.ok(template.includes(text), text);
  }
  for (const retired of [
    'canOutbound',
    'canInboundScan',
    'canTicketStatus',
    'canReceive',
    'openOutbound',
    'openInboundScan',
    'openTicketStatus',
    '票货状态',
    '入库扫描登记',
    '出库与装车',
    '前置仓现场实收',
  ]) {
    assert.equal(template.includes(retired), false, retired);
  }
});

test('window and visible login/home copy use prewarehouse terminology', () => {
  assert.equal(app.window.navigationBarTitleText, '前置仓系统');
  const home = fs.readFileSync(path.join(root, 'pages/home/index.wxml'), 'utf8');
  const login = fs.readFileSync(path.join(root, 'pages/login/index.wxml'), 'utf8');
  assert.ok(login.includes('前置仓系统'));
  assert.ok(login.includes('图号组清点'));
  for (const oldText of [
    '船厂仓储',
    '票货',
    '整票出库',
    '入库扫描登记',
    '出库与装车',
    '现场实收',
  ]) {
    assert.equal(`${home}\n${login}`.includes(oldText), false, oldText);
  }
});

test('prewarehouse counting uses drawing-counting photo capture with the B163 object-spec contract', () => {
  const page = fs.readFileSync(path.join(root, 'pages/prewarehouse-count/index.js'), 'utf8');
  const template = fs.readFileSync(path.join(root, 'pages/prewarehouse-count/index.wxml'), 'utf8');
  const helper = fs.readFileSync(path.join(root, 'utils/prewarehouse-count.js'), 'utf8');
  const sources = `${page}\n${template}\n${helper}`;
  assert.ok(page.includes('wx.chooseMedia'));
  assert.ok(page.includes('upload({'));
  assert.ok(template.includes('拍照识别吊牌（托盘号优先）'));
  assert.ok(template.includes('本次实收总数 N（必填，可填 0）'));
  assert.ok(template.includes('已登记记录（只读）'));
  assert.ok(template.includes('标记清点完毕'));
  assert.ok(helper.includes('/shipyard/prewarehouse/drawing-counting'));
  assert.ok(helper.includes('buildSelectionScope'));
  assert.ok(helper.includes('allocations'));
  assert.ok(helper.includes('label_photo_ids'));
  assert.equal(sources.includes('wx.scanCode'), false);
  assert.equal(sources.includes('/prewarehouse/counting'), false);
  assert.equal(sources.includes('object_type'), false);
  assert.equal(sources.includes('group_kind'), false);
  assert.equal(sources.includes('record_id'), false);
});

test('read-only stock keeps the in-stock read model helper', () => {
  const page = fs.readFileSync(path.join(root, 'pages/prewarehouse-stock/index.js'), 'utf8');
  const helper = fs.readFileSync(path.join(root, 'utils/prewarehouse-stock.js'), 'utf8');
  assert.ok(page.includes('utils/prewarehouse-stock'));
  assert.ok(helper.includes('/shipyard/prewarehouse/in-stock-objects'));
  assert.ok(helper.includes('/shipyard/prewarehouse/in-stock-locations'));
});

test('the shared input keeps a fixed height without a line-height override', () => {
  const css = fs.readFileSync(path.join(root, 'app.wxss'), 'utf8');
  const match = css.match(/\.input\s*\{([^}]*)\}/);
  assert.ok(match, '.input rule exists');
  assert.match(match[1], /height:\s*88rpx;/);
  assert.match(match[1], /padding:\s*0 22rpx;/);
  assert.doesNotMatch(match[1], /line-height\s*:/);
});

test('home logout keeps compact fixed dimensions and the hero uses the shared row markup', () => {
  const home = fs.readFileSync(path.join(root, 'pages/home/index.wxss'), 'utf8');
  const logout = home.match(/\.hero-logout\s*\{([^}]*)\}/);
  assert.ok(logout, '.hero-logout rule exists');
  assert.match(logout[1], /width:\s*112rpx\s*!important;/);
  assert.match(logout[1], /height:\s*88rpx;/);

  const homeTemplate = fs.readFileSync(
    path.join(root, 'pages/home/index.wxml'),
    'utf8',
  );
  assert.ok(homeTemplate.includes('<view class="grow">'));
});

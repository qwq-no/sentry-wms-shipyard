const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const app = JSON.parse(fs.readFileSync(path.join(root, 'app.json'), 'utf8'));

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

test('the mini-program registers the new inbound scan, status and outbound flows', () => {
  assert.ok(app.pages.includes('pages/inbound-scan/index'));
  assert.ok(app.pages.includes('pages/inbound-scan-work/index'));
  assert.ok(app.pages.includes('pages/prewarehouse-count/index'));
  assert.ok(app.pages.includes('pages/prewarehouse-receipt/index'));
  assert.ok(app.pages.includes('pages/prewarehouse-stock/index'));
  assert.ok(app.pages.includes('pages/ticket-status/index'));
  assert.ok(app.pages.includes('pages/outbound/index'));
  assert.ok(app.pages.includes('pages/outbound/task'));
});

test('only the active page and helper files remain', () => {
  assert.deepEqual(app.pages, [
    'pages/login/index',
    'pages/home/index',
    'pages/inbound-scan/index',
    'pages/inbound-scan-work/index',
    'pages/prewarehouse-count/index',
    'pages/prewarehouse-receipt/index',
    'pages/prewarehouse-stock/index',
    'pages/ticket-status/index',
    'pages/outbound/index',
    'pages/outbound/task',
  ]);
  assert.deepEqual(
    fs.readdirSync(path.join(root, 'pages')).sort(),
    [
      'home',
      'inbound-scan',
      'inbound-scan-work',
      'login',
      'outbound',
      'prewarehouse-count',
      'prewarehouse-receipt',
      'prewarehouse-stock',
      'ticket-status',
    ],
  );
  assert.deepEqual(
    fs.readdirSync(path.join(root, 'utils')).sort(),
    [
      'idempotency.js',
      'inbound-scan.js',
      'pallet.js',
      'payload.js',
      'prewarehouse-count.js',
      'prewarehouse-receipt.js',
      'prewarehouse-stock.js',
      'quantity.js',
      'request.js',
      'session.js',
      'ticket-status.js',
      'time.js',
      'workflow.js',
    ],
  );
});

test('formal-outbound pages use camera capture only', () => {
  const page = 'pages/outbound/task.js';
  const source = fs.readFileSync(path.join(root, page), 'utf8');
  assert.equal(source.includes('wx.scanCode'), false, page);
  assert.ok(source.includes('chooseMedia'), page);
});

test('prewarehouse counting uses drawing-counting B154 photo capture without old-domain entry points', () => {
  const page = fs.readFileSync(path.join(root, 'pages/prewarehouse-count/index.js'), 'utf8');
  const template = fs.readFileSync(path.join(root, 'pages/prewarehouse-count/index.wxml'), 'utf8');
  const helper = fs.readFileSync(path.join(root, 'utils/prewarehouse-count.js'), 'utf8');
  const sources = `${page}\n${template}\n${helper}`;
  assert.ok(page.includes('wx.chooseMedia'));
  assert.ok(page.includes('upload({'));
  assert.ok(template.includes('拍照识图号/扫吊牌'));
  assert.ok(template.includes('实收数量（组级必填，可填 0）'));
  assert.ok(template.includes('标记清点完毕'));
  assert.ok(helper.includes('/shipyard/prewarehouse/drawing-counting'));
  assert.ok(helper.includes('matchDrawingGroups'));
  assert.equal(sources.includes('wx.scanCode'), false);
  assert.equal(sources.includes('/prewarehouse/counting'), false);
  assert.equal(sources.includes('object_type'), false);
});

test('the shared input keeps a fixed height without a line-height override', () => {
  const css = fs.readFileSync(path.join(root, 'app.wxss'), 'utf8');
  const match = css.match(/\.input\s*\{([^}]*)\}/);
  assert.ok(match, '.input rule exists');
  assert.match(match[1], /height:\s*88rpx;/);
  assert.match(match[1], /padding:\s*0 22rpx;/);
  assert.doesNotMatch(match[1], /line-height\s*:/);
});

test('inline row action buttons keep compact fixed dimensions', () => {
  const home = fs.readFileSync(path.join(root, 'pages/home/index.wxss'), 'utf8');
  const logout = home.match(/\.hero-logout\s*\{([^}]*)\}/);
  assert.ok(logout, '.hero-logout rule exists');
  assert.match(logout[1], /width:\s*112rpx\s*!important;/);
  assert.match(logout[1], /height:\s*88rpx;/);

  const task = fs.readFileSync(path.join(root, 'pages/outbound/task.wxss'), 'utf8');
  const exception = task.match(/\.exception-button\s*\{([^}]*)\}/);
  assert.ok(exception, '.exception-button rule exists');
  assert.match(exception[1], /width:\s*208rpx\s*!important;/);
  assert.match(exception[1], /height:\s*88rpx;/);

  const homeTemplate = fs.readFileSync(
    path.join(root, 'pages/home/index.wxml'),
    'utf8',
  );
  assert.ok(homeTemplate.includes('<view class="grow">'));
});

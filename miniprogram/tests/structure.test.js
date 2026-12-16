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

test('the mini-program contains separate receiving and outbound flows', () => {
  assert.ok(app.pages.includes('pages/receive/index'));
  assert.ok(app.pages.includes('pages/outbound/index'));
  assert.ok(app.pages.includes('pages/outbound/task'));
});

test('normal receiving and formal-outbound pages use camera capture only', () => {
  for (const page of ['pages/receive/index.js', 'pages/outbound/task.js']) {
    const source = fs.readFileSync(path.join(root, page), 'utf8');
    assert.equal(source.includes('wx.scanCode'), false, page);
    assert.ok(source.includes('chooseMedia'), page);
  }
});

test('the shared input keeps a fixed height without a line-height override', () => {
  const css = fs.readFileSync(path.join(root, 'app.wxss'), 'utf8');
  const match = css.match(/\.input\s*\{([^}]*)\}/);
  assert.ok(match, '.input rule exists');
  assert.match(match[1], /height:\s*88rpx;/);
  assert.match(match[1], /padding:\s*0 22rpx;/);
  assert.doesNotMatch(match[1], /line-height\s*:/);
});

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  installMock,
  instantiate,
  loadPage,
} = require('./page-harness');

const root = path.resolve(__dirname, '..');

function requireFresh(relativePath) {
  const modulePath = require.resolve(path.join(root, relativePath));
  delete require.cache[modulePath];
  return require(modulePath);
}

test('login page has no API address input and never forwards apiBase', async () => {
  const wxml = fs.readFileSync(path.join(root, 'pages/login/index.wxml'), 'utf8');
  const js = fs.readFileSync(path.join(root, 'pages/login/index.js'), 'utf8');
  assert.equal(wxml.includes('API 地址'), false);
  assert.equal(wxml.includes('apiBase'), false);
  assert.equal(wxml.includes('onApiBaseInput'), false);
  assert.equal(js.includes('apiBase'), false);
  assert.equal(js.includes('onApiBaseInput'), false);

  const requests = [];
  const saved = [];
  const toasts = [];
  const relaunched = [];
  installMock('utils/session.js', {
    getSession: () => null,
    saveSession: (session) => {
      saved.push(session);
      return session;
    },
  });
  installMock('utils/request.js', {
    request: async (options) => {
      requests.push(options);
      return {
        token: 'test-token',
        user: {
          username: 'receiver',
          warehouse_id: 1,
        },
      };
    },
  });
  global.wx = {
    showToast: (options) => toasts.push(options),
    reLaunch: (options) => relaunched.push(options),
  };

  const page = instantiate(loadPage('pages/login/index.js'));
  await page.login();
  assert.equal(requests.length, 0);
  assert.equal(toasts[0].title, '请填写账号和密码');

  page.data.username = ' receiver ';
  page.data.password = 'secret';
  await page.login();

  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/auth/login');
  assert.equal(Object.hasOwn(requests[0], 'apiBase'), false);
  assert.deepEqual(requests[0].data, {
    username: 'receiver',
    password: 'secret',
  });
  assert.equal(saved.length, 1);
  assert.equal(Object.hasOwn(saved[0], 'apiBase'), false);
  assert.equal(relaunched[0].url, '/pages/home/index');
});

test('getApiBase uses normalized config address and ignores old session apiBase', () => {
  installMock('config.js', {
    defaultApiBase: 'https://api.test/api///',
    sessionTimeoutMs: 8 * 60 * 60 * 1000,
  });
  const { getApiBase } = requireFresh('utils/session.js');

  global.wx = {
    getStorageSync: () => ({
      token: 'old-token',
      apiBase: 'http://old',
      loginTimestamp: Date.now(),
    }),
  };

  assert.equal(getApiBase(), 'https://api.test/api');
});

test('saveSession does not persist apiBase', () => {
  installMock('config.js', {
    defaultApiBase: 'https://api.test/api///',
    sessionTimeoutMs: 8 * 60 * 60 * 1000,
  });
  const { saveSession } = requireFresh('utils/session.js');
  let stored = null;
  global.getApp = () => ({ globalData: {} });
  global.wx = {
    setStorageSync: (key, value) => {
      stored = { key, value };
    },
  };

  const saved = saveSession({
    apiBase: 'http://old',
    token: 'test-token',
    user: { username: 'receiver' },
    warehouseId: 1,
  });

  assert.equal(Object.hasOwn(saved, 'apiBase'), false);
  assert.equal(Object.hasOwn(stored.value, 'apiBase'), false);
  assert.equal(stored.value.token, 'test-token');
  assert.equal(stored.value.warehouseId, 1);
  assert.equal(typeof stored.value.loginTimestamp, 'number');
});

test('README points API address configuration at config.js', () => {
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  assert.ok(readme.includes('`miniprogram/config.js`'));
  assert.ok(readme.includes('`defaultApiBase`'));
  assert.equal(readme.includes('登录页填写 API 根地址'), false);
});

const test = require('node:test');
const assert = require('node:assert/strict');

const { request } = require('../utils/request');
const config = require('../config');

test('keeps API details and turns them into a field-level recovery message', async () => {
  global.wx = {
    getStorageSync: () => ({
      token: 'test-token',
      apiBase: 'http://api.test/api',
      loginTimestamp: Date.now(),
    }),
    request: (options) => {
      options.success({
        statusCode: 400,
        data: {
          error: 'validation_error',
          details: [
            {
              loc: ['material_code'],
              msg: 'Field required',
            },
            {
              loc: ['item_name'],
              msg: 'Field required',
            },
          ],
        },
      });
    },
  };

  await assert.rejects(
    request({
      path: '/shipyard/outbound/tasks/task-1/label-recognition',
      method: 'POST',
      data: {},
    }),
    (error) => {
      assert.match(error.message, /物料编码：必填/);
      assert.match(error.message, /品名：必填/);
      assert.equal(error.statusCode, 400);
      assert.equal(error.response.data.error, 'validation_error');
      return true;
    },
  );
});

test('uses config API address even when the session has a stale apiBase', async () => {
  let requestedUrl = '';
  global.wx = {
    getStorageSync: () => ({
      token: 'test-token',
      apiBase: 'http://old',
      loginTimestamp: Date.now(),
    }),
    request: (options) => {
      requestedUrl = options.url;
      options.success({ statusCode: 200, data: { ok: true } });
    },
  };

  await request({ path: '/health' });

  assert.equal(
    requestedUrl,
    `${config.defaultApiBase.replace(/\/+$/, '')}/health`,
  );
});

test('marks transport failures as ambiguous writes', async () => {
  global.wx = {
    getStorageSync: () => ({
      token: 'test-token',
      apiBase: 'http://api.test/api',
      loginTimestamp: Date.now(),
    }),
    request: (options) => {
      options.fail({ errMsg: 'request:fail timeout' });
    },
  };

  await assert.rejects(
    request({
      path: '/shipyard/inbound/tickets/ticket-1/receipts',
      method: 'POST',
      data: {},
    }),
    (error) => {
      assert.equal(error.networkError, true);
      assert.equal(error.statusCode, 0);
      assert.match(error.message, /timeout/);
      return true;
    },
  );
});

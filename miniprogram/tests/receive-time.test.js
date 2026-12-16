const test = require('node:test');
const assert = require('node:assert/strict');
const {
  installMock,
  instantiate,
  loadPage,
} = require('./page-harness');

test('manifest creation time is formatted in Beijing time with safe fallbacks', async () => {
  const session = {
    user: { username: 'receiver' },
    warehouseId: 1,
  };
  installMock('utils/session.js', {
    requireSession: () => session,
  });
  installMock('utils/request.js', {
    request: async () => ({
      manifests: [
        {
          manifest_id: 'manifest-1',
          manifest_no: 'IN-1',
          status: 'CLOSED',
          created_at: '2026-12-11T08:42:33.064178+00:00',
        },
        {
          manifest_id: 'manifest-2',
          manifest_no: 'IN-2',
          status: 'CLOSED',
          created_at: null,
        },
        {
          manifest_id: 'manifest-3',
          manifest_no: 'IN-3',
          status: 'CLOSED',
          created_at: 'not-a-date',
        },
      ],
    }),
    upload: async () => ({}),
  });
  global.wx = {
    showToast: () => {},
    showModal: () => {},
  };

  const page = instantiate(loadPage('pages/receive/index.js'));
  page.data.session = session;
  page.data.warehouseId = 1;

  await page.loadManifests();

  assert.deepEqual(
    page.data.manifests.map((item) => item.created_at_text),
    ['12-11 16:42', '', 'not-a-date'],
  );
});

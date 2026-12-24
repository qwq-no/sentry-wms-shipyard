const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  buildReceiptPayload,
  describeReceiptError,
  fetchPendingGroups,
  filterGroups,
  hasPrewarehouseReceiptAccess,
  isPendingGroup,
  isReceiptConflict,
  receiptDetailView,
  validateReceiptForm,
} = require('../utils/prewarehouse-receipt');
const {
  installMock,
  instantiate,
  loadPage,
} = require('./page-harness');

const SESSION = {
  warehouseId: 1,
  user: {
    role: 'RECEIVER',
    allowed_pages: ['dashboard', 'inbound'],
  },
};

function group(id, overrides = {}) {
  return {
    group_id: id,
    ship_no: 'H-138-ALPHA',
    pallet_no: `P-138-${id}`,
    item_count: 2,
    listed_quantity_total: '10.0000',
    actual_quantity_total: null,
    inventory_quantity_total: null,
    difference_quantity_total: null,
    ...overrides,
  };
}

function detail(id, { received = false, outbound = '0.0000' } = {}) {
  const actualA = received ? '3.5000' : null;
  const actualB = received ? '0.0000' : null;
  const items = [
    {
      item_id: `${id}-item-a`,
      item_name: '现场物资甲',
      unit: '件',
      listed_quantity: '4.0000',
      actual_quantity: actualA,
      outbound_quantity: outbound,
      inventory_quantity: received ? '3.5000' : null,
      difference_quantity: received ? '0.5000' : null,
    },
    {
      item_id: `${id}-item-b`,
      item_name: '现场物资乙',
      unit: '件',
      listed_quantity: '6.0000',
      actual_quantity: actualB,
      outbound_quantity: '0.0000',
      inventory_quantity: received ? '0.0000' : null,
      difference_quantity: received ? '6.0000' : null,
    },
  ];
  return {
    pallet_group: group(id, received ? {
      actual_quantity_total: '3.5000',
      inventory_quantity_total: '3.5000',
      difference_quantity_total: '6.5000',
    } : {}),
    items,
    receipt: received ? {
      receipt_id: `${id}-receipt`,
      group_id: id,
      actual_storage_location: 'M138-LOC-01',
      received_by: 'demo_shipyard_receiver',
      note: '现场实收',
    } : null,
  };
}

function requestError(statusCode, code, message, extra = {}) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  error.response = {
    statusCode,
    data: { error: code, message, ...extra },
  };
  return error;
}

function setupPage(handler) {
  const calls = [];
  installMock('utils/session.js', {
    requireSession: () => SESSION,
  });
  installMock('utils/request.js', {
    request: async (options) => {
      calls.push(options);
      return handler(options, calls);
    },
  });
  const relaunched = [];
  global.wx = {
    reLaunch: (options) => relaunched.push(options),
    stopPullDownRefresh: () => {},
  };
  const page = instantiate(loadPage('pages/prewarehouse-receipt/index.js'));
  page.onLoad();
  return { page, calls, relaunched };
}

function queryOffset(requestPath) {
  return Number(new URL(`http://localhost${requestPath}`).searchParams.get('offset'));
}

function fillForm(page) {
  page.onQuantityInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: '0' } });
  page.onQuantityInput({ currentTarget: { dataset: { index: 1 } }, detail: { value: '3.5' } });
  page.onLocationInput({ detail: { value: '  A-01  ' } });
  page.onNoteInput({ detail: { value: '  现场备注  ' } });
}

test('prewarehouse receipt access requires warehouse, allowed role and inbound page grant', () => {
  for (const role of ['RECEIVER', 'SHIPYARD_MANAGER', 'ADMIN']) {
    assert.equal(hasPrewarehouseReceiptAccess({
      warehouseId: 1,
      user: { role, allowed_pages: ['inbound'] },
    }), true, role);
  }
  assert.equal(hasPrewarehouseReceiptAccess({
    warehouseId: 1,
    user: { role: 'ADMIN' },
  }), true);
  assert.equal(hasPrewarehouseReceiptAccess({
    warehouseId: 1,
    user: { role: 'VIEWER', allowed_pages: ['inbound'] },
  }), false);
  assert.equal(hasPrewarehouseReceiptAccess({
    warehouseId: 1,
    user: { role: 'OUTBOUND', allowed_pages: ['inbound'] },
  }), false);
  assert.equal(hasPrewarehouseReceiptAccess({
    warehouseId: 1,
    user: { role: 'RECEIVER', allowed_pages: ['dashboard'] },
  }), false);
  assert.equal(hasPrewarehouseReceiptAccess({
    warehouseId: null,
    user: { role: 'RECEIVER', allowed_pages: ['inbound'] },
  }), false);
});

test('pending groups are detected by actual_quantity_total === null after all pages load', async () => {
  assert.equal(isPendingGroup(group('g1', { actual_quantity_total: null })), true);
  assert.equal(isPendingGroup(group('g2', { actual_quantity_total: '0.0000' })), false);

  const all = Array.from({ length: 401 }, (_, index) => group(
    `g${index}`,
    index === 199 || index === 400
      ? {}
      : { actual_quantity_total: '1.0000' },
  ));
  const calls = [];
  const pending = await fetchPendingGroups(async ({ limit, offset }) => {
    calls.push({ limit, offset });
    return {
      pallet_groups: all.slice(offset, offset + limit),
      total: all.length,
      limit,
      offset,
    };
  });
  assert.deepEqual(calls, [
    { limit: 200, offset: 0 },
    { limit: 200, offset: 200 },
    { limit: 200, offset: 400 },
  ]);
  assert.deepEqual(pending.map((item) => item.group_id), ['g199', 'g400']);
});

test('local filter matches ship number and pallet number without changing source order', () => {
  const rows = [
    group('g1', { ship_no: 'H-Alpha', pallet_no: 'P-001' }),
    group('g2', { ship_no: 'H-Beta', pallet_no: 'P-Alpha-2' }),
  ];
  assert.deepEqual(filterGroups(rows, 'ALPHA').map((item) => item.group_id), ['g1', 'g2']);
  assert.deepEqual(filterGroups(rows, 'p-alpha').map((item) => item.group_id), ['g2']);
  assert.deepEqual(filterGroups(rows, '  ').map((item) => item.group_id), ['g1', 'g2']);
  assert.equal(rows.length, 2);
});

test('receipt validation keeps zero and decimals legal and trims actual location', () => {
  const items = [
    { item_id: 'a', actual_quantity: '0' },
    { item_id: 'b', actual_quantity: '3.50' },
  ];
  assert.deepEqual(validateReceiptForm(items, '  A-01  '), { ok: true, errors: [] });

  const missing = validateReceiptForm([
    { item_id: 'a', actual_quantity: '' },
    { item_id: 'b', actual_quantity: '   ' },
  ], '   ');
  assert.equal(missing.ok, false);
  assert.deepEqual(
    missing.errors.map((error) => error.field),
    ['actual_storage_location', 'actual_quantity', 'actual_quantity'],
  );
  assert.match(missing.errors[1].message, /第 1 行/);

  const long = validateReceiptForm(items, 'x'.repeat(256));
  assert.equal(long.ok, false);
  assert.equal(long.errors[0].field, 'actual_storage_location');
  assert.match(long.errors[0].message, /最多 255/);

  const invalid = validateReceiptForm([
    { item_id: 'a', actual_quantity: 'abc' },
    { item_id: 'b', actual_quantity: '-1' },
  ], 'A-01');
  assert.equal(invalid.ok, false);
  assert.equal(invalid.errors.length, 2);
  assert.match(invalid.errors[0].message, /非负数字/);
});

test('receipt payload covers every detail item exactly once with trimmed strings', () => {
  const detailItems = detail('g1').items;
  const first = { ...detailItems[0], actual_quantity: ' 0 ' };
  const second = { ...detailItems[1], actual_quantity: ' 3.50 ' };
  const payload = buildReceiptPayload([first, second], '  B-02  ', '  交接待确认  ');
  assert.deepEqual(payload, {
    items: [
      { item_id: detailItems[0].item_id, actual_quantity: '0' },
      { item_id: detailItems[1].item_id, actual_quantity: '3.50' },
    ],
    actual_storage_location: 'B-02',
    note: '交接待确认',
  });
  assert.equal(new Set(payload.items.map((item) => item.item_id)).size, detailItems.length);
  assert.equal('note' in buildReceiptPayload([first], 'B-02', '   '), false);
});

test('detail inputs start blank for pending groups and registered groups are read-only', () => {
  const pending = receiptDetailView(detail('g1'));
  assert.equal(pending.canSubmit, true);
  assert.equal(pending.blockReason, '');
  assert.deepEqual(pending.items.map((item) => item.actual_quantity), ['', '']);
  assert.deepEqual(pending.items.map((item) => item.listed_quantity_text), ['4', '6']);
  assert.equal(pending.items[0].actual_quantity_text, '—');

  const received = receiptDetailView(detail('g1', { received: true }));
  assert.equal(received.canSubmit, false);
  assert.match(received.blockReason, /已登记实收/);
  assert.deepEqual(received.items.map((item) => item.actual_quantity_text), ['3.5', '0']);
  assert.equal(received.detail.receipt.actual_storage_location, 'M138-LOC-01');

  const outbound = receiptDetailView(detail('g1', { outbound: '1.0000' }));
  assert.equal(outbound.canSubmit, false);
  assert.match(outbound.blockReason, /累计出库数量/);
});

test('receipt errors include 422 diagnostics and readable 409, 403 and network messages', () => {
  const invalid = requestError(422, 'prewarehouse_receipt_invalid', '实收数据校验失败，整批未写入', {
    diagnostics: [{ message: '实际库位最多 255 个字符' }, { message: '数量精度超限' }],
  });
  const invalidText = describeReceiptError(invalid);
  assert.match(invalidText, /实收数据校验失败/);
  assert.match(invalidText, /实际库位最多 255 个字符/);
  assert.match(invalidText, /数量精度超限/);
  assert.match(describeReceiptError(requestError(409, 'prewarehouse_receipt_already_recorded', 'x')), /已经登记过实收/);
  assert.match(describeReceiptError(requestError(409, 'prewarehouse_receipt_state_conflict', '状态已变更')), /状态已变更.*刷新/);
  assert.match(describeReceiptError(requestError(403, 'role_forbidden', 'x')), /没有该仓库的实收权限/);
  const network = new Error('request:fail');
  network.statusCode = 0;
  network.networkError = true;
  assert.match(describeReceiptError(network), /网络连接失败.*已保留/);
  assert.equal(isReceiptConflict(invalid), false);
  assert.equal(isReceiptConflict(requestError(409, 'prewarehouse_receipt_already_recorded', 'x')), true);
});

test('page loads every page before filtering and searches locally', async () => {
  const all = Array.from({ length: 201 }, (_, index) => group(
    `g${index}`,
    index === 199
      ? { ship_no: 'H-ALPHA-199', pallet_no: 'P-ALPHA-199' }
      : index === 200
        ? { ship_no: 'H-BETA-200', pallet_no: 'P-BETA-200' }
        : { actual_quantity_total: '1.0000' },
  ));
  const { page, calls } = setupPage((options) => {
    assert.match(options.path, /^\/shipyard\/prewarehouse\/pallet-groups\?/);
    assert.match(options.path, /limit=200/);
    const offset = queryOffset(options.path);
    return {
      pallet_groups: all.slice(offset, offset + 200),
      total: all.length,
      limit: 200,
      offset,
    };
  });
  await page.onShow();
  assert.equal(calls.length, 2);
  assert.equal(page.data.error, '');
  assert.equal(page.data.loading, false);
  assert.equal(page.data.pendingCount, 2);
  assert.deepEqual(page.data.pendingGroups.map((item) => item.group_id), ['g199', 'g200']);
  assert.equal(page.data.pendingGroups[0].listed_quantity_total_text, '10');

  page.onSearchInput({ detail: { value: 'beta' } });
  assert.deepEqual(page.data.visibleGroups.map((item) => item.group_id), ['g200']);
  assert.equal(calls.length, 2);
  page.onSearchClear();
  assert.deepEqual(page.data.visibleGroups.map((item) => item.group_id), ['g199', 'g200']);
});

test('page opens a group with blank inputs, validates locally and posts the whole receipt', async () => {
  let received = false;
  const { page, calls } = setupPage((options) => {
    if (options.method === 'POST') {
      received = true;
      return detail('g1', { received: true });
    }
    if (options.path === '/shipyard/prewarehouse/pallet-groups/g1') {
      return detail('g1', { received });
    }
    return {
      pallet_groups: received ? [] : [group('g1')],
      total: received ? 0 : 1,
      limit: 200,
      offset: 0,
    };
  });
  await page.onShow();
  await page.openGroup('g1');
  assert.equal(page.data.detailError, '');
  assert.equal(page.data.canSubmit, true);
  assert.deepEqual(page.data.items.map((item) => item.actual_quantity), ['', '']);
  assert.equal(page.data.actualStorageLocation, '');
  assert.equal(page.data.items[0].listed_quantity_text, '4');

  await page.submitReceipt();
  assert.equal(calls.filter((item) => item.method === 'POST').length, 0);
  assert.match(page.data.formError, /请填写实际库位/);
  assert.match(page.data.items[0].error, /第 1 行/);
  assert.equal(page.data.locationError, '请填写实际库位');

  page.onQuantityInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: '0' } });
  page.onQuantityInput({ currentTarget: { dataset: { index: 1 } }, detail: { value: '3.5' } });
  page.onLocationInput({ detail: { value: 'x'.repeat(256) } });
  await page.submitReceipt();
  assert.match(page.data.locationError, /最多 255/);
  assert.equal(calls.filter((item) => item.method === 'POST').length, 0);

  page.onLocationInput({ detail: { value: '  A-01  ' } });
  page.onNoteInput({ detail: { value: '  现场备注  ' } });
  await page.submitReceipt();
  const posts = calls.filter((item) => item.method === 'POST');
  assert.equal(posts.length, 1);
  assert.equal(
    posts[0].path,
    '/shipyard/prewarehouse/pallet-groups/g1/receipts',
  );
  assert.deepEqual(posts[0].data, {
    items: [
      { item_id: 'g1-item-a', actual_quantity: '0' },
      { item_id: 'g1-item-b', actual_quantity: '3.5' },
    ],
    actual_storage_location: 'A-01',
    note: '现场备注',
  });
  assert.equal(page.data.success.ship_no, 'H-138-ALPHA');
  assert.equal(page.data.success.pallet_no, 'P-138-g1');
  assert.equal(page.data.success.actual_storage_location, 'M138-LOC-01');
  assert.equal(page.data.success.actual_quantity_total_text, '3.5');
  assert.equal(page.data.success.difference_quantity_total_text, '6.5');
  assert.equal(page.data.pendingGroups.some((item) => item.group_id === 'g1'), false);
  assert.equal(page.data.submitting, false);

  await page.openGroup('g1');
  assert.equal(page.data.canSubmit, false);
  assert.match(page.data.blockedReason, /已登记实收/);
  assert.deepEqual(page.data.items.map((item) => item.actual_quantity_text), ['3.5', '0']);
});

test('page keeps entries and shows diagnostics after a 422 response', async () => {
  const { page, calls } = setupPage((options) => {
    if (options.method === 'POST') {
      throw requestError(422, 'prewarehouse_receipt_invalid', '实收数据校验失败，整批未写入', {
        diagnostics: [{ message: '实际库位不符合服务端规则' }],
      });
    }
    if (options.path.endsWith('/pallet-groups/g1')) return detail('g1');
    return { pallet_groups: [group('g1')], total: 1, limit: 200, offset: 0 };
  });
  await page.onShow();
  await page.openGroup('g1');
  fillForm(page);
  await page.submitReceipt();
  assert.equal(page.data.success, null);
  assert.equal(page.data.submitting, false);
  assert.match(page.data.submitError, /实收数据校验失败/);
  assert.match(page.data.submitError, /实际库位不符合服务端规则/);
  assert.deepEqual(page.data.items.map((item) => item.actual_quantity), ['0', '3.5']);
  assert.equal(page.data.actualStorageLocation, '  A-01  ');
  assert.equal(page.data.note, '  现场备注  ');
  assert.equal(calls.filter((item) => item.method === 'POST').length, 1);
});

test('page does not submit twice while the first request is still pending', async () => {
  let resolvePost;
  const postGate = new Promise((resolve) => {
    resolvePost = resolve;
  });
  let received = false;
  const { page, calls } = setupPage(async (options) => {
    if (options.method === 'POST') {
      await postGate;
      received = true;
      return detail('g1', { received: true });
    }
    if (options.path.endsWith('/pallet-groups/g1')) return detail('g1', { received });
    return { pallet_groups: received ? [] : [group('g1')], total: received ? 0 : 1, limit: 200, offset: 0 };
  });
  await page.onShow();
  await page.openGroup('g1');
  fillForm(page);
  const first = page.submitReceipt();
  const second = page.submitReceipt();
  await second;
  assert.equal(calls.filter((item) => item.method === 'POST').length, 1);
  resolvePost();
  await first;
  assert.equal(page.data.success.ship_no, 'H-138-ALPHA');
});

test('a 409 refreshes the group and pending list while preserving the failure and entries', async () => {
  let recorded = false;
  const { page, calls } = setupPage((options) => {
    if (options.method === 'POST') {
      recorded = true;
      throw requestError(409, 'prewarehouse_receipt_already_recorded', '该托盘组已经登记过实收，不能再次覆盖');
    }
    if (options.path.endsWith('/pallet-groups/g1')) {
      return detail('g1', { received: recorded });
    }
    return {
      pallet_groups: recorded ? [] : [group('g1')],
      total: recorded ? 0 : 1,
      limit: 200,
      offset: 0,
    };
  });
  await page.onShow();
  await page.openGroup('g1');
  fillForm(page);
  await page.submitReceipt();
  assert.equal(page.data.success, null);
  assert.equal(page.data.submitting, false);
  assert.match(page.data.submitError, /已经登记过实收/);
  assert.match(page.data.blockedReason, /已登记实收/);
  assert.equal(page.data.canSubmit, false);
  assert.equal(page.data.draftPreserved, true);
  assert.equal(page.data.pendingGroups.length, 0);
  assert.deepEqual(page.data.items.map((item) => item.actual_quantity), ['0', '3.5']);
  assert.equal(page.data.actualStorageLocation, '  A-01  ');
  const posts = calls.filter((item) => item.method === 'POST');
  assert.equal(posts.length, 1);
  assert.ok(calls.slice(calls.indexOf(posts[0]) + 1).some((item) => !item.method
    && item.path.endsWith('/pallet-groups/g1')));
});

test('page blocks direct access without permission and retries a failed list load', async () => {
  installMock('utils/session.js', {
    requireSession: () => ({
      warehouseId: 1,
      user: { role: 'VIEWER', allowed_pages: ['inbound'] },
    }),
  });
  let requests = 0;
  installMock('utils/request.js', {
    request: async () => {
      requests += 1;
      return {};
    },
  });
  global.wx = { reLaunch: () => {} };
  const denied = instantiate(loadPage('pages/prewarehouse-receipt/index.js'));
  denied.onLoad();
  assert.equal(denied.data.canUse, false);
  assert.match(denied.data.error, /没有该作业权限/);
  await denied.onShow();
  assert.equal(requests, 0);

  let fail = true;
  const { page } = setupPage(() => {
    if (fail) {
      const error = new Error('request:fail');
      error.statusCode = 0;
      error.networkError = true;
      throw error;
    }
    return { pallet_groups: [group('g1')], total: 1, limit: 200, offset: 0 };
  });
  await page.onShow();
  assert.match(page.data.error, /网络连接失败/);
  fail = false;
  await page.onRetry();
  assert.equal(page.data.error, '');
  assert.equal(page.data.pendingCount, 1);
});

test('the prewarehouse receipt page stays manual and never adds scan, OCR or photo calls', () => {
  const root = path.resolve(__dirname, '..');
  const js = fs.readFileSync(path.join(root, 'pages/prewarehouse-receipt/index.js'), 'utf8');
  const wxml = fs.readFileSync(path.join(root, 'pages/prewarehouse-receipt/index.wxml'), 'utf8');
  assert.ok(wxml.includes('type="digit"'));
  assert.ok(wxml.includes('实收数量'));
  assert.ok(wxml.includes('实际库位（必填）'));
  assert.ok(wxml.includes('清单数量'));
  assert.ok(wxml.includes('value="{{actualStorageLocation}}"'));
  assert.equal(js.includes('scanCode'), false);
  assert.equal(js.includes('chooseMedia'), false);
  assert.equal(js.includes('uploadFile'), false);
  assert.equal(wxml.includes('扫一扫'), false);
  assert.equal(js.includes('OCR'), false);
});

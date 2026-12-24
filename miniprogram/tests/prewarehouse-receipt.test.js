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

function setupPage(handler, { session = SESSION } = {}) {
  const calls = [];
  const savedSessions = [];
  installMock('utils/session.js', {
    requireSession: () => session,
    saveSession: (next) => {
      savedSessions.push(next);
      return next;
    },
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
  const loadResult = page.onLoad();
  return { page, calls, relaunched, savedSessions, loadResult };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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

test('prewarehouse receipt access requires warehouse, allowed role and a confirmed inbound page grant', () => {
  for (const role of ['RECEIVER', 'SHIPYARD_MANAGER', 'ADMIN']) {
    assert.equal(hasPrewarehouseReceiptAccess({
      warehouseId: 1,
      user: { role, allowed_pages: ['inbound'] },
    }), true, role);
    assert.equal(hasPrewarehouseReceiptAccess({
      warehouseId: 1,
      user: { role },
    }), false, `${role} missing allowed_pages`);
  }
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
  assert.equal(Object.hasOwn(received.detail.pallet_group, 'inventory_quantity_total_text'), false);
  assert.equal(Object.hasOwn(received.detail.pallet_group, 'difference_quantity_total_text'), false);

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
  assert.equal(page.data.success.listed_quantity_total_text, '10');
  assert.equal(Object.hasOwn(page.data.success, 'inventory_quantity_total_text'), false);
  assert.equal(Object.hasOwn(page.data.success, 'difference_quantity_total_text'), false);
  assert.equal(page.data.pendingGroups.some((item) => item.group_id === 'g1'), false);
  assert.equal(page.data.submitting, false);

  await page.openGroup('g1');
  assert.equal(page.data.canSubmit, false);
  assert.match(page.data.blockedReason, /已登记实收/);
  assert.deepEqual(page.data.items.map((item) => item.actual_quantity_text), ['3.5', '0']);
});

test('success keeps only receivable and actual totals with null as dash and zero as zero', async () => {
  const cases = [
    {
      listed: null,
      actual: '0.0000',
      listedText: '—',
      actualText: '0',
    },
    {
      listed: '0.0000',
      actual: null,
      listedText: '0',
      actualText: '—',
    },
  ];
  const successKeys = [
    'actual_quantity_total_text',
    'actual_storage_location',
    'group_id',
    'listed_quantity_total_text',
    'pallet_no',
    'ship_no',
  ];

  for (const fixture of cases) {
    const { page } = setupPage((options) => {
      if (options.method === 'POST') {
        const response = detail('g1', { received: true });
        response.pallet_group.listed_quantity_total = fixture.listed;
        response.pallet_group.actual_quantity_total = fixture.actual;
        return response;
      }
      if (options.path.endsWith('/pallet-groups/g1')) return detail('g1');
      return { pallet_groups: [group('g1')], total: 1, limit: 200, offset: 0 };
    });
    await page.onShow();
    await page.openGroup('g1');
    fillForm(page);
    await page.submitReceipt();
    assert.equal(page.data.success.listed_quantity_total_text, fixture.listedText);
    assert.equal(page.data.success.actual_quantity_total_text, fixture.actualText);
    assert.deepEqual(Object.keys(page.data.success).sort(), successKeys);
  }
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

test('page keeps every draft field and shows a readable error after a 403 response', async () => {
  const { page, calls } = setupPage((options) => {
    if (options.method === 'POST') {
      throw requestError(403, 'role_forbidden', '当前账号没有该仓库的实收权限');
    }
    if (options.path.endsWith('/pallet-groups/g1')) return detail('g1');
    return { pallet_groups: [group('g1')], total: 1, limit: 200, offset: 0 };
  });
  await page.onShow();
  await page.openGroup('g1');
  fillForm(page);
  const before = calls.length;
  await page.submitReceipt();
  assert.equal(page.data.success, null);
  assert.equal(page.data.submitting, false);
  assert.deepEqual(page.data.items.map((item) => item.actual_quantity), ['0', '3.5']);
  assert.equal(page.data.actualStorageLocation, '  A-01  ');
  assert.equal(page.data.note, '  现场备注  ');
  assert.match(page.data.submitError, /没有该仓库的实收权限/);
  assert.equal(calls.length, before + 1, '403 后不得自动补发请求');
  assert.equal(calls.filter((item) => item.method === 'POST').length, 1);
});

test('page keeps every draft field and shows a readable error after a network failure', async () => {
  const { page, calls } = setupPage((options) => {
    if (options.method === 'POST') {
      const error = new Error('request:fail');
      error.statusCode = 0;
      error.networkError = true;
      throw error;
    }
    if (options.path.endsWith('/pallet-groups/g1')) return detail('g1');
    return { pallet_groups: [group('g1')], total: 1, limit: 200, offset: 0 };
  });
  await page.onShow();
  await page.openGroup('g1');
  fillForm(page);
  const before = calls.length;
  await page.submitReceipt();
  assert.equal(page.data.success, null);
  assert.equal(page.data.submitting, false);
  assert.deepEqual(page.data.items.map((item) => item.actual_quantity), ['0', '3.5']);
  assert.equal(page.data.actualStorageLocation, '  A-01  ');
  assert.equal(page.data.note, '  现场备注  ');
  assert.match(page.data.submitError, /网络连接失败.*已保留/);
  assert.equal(calls.length, before + 1, '网络失败后不得自动补发请求');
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

test('page locks group selection, refresh and duplicate submit while a POST is pending', async () => {
  const postGate = deferred();
  let received = false;
  const { page, calls } = setupPage(async (options) => {
    if (options.method === 'POST') {
      await postGate.promise;
      received = true;
      return detail('g1', { received: true });
    }
    if (options.path.endsWith('/pallet-groups/g1')) {
      return detail('g1', { received });
    }
    if (options.path.endsWith('/pallet-groups/g2')) return detail('g2');
    return {
      pallet_groups: received ? [group('g2')] : [group('g1'), group('g2')],
      total: received ? 1 : 2,
      limit: 200,
      offset: 0,
    };
  });
  await page.onShow();
  await page.openGroup('g1');
  fillForm(page);
  const before = calls.length;
  const pending = page.submitReceipt();
  assert.equal(page.data.submitting, true);

  page.onGroupTap({ currentTarget: { dataset: { id: 'g2' } } });
  await page.openGroup('g1');
  await page.openGroup('g2');
  await page.onPullDownRefresh();
  await page.loadGroups();
  await page.loadSelectedGroup();
  await page.submitReceipt();

  assert.equal(calls.length, before + 1, '提交在途时不得再发 GET/POST');
  assert.equal(calls[calls.length - 1].method, 'POST');
  assert.equal(page.data.selectedGroupId, 'g1');
  assert.equal(page.data.detail.pallet_group.group_id, 'g1');
  assert.deepEqual(page.data.items.map((item) => item.actual_quantity), ['0', '3.5']);
  assert.equal(page.data.actualStorageLocation, '  A-01  ');
  assert.equal(page.data.note, '  现场备注  ');
  assert.equal(page.data.submitting, true);
  assert.equal(page.data.success, null);

  postGate.resolve();
  await pending;
  assert.equal(page.data.submitting, false);
  assert.equal(page.data.success.group_id, 'g1');
  assert.equal(page.data.pendingGroups.some((item) => item.group_id === 'g1'), false);
});

test('a late success does not clear a newer selected group or its drafts', async () => {
  const postGate = deferred();
  const { page } = setupPage(async (options) => {
    if (options.method === 'POST') {
      await postGate.promise;
      return detail('g1', { received: true });
    }
    if (options.path.endsWith('/pallet-groups/g1')) return detail('g1');
    if (options.path.endsWith('/pallet-groups/g2')) return detail('g2');
    return {
      pallet_groups: [group('g1'), group('g2')],
      total: 2,
      limit: 200,
      offset: 0,
    };
  });
  await page.onShow();
  await page.openGroup('g1');
  fillForm(page);
  const pending = page.submitReceipt();

  // Simulate a newer selection taking the page while the old callback is late.
  page.setData({ submitting: false });
  await page.openGroup('g2');
  page.onQuantityInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: '7' } });
  page.onLocationInput({ detail: { value: 'B-02' } });
  page.onNoteInput({ detail: { value: '新组草稿' } });

  postGate.resolve();
  await pending;
  assert.equal(page.data.selectedGroupId, 'g2');
  assert.equal(page.data.detail.pallet_group.group_id, 'g2');
  assert.deepEqual(page.data.items.map((item) => item.actual_quantity), ['7', '']);
  assert.equal(page.data.actualStorageLocation, 'B-02');
  assert.equal(page.data.note, '新组草稿');
  assert.equal(page.data.success, null);
  assert.equal(page.data.submitting, false);
});

test('a late failure cannot reset a newer in-flight submission', async () => {
  const firstGate = deferred();
  const secondGate = deferred();
  let postCount = 0;
  const { page } = setupPage(async (options) => {
    if (options.method === 'POST') {
      postCount += 1;
      if (postCount === 1) {
        await firstGate.promise;
        throw requestError(403, 'role_forbidden', '当前账号没有该仓库的实收权限');
      }
      await secondGate.promise;
      return detail('g2', { received: true });
    }
    if (options.path.endsWith('/pallet-groups/g1')) return detail('g1');
    if (options.path.endsWith('/pallet-groups/g2')) return detail('g2');
    return {
      pallet_groups: [group('g1'), group('g2')],
      total: 2,
      limit: 200,
      offset: 0,
    };
  });
  await page.onShow();
  await page.openGroup('g1');
  fillForm(page);
  const first = page.submitReceipt();

  // Simulate the page being unlocked and a newer submission starting.
  page.setData({ submitting: false });
  await page.openGroup('g2');
  page.onQuantityInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: '7' } });
  page.onQuantityInput({ currentTarget: { dataset: { index: 1 } }, detail: { value: '0' } });
  page.onLocationInput({ detail: { value: 'B-02' } });
  page.onNoteInput({ detail: { value: '新组草稿' } });
  const second = page.submitReceipt();
  assert.equal(page.data.submitting, true);
  assert.equal(postCount, 2);

  firstGate.resolve();
  await first;
  assert.equal(page.data.submitting, true, '旧失败不得复位新提交');
  assert.equal(page.data.selectedGroupId, 'g2');
  assert.deepEqual(page.data.items.map((item) => item.actual_quantity), ['7', '0']);
  assert.equal(page.data.actualStorageLocation, 'B-02');
  assert.equal(page.data.note, '新组草稿');
  assert.equal(page.data.submitError, '');

  secondGate.resolve();
  await second;
  assert.equal(page.data.success.group_id, 'g2');
  assert.equal(page.data.submitting, false);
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
    saveSession: (next) => next,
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

test('direct receipt page waits for /auth/me before loading groups when allowed_pages is missing', async () => {
  for (const role of ['RECEIVER', 'ADMIN']) {
    const authGate = deferred();
    let postCalls = 0;
    const { page, calls, loadResult, savedSessions } = setupPage((options) => {
      if (options.path === '/auth/me') return authGate.promise;
      if (options.path.startsWith('/shipyard/prewarehouse/')) {
        if (options.method === 'POST') postCalls += 1;
        return { pallet_groups: [group('g1')], total: 1, limit: 200, offset: 0 };
      }
      return {};
    }, {
      session: { warehouseId: 1, user: { role } },
    });

    assert.equal(page.data.canUse, false, `${role} must not be granted before /auth/me`);
    assert.equal(page.data.permissionLoading, true);
    assert.equal(page.data.error, '');
    assert.equal(page.data.detail, null);
    assert.deepEqual(page.data.items, []);
    assert.deepEqual(calls.map((item) => item.path), ['/auth/me']);
    await page.onShow();
    assert.equal(calls.length, 1, `${role} onShow must not load groups before /auth/me`);
    assert.equal(postCalls, 0);

    authGate.resolve({ allowed_pages: ['dashboard', 'inbound'] });
    await loadResult;
    assert.equal(page.data.canUse, true, `${role} after confirmed inbound grant`);
    assert.equal(page.data.permissionLoading, false);
    assert.equal(page.data.permissionRetryable, false);
    assert.equal(page.data.pendingGroups.length, 1);
    assert.equal(page.data.items.length, 0);
    assert.equal(calls.filter((item) => item.method === 'POST').length, 0);
    assert.ok(calls.some((item) => item.path.startsWith('/shipyard/prewarehouse/pallet-groups?')));
    assert.deepEqual(
      savedSessions[savedSessions.length - 1].user.allowed_pages,
      ['dashboard', 'inbound'],
    );
  }
});

test('direct receipt page treats missing or failed /auth/me as unavailable and retries it', async () => {
  let mode = 'missing';
  const { page, calls, loadResult } = setupPage((options) => {
    if (options.path === '/auth/me') {
      if (mode === 'missing') return { allowed_pages: null };
      if (mode === 'network') {
        const error = new Error('request:fail');
        error.statusCode = 0;
        error.networkError = true;
        throw error;
      }
      return { allowed_pages: ['inbound'] };
    }
    return { pallet_groups: [group('g1')], total: 1, limit: 200, offset: 0 };
  }, {
    session: { warehouseId: 1, user: { role: 'RECEIVER' } },
  });
  await loadResult;
  assert.equal(page.data.canUse, false);
  assert.equal(page.data.permissionLoading, false);
  assert.equal(page.data.permissionRetryable, true);
  assert.match(page.data.error, /未能确认.*权限/);
  assert.deepEqual(calls.map((item) => item.path), ['/auth/me']);

  mode = 'network';
  await page.onRetry();
  assert.equal(page.data.canUse, false);
  assert.equal(page.data.permissionRetryable, true);
  assert.match(page.data.error, /无法确认.*权限/);
  assert.deepEqual(calls.map((item) => item.path), ['/auth/me', '/auth/me']);
  assert.equal(calls.filter((item) => item.method === 'POST').length, 0);

  mode = 'inbound';
  await page.onRetry();
  assert.equal(page.data.canUse, true);
  assert.equal(page.data.error, '');
  assert.equal(page.data.pendingGroups.length, 1);
  assert.equal(calls.filter((item) => item.method === 'POST').length, 0);
});

test('direct receipt page denies a receiver with a confirmed non-inbound grant without business requests', async () => {
  const { page, calls, loadResult } = setupPage((options) => {
    if (options.path === '/auth/me') return { allowed_pages: ['dashboard'] };
    return { pallet_groups: [group('g1')], total: 1, limit: 200, offset: 0 };
  }, {
    session: { warehouseId: 1, user: { role: 'RECEIVER' } },
  });
  await loadResult;
  assert.equal(page.data.canUse, false);
  assert.match(page.data.error, /没有该作业权限/);
  assert.equal(page.data.permissionRetryable, false);
  assert.deepEqual(calls.map((item) => item.path), ['/auth/me']);
  await page.onShow();
  assert.deepEqual(calls.map((item) => item.path), ['/auth/me']);
  assert.equal(calls.filter((item) => item.method === 'POST').length, 0);
});

test('the prewarehouse receipt page stays manual and never adds scan, OCR or photo calls', () => {
  const root = path.resolve(__dirname, '..');
  const js = fs.readFileSync(path.join(root, 'pages/prewarehouse-receipt/index.js'), 'utf8');
  const wxml = fs.readFileSync(path.join(root, 'pages/prewarehouse-receipt/index.wxml'), 'utf8');
  assert.ok(wxml.includes('type="digit"'));
  assert.ok(wxml.includes('实收数量'));
  assert.ok(wxml.includes('实际库位（必填）'));
  assert.ok(wxml.includes('应收数量合计'));
  assert.ok(wxml.includes('应收数量：'));
  assert.ok(wxml.includes('>应收合计<'));
  assert.ok(wxml.includes('>实收合计<'));
  assert.ok(wxml.includes('{{success.listed_quantity_total_text}}'));
  assert.ok(wxml.includes('{{success.actual_quantity_total_text}}'));
  for (const forbidden of ['清单', '库存', '差异', '累计出库', 'inventory_quantity', 'difference_quantity', 'outbound_quantity']) {
    assert.equal(wxml.includes(forbidden), false, `WXML still contains ${forbidden}`);
  }
  assert.equal(js.includes('inventory_quantity'), false);
  assert.equal(js.includes('difference_quantity'), false);
  assert.ok(wxml.includes('value="{{actualStorageLocation}}"'));
  assert.equal(js.includes('scanCode'), false);
  assert.equal(js.includes('chooseMedia'), false);
  assert.equal(js.includes('uploadFile'), false);
  assert.equal(wxml.includes('扫一扫'), false);
  assert.equal(js.includes('OCR'), false);
});

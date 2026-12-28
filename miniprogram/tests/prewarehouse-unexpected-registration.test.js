const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildUnexpectedReceiptPayload,
  buildUnexpectedReceiptsPath,
  decorateSessionPayload,
  describeUnexpectedReceiptError,
  shouldRefreshUnexpectedSession,
  unexpectedFieldFromError,
  validateUnexpectedReceiptForm,
} = require('../utils/prewarehouse-count');
const {
  installMock,
  instantiate,
  loadPage,
} = require('./page-harness');

const BASE = '/shipyard/prewarehouse/drawing-counting';
const NOTES_PATH = `${BASE}/delivery-notes`;
const SESSION_ID = '00000000-0000-4000-8000-000000000191';
const OTHER_SESSION_ID = '00000000-0000-4000-8000-000000000192';
const UNEXPECTED_SUFFIX = '/unexpected-receipts';
const ACCESS = {
  warehouseId: 11,
  user: {
    role: 'RECEIVER',
    allowed_pages: ['dashboard', 'inbound'],
  },
};

function clone(value) {
  return JSON.parse(JSON.stringify(value));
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

function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

function requestError(statusCode, code, message = '', extra = {}) {
  const error = new Error(message || code);
  error.statusCode = statusCode;
  error.code = code;
  error.response = {
    statusCode,
    data: { error: code, message, ...extra },
  };
  return error;
}

function networkError() {
  const error = new Error('socket hang up');
  error.statusCode = 0;
  error.networkError = true;
  return error;
}

function urlOf(options) {
  return new URL(`http://localhost${options.path}`);
}

function methodOf(options) {
  return String(options.method || 'GET').toUpperCase();
}

function rawReceipt(overrides = {}) {
  return {
    receipt_id: '00000000-0000-4000-8000-000000000291',
    event_id: 'EVT-U-OLD',
    target_kind: 'MANUAL',
    ship_no: 'H-A',
    pallet_no: null,
    drawing_no: null,
    item_name: '历史计划外物资',
    material_spec: '规格旧',
    actual_quantity: '1.25',
    actual_storage_location: 'Z-01',
    recorded_by: 'tester',
    recorded_at: '2026-12-28T01:00:00Z',
    ...overrides,
  };
}

function makeSession(open = true) {
  return {
    session_id: SESSION_ID,
    warehouse_id: 11,
    delivery_note_no: 'DN-U-191',
    status: open ? 'OPEN' : 'CLOSED',
    ship_nos: ['H-A'],
    bucket_total: 1,
    bucket_registered: 0,
    bucket_unregistered: 1,
    line_total: 1,
    opened_by: 'opener',
    opened_at: '2026-12-28T00:00:00Z',
    closed_by: open ? null : 'closer',
    closed_at: open ? null : '2026-12-28T03:00:00Z',
  };
}

function makeState({ open = true, receipts = [] } = {}) {
  return {
    detail: {
      session: makeSession(open),
      targets: [{
        target_kind: 'PALLET',
        ship_no: 'H-A',
        pallet_no: 'P-NORMAL',
        drawing_no: null,
        item_name: null,
        full_quantity: '1',
        buckets: [{
          material_spec: '正常规格',
          listed_quantity: '1',
          item_names: ['正常件'],
          drawing_nos: ['D-NORMAL'],
          registered: false,
        }],
      }],
      registrations: [],
      unexpected_receipts: clone(receipts),
    },
    photoSeq: 0,
    receiptSeq: 0,
    unexpectedHandler: null,
    getSessionHandler: null,
    uploadHandler: null,
  };
}

function recordUnexpected(state, payload) {
  state.receiptSeq += 1;
  const receipt = {
    receipt_id: `00000000-0000-4000-8000-${String(1900 + state.receiptSeq).padStart(12, '0')}`,
    event_id: `EVT-U-${state.receiptSeq}`,
    target_kind: payload.target_kind,
    ship_no: payload.ship_no,
    pallet_no: payload.target_kind === 'PALLET' ? payload.pallet_no : null,
    drawing_no: payload.target_kind === 'DRAWING' ? payload.drawing_no : null,
    item_name: payload.target_kind === 'MANUAL' ? payload.item_name : null,
    material_spec: Object.hasOwn(payload, 'material_spec') ? payload.material_spec : null,
    actual_quantity: payload.actual_quantity,
    actual_storage_location: payload.actual_storage_location,
    recorded_by: 'tester',
    recorded_at: '2026-12-28T05:30:00Z',
  };
  state.detail.unexpected_receipts.push(clone(receipt));
  return {
    ...clone(state.detail),
    unexpected_receipt: clone(receipt),
    reason: 'unexpected_registered',
  };
}

function uploadPhoto(state) {
  state.photoSeq += 1;
  const photo = {
    photo_id: `00000000-0000-4000-8000-${String(2900 + state.photoSeq).padStart(12, '0')}`,
    session_id: SESSION_ID,
    file_name: `计划外-${state.photoSeq}.jpg`,
    content_type: 'image/jpeg',
    created_at: '2026-12-28T05:00:00Z',
  };
  return {
    photo: clone(photo),
    recognition: {
      status: 'UNREADABLE',
      fields: {
        drawing_no: '',
        ship_no: '',
        pallet_no: '',
        pallet_description: '',
        label_quantity: '',
      },
    },
  };
}

function makeBackend(state) {
  const handler = async (options) => {
    const url = urlOf(options);
    const method = methodOf(options);
    if (url.pathname === NOTES_PATH && method === 'GET') {
      const warehouseId = Number(url.searchParams.get('warehouse_id'));
      if (warehouseId === Number(state.detail.session.warehouse_id)) {
        return {
          warehouse_id: warehouseId,
          delivery_notes: [clone(state.detail.session)],
          total: 1,
        };
      }
      return { warehouse_id: warehouseId, delivery_notes: [], total: 0 };
    }
    if (url.pathname === `${BASE}/sessions/${SESSION_ID}` && method === 'GET') {
      if (state.getSessionHandler) {
        const custom = await state.getSessionHandler(options, state);
        if (custom !== undefined) return custom;
      }
      return clone(state.detail);
    }
    if (url.pathname === `${BASE}/sessions/${SESSION_ID}${UNEXPECTED_SUFFIX}`
      && method === 'POST') {
      if (state.unexpectedHandler) {
        return state.unexpectedHandler(options, state);
      }
      return recordUnexpected(state, options.data || {});
    }
    throw new Error(`unexpected request ${method} ${options.path}`);
  };
  handler.handleUpload = async (options) => {
    const url = urlOf(options);
    if (url.pathname !== `${BASE}/sessions/${SESSION_ID}/label-photos`) {
      throw new Error(`unexpected upload ${options.path}`);
    }
    if (state.uploadHandler) return state.uploadHandler(options, state);
    return uploadPhoto(state);
  };
  return handler;
}

function setupPage(state, { session = ACCESS, chooseMedia } = {}) {
  const calls = [];
  const uploads = [];
  const savedSessions = [];
  let currentSession = session;
  let activeChooseMedia = chooseMedia || (async () => ({
    tempFiles: [{ tempFilePath: '/tmp/plan-outside-1.jpg' }],
  }));
  const handler = makeBackend(state);
  installMock('utils/session.js', {
    requireSession: () => currentSession,
    saveSession: (next) => {
      savedSessions.push(next);
      currentSession = next;
      return next;
    },
    clearSession: () => {},
  });
  installMock('utils/request.js', {
    request: async (options) => {
      calls.push(options);
      return handler(options);
    },
    upload: async (options) => {
      uploads.push(options);
      return handler.handleUpload(options);
    },
  });
  let stopPullDownCount = 0;
  global.wx = {
    navigateTo: () => {},
    reLaunch: () => {},
    showToast: () => {},
    stopPullDownRefresh: () => {
      stopPullDownCount += 1;
    },
    nextTick: (callback) => callback(),
    chooseMedia: async (options) => activeChooseMedia(options),
  };
  const page = instantiate(loadPage('pages/prewarehouse-count/index.js'));
  page.onLoad();
  return {
    page,
    state,
    calls,
    uploads,
    savedSessions,
    stopPullDownCount: () => stopPullDownCount,
    setSession: (next) => {
      currentSession = next;
    },
    setHandler: (_next) => {},
    setChooseMedia: (next) => {
      activeChooseMedia = next;
    },
  };
}

async function openWorkbench(context) {
  await context.page.onShow();
  await context.page.onDeliveryNoteTap({
    currentTarget: { dataset: { note: context.state.detail.session.delivery_note_no } },
  });
  return context;
}

function input(page, field, value) {
  page.onUnexpectedFieldInput({
    currentTarget: { dataset: { field } },
    detail: { value },
  });
}

function kind(page, value) {
  page.onUnexpectedKindTap({ currentTarget: { dataset: { kind: value } } });
}

function fillValidPallet(page, overrides = {}) {
  const values = {
    ship_no: ' H-A ',
    pallet_no: ' P-UNEXP-1 ',
    material_spec: ' 计划外规格 ',
    actual_quantity: ' +2.5000 ',
    actual_storage_location: ' X-191 ',
    ...overrides,
  };
  for (const [field, value] of Object.entries(values)) input(page, field, value);
}

function unexpectedPosts(calls) {
  return calls.filter((call) => (
    methodOf(call) === 'POST' && String(call.path).endsWith(UNEXPECTED_SUFFIX)
  ));
}

function sessionGets(calls) {
  return calls.filter((call) => (
    methodOf(call) === 'GET'
    && String(call.path) === buildSessionPaths(SESSION_ID)
  ));
}

function buildSessionPaths(sessionId) {
  return `${BASE}/sessions/${sessionId}`;
}

test('unexpected form validation enforces required trims slashes lengths decimal bounds and photo shape', () => {
  const base = {
    target_kind: 'PALLET',
    ship_no: ' H-A ',
    pallet_no: ' P-1 ',
    drawing_no: ' D-STALE ',
    item_name: ' STALE ITEM ',
    material_spec: ' 规格甲 ',
    actual_quantity: ' +2.5000 ',
    actual_storage_location: ' A-01 ',
    label_photo_ids: [],
  };
  assert.equal(validateUnexpectedReceiptForm(base).ok, true);
  const fields = (form) => validateUnexpectedReceiptForm(form).errors.map((item) => item.field);

  assert.ok(fields({ ...base, target_kind: 'OTHER' }).includes('target_kind'));
  assert.ok(fields({ ...base, ship_no: '   ' }).includes('ship_no'));
  assert.ok(fields({ ...base, pallet_no: '  ' }).includes('pallet_no'));
  assert.ok(fields({ ...base, pallet_no: '/' }).includes('pallet_no'));
  assert.ok(fields({ ...base, target_kind: 'DRAWING', pallet_no: '', drawing_no: '／' }).includes('drawing_no'));
  assert.ok(fields({ ...base, target_kind: 'MANUAL', pallet_no: '', drawing_no: '', item_name: '/' }).includes('item_name'));
  assert.ok(fields({ ...base, ship_no: 'H\u0000A' }).includes('ship_no'));

  assert.equal(validateUnexpectedReceiptForm({ ...base, ship_no: '船'.repeat(255) }).ok, true);
  assert.ok(fields({ ...base, ship_no: '船'.repeat(256) }).includes('ship_no'));
  assert.equal(validateUnexpectedReceiptForm({ ...base, pallet_no: 'P'.repeat(128) }).ok, true);
  assert.ok(fields({ ...base, pallet_no: 'P'.repeat(129) }).includes('pallet_no'));
  assert.equal(validateUnexpectedReceiptForm({ ...base, target_kind: 'DRAWING', pallet_no: '', drawing_no: 'D'.repeat(255) }).ok, true);
  assert.ok(fields({ ...base, target_kind: 'DRAWING', pallet_no: '', drawing_no: 'D'.repeat(256) }).includes('drawing_no'));
  assert.equal(validateUnexpectedReceiptForm({ ...base, target_kind: 'MANUAL', pallet_no: '', drawing_no: '', item_name: '品'.repeat(500) }).ok, true);
  assert.ok(fields({ ...base, target_kind: 'MANUAL', pallet_no: '', drawing_no: '', item_name: '品'.repeat(501) }).includes('item_name'));
  assert.equal(validateUnexpectedReceiptForm({ ...base, material_spec: '规'.repeat(500) }).ok, true);
  assert.ok(fields({ ...base, material_spec: '规'.repeat(501) }).includes('material_spec'));
  assert.equal(validateUnexpectedReceiptForm({ ...base, actual_storage_location: '库'.repeat(255) }).ok, true);
  assert.ok(fields({ ...base, actual_storage_location: '库'.repeat(256) }).includes('actual_storage_location'));

  for (const invalid of ['', '0', '0.0000', '-1', '-0.1', '1.00001', 'abc', '999999999999999']) {
    assert.ok(fields({ ...base, actual_quantity: invalid }).includes('actual_quantity'), invalid);
  }
  for (const valid of ['0.0001', '+0.1', '.5', '99999999999999.9999']) {
    assert.equal(validateUnexpectedReceiptForm({ ...base, actual_quantity: valid }).ok, true, valid);
  }
  assert.equal(validateUnexpectedReceiptForm({ ...base, material_spec: '' }).ok, true);
  assert.ok(fields({ ...base, label_photo_ids: 'p1' }).includes('label_photo_ids'));
  assert.ok(fields({ ...base, label_photo_ids: ['p1', ' p1 '] }).includes('label_photo_ids'));
  assert.ok(fields({ ...base, label_photo_ids: ['p1', ' '] }).includes('label_photo_ids'));
});

test('unexpected payload is trimmed and only sends the current type plus non-empty optional fields', () => {
  const base = {
    target_kind: 'PALLET',
    ship_no: ' H-A ',
    pallet_no: ' P-1 ',
    drawing_no: ' D-STALE ',
    item_name: ' STALE ITEM ',
    material_spec: ' 规格甲 ',
    actual_quantity: ' +2.5000 ',
    actual_storage_location: ' A-01 ',
    label_photo_ids: [' p1 ', 'p1', 'p2', ' '],
  };
  assert.deepEqual(buildUnexpectedReceiptPayload(base), {
    target_kind: 'PALLET',
    ship_no: 'H-A',
    pallet_no: 'P-1',
    material_spec: '规格甲',
    actual_quantity: '2.5000',
    actual_storage_location: 'A-01',
    label_photo_ids: ['p1', 'p2'],
  });
  const pallet = buildUnexpectedReceiptPayload({ ...base, material_spec: '   ', label_photo_ids: [] });
  assert.equal(Object.hasOwn(pallet, 'material_spec'), false);
  assert.equal(Object.hasOwn(pallet, 'drawing_no'), false);
  assert.equal(Object.hasOwn(pallet, 'item_name'), false);
  assert.deepEqual(pallet.label_photo_ids, []);
  assert.equal(Object.hasOwn(pallet, 'client_request_id'), false);

  const drawing = buildUnexpectedReceiptPayload({
    ...base,
    target_kind: 'DRAWING',
    pallet_no: ' P-STALE ',
    item_name: ' STALE ',
    drawing_no: ' D-OK ',
  });
  assert.deepEqual(drawing, {
    target_kind: 'DRAWING',
    ship_no: 'H-A',
    drawing_no: 'D-OK',
    material_spec: '规格甲',
    actual_quantity: '2.5000',
    actual_storage_location: 'A-01',
    label_photo_ids: ['p1', 'p2'],
  });
  const manual = buildUnexpectedReceiptPayload({
    ...base,
    target_kind: 'MANUAL',
    pallet_no: ' P-STALE ',
    drawing_no: ' D-STALE ',
    item_name: ' 现场物资 ',
  });
  assert.deepEqual(manual, {
    target_kind: 'MANUAL',
    ship_no: 'H-A',
    item_name: '现场物资',
    material_spec: '规格甲',
    actual_quantity: '2.5000',
    actual_storage_location: 'A-01',
    label_photo_ids: ['p1', 'p2'],
  });
  assert.equal(
    buildUnexpectedReceiptsPath(' id/with space '),
    `${BASE}/sessions/id%2Fwith%20space${UNEXPECTED_SUFFIX}`,
  );
});

test('unexpected receipts decorate independently and expose backend conflict and photo diagnostics', () => {
  const payload = decorateSessionPayload({
    session: makeSession(true),
    targets: [],
    registrations: [],
    unexpected_receipts: [rawReceipt()],
  });
  assert.equal(payload.registrations.length, 0);
  assert.equal(payload.unexpectedReceipts.length, 1);
  const receipt = payload.unexpectedReceipts[0];
  assert.equal(receipt.target_kind_label, '无图号/无托盘物资');
  assert.equal(receipt.object_text, '物资 历史计划外物资');
  assert.equal(receipt.ship_no_text, 'H-A');
  assert.equal(receipt.material_spec_text, '规格旧');
  assert.equal(receipt.actual_quantity_text, '1.25');
  assert.equal(receipt.actual_storage_location_text, 'Z-01');
  assert.equal(receipt.recorded_by_text, 'tester');
  assert.notEqual(receipt.recorded_at_text, '—');
  const empty = decorateSessionPayload({ unexpected_receipts: [{ ...rawReceipt(), material_spec: null }] });
  assert.equal(empty.unexpectedReceipts[0].material_spec_text, '未填规格');

  const normalConflict = requestError(
    409,
    'prewarehouse_inbound_exception_conflict',
    '该桶已有预期记录',
    { reason: 'USE_NORMAL_REGISTRATION' },
  );
  const normalText = describeUnexpectedReceiptError(normalConflict);
  assert.match(normalText, /已有预期/);
  assert.match(normalText, /该桶已有预期记录/);
  assert.equal(shouldRefreshUnexpectedSession(normalConflict), true);
  const duplicate = requestError(
    409,
    'prewarehouse_inbound_exception_conflict',
    '',
    { reason: 'UNEXPECTED_RECEIPT_ALREADY_EXISTS' },
  );
  assert.match(describeUnexpectedReceiptError(duplicate), /已经登记实收/);

  const photoError = requestError(
    422,
    'prewarehouse_inbound_exception_invalid',
    '计划外到货照片校验失败，整条未写入',
    {
      field: 'label_photo_ids[0]',
      diagnostics: [{
        code: 'LABEL_PHOTO_ALREADY_BOUND',
        message: '照片已经绑定到另一条登记，不能挪走',
        photo_id: 'p1',
      }],
    },
  );
  const photoText = describeUnexpectedReceiptError(photoError);
  assert.match(photoText, /计划外到货照片校验失败/);
  assert.match(photoText, /照片已经绑定到另一条登记/);
  assert.equal(unexpectedFieldFromError(photoError), 'label_photo_ids');
  assert.equal(shouldRefreshUnexpectedSession(photoError), true);
  const fieldError = requestError(
    422,
    'prewarehouse_inbound_exception_invalid',
    'actual_quantity 必须大于 0',
    { field: 'actual_quantity' },
  );
  assert.equal(unexpectedFieldFromError(fieldError), 'actual_quantity');
  assert.match(describeUnexpectedReceiptError(networkError()), /网络连接失败/);
  assert.equal(shouldRefreshUnexpectedSession(networkError()), false);
  const missing = requestError(
    404,
    'prewarehouse_drawing_count_session_not_found',
    '前置仓图号清点会话不存在',
  );
  assert.equal(shouldRefreshUnexpectedSession(missing), true);
  assert.match(describeUnexpectedReceiptError(missing), /清点会话不存在/);
});

test('CLOSED workbench only shows existing unexpected history and exposes no unexpected write action', async () => {
  const state = makeState({ open: false, receipts: [rawReceipt()] });
  const context = setupPage(state);
  await openWorkbench(context);
  assert.equal(context.page.data.countSession.is_closed, true);
  assert.equal(context.page.data.unexpectedReceipts.length, 1);
  assert.equal(context.page.data.unexpectedReceipts[0].object_text, '物资 历史计划外物资');
  assert.equal(context.page.data.unexpectedReceipts[0].actual_storage_location_text, 'Z-01');
  const before = context.calls.length;
  context.page.openUnexpectedForm();
  context.page.onUnexpectedKindTap({ currentTarget: { dataset: { kind: 'DRAWING' } } });
  await context.page.submitUnexpectedReceipt();
  assert.equal(context.page.data.unexpectedFormOpen, false);
  assert.equal(context.calls.length, before);
  assert.equal(unexpectedPosts(context.calls).length, 0);
});

test('no warehouse or no inbound permission has no unexpected write entry', async () => {
  for (const session of [
    { ...ACCESS, warehouseId: '' },
    { ...ACCESS, user: { role: 'VIEWER', allowed_pages: ['inbound'] } },
    { ...ACCESS, user: { role: 'RECEIVER', allowed_pages: ['dashboard'] } },
  ]) {
    const context = setupPage(makeState(), { session });
    await context.page.onShow();
    assert.equal(context.page.data.canUse, false);
    assert.equal(context.page.data.unexpectedFormOpen, false);
    context.page.openUnexpectedForm();
    assert.equal(context.page.data.unexpectedFormOpen, false);
    assert.equal(context.calls.length, 0);
  }
});

test('type switching clears other type values, keeps common draft and photos, and submits only the current type', async () => {
  const state = makeState();
  const context = setupPage(state);
  await openWorkbench(context);
  context.page.openUnexpectedForm();
  input(context.page, 'ship_no', ' H-A ');
  input(context.page, 'pallet_no', ' P-OLD ');
  input(context.page, 'item_name', ' OLD ITEM ');
  input(context.page, 'material_spec', ' 规格新 ');
  input(context.page, 'actual_quantity', ' 3.2500 ');
  input(context.page, 'actual_storage_location', ' B-02 ');
  await context.page.onTakeUnexpectedPhoto();
  assert.equal(context.page.data.unexpectedPhotos.length, 1);

  kind(context.page, 'DRAWING');
  assert.equal(context.page.data.unexpectedForm.target_kind, 'DRAWING');
  assert.equal(context.page.data.unexpectedForm.pallet_no, '');
  assert.equal(context.page.data.unexpectedForm.drawing_no, '');
  assert.equal(context.page.data.unexpectedForm.item_name, '');
  assert.equal(context.page.data.unexpectedForm.ship_no, ' H-A ');
  assert.equal(context.page.data.unexpectedForm.material_spec, ' 规格新 ');
  assert.equal(context.page.data.unexpectedForm.actual_quantity, ' 3.2500 ');
  assert.equal(context.page.data.unexpectedForm.actual_storage_location, ' B-02 ');
  assert.equal(context.page.data.unexpectedPhotos.length, 1);

  kind(context.page, 'MANUAL');
  input(context.page, 'item_name', ' STALE ITEM ');
  kind(context.page, 'DRAWING');
  assert.equal(context.page.data.unexpectedForm.item_name, '');
  input(context.page, 'drawing_no', ' D-UNEXP-9 ');
  await context.page.submitUnexpectedReceipt();

  const posts = unexpectedPosts(context.calls);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].path, `${BASE}/sessions/${SESSION_ID}${UNEXPECTED_SUFFIX}`);
  assert.equal(context.page.data.unexpectedReceipts.length, 1);
  assert.deepEqual(posts[0].data, {
    target_kind: 'DRAWING',
    ship_no: 'H-A',
    drawing_no: 'D-UNEXP-9',
    material_spec: '规格新',
    actual_quantity: '3.2500',
    actual_storage_location: 'B-02',
    label_photo_ids: ['00000000-0000-4000-8000-000000002901'],
  });
  assert.equal(context.page.data.unexpectedFormOpen, false);
  assert.equal(context.page.data.unexpectedPhotos.length, 0);
});

test('frontend validation locates every invalid field and sends zero POST; cancel clears local draft only', async () => {
  const state = makeState();
  const context = setupPage(state);
  await openWorkbench(context);
  context.page.openUnexpectedForm();
  input(context.page, 'ship_no', '   ');
  input(context.page, 'pallet_no', '／');
  input(context.page, 'material_spec', '规'.repeat(501));
  input(context.page, 'actual_quantity', '0');
  input(context.page, 'actual_storage_location', '  ');
  const before = context.calls.length;
  await context.page.submitUnexpectedReceipt();
  assert.equal(unexpectedPosts(context.calls).length, 0);
  assert.equal(context.calls.length, before);
  const errors = context.page.data.unexpectedErrors;
  for (const field of [
    'ship_no',
    'pallet_no',
    'material_spec',
    'actual_quantity',
    'actual_storage_location',
  ]) {
    assert.ok(errors[field], field);
  }
  assert.match(context.page.data.unexpectedFormError, /请修正/);
  assert.equal(context.page.data.unexpectedForm.ship_no, '   ');
  assert.equal(context.page.data.unexpectedForm.actual_quantity, '0');

  context.page.onCancelUnexpectedForm();
  assert.equal(context.page.data.unexpectedFormOpen, false);
  assert.equal(context.page.data.unexpectedForm.ship_no, '');
  assert.equal(context.page.data.unexpectedForm.actual_quantity, '');
  assert.deepEqual(context.page.data.unexpectedErrors, {});
  assert.equal(context.page.data.unexpectedFormError, '');
  assert.equal(context.calls.length, before);
  assert.equal(context.page.data.unexpectedReceipts.length, 0);
});

test('optional photo upload handles cancel and network failure, retries the same file, and binds uploaded photo id', async () => {
  const state = makeState();
  const context = setupPage(state);
  await openWorkbench(context);
  context.page.openUnexpectedForm();
  context.setChooseMedia(async () => {
    const error = new Error('chooseMedia:fail cancel');
    error.errMsg = 'chooseMedia:fail cancel';
    throw error;
  });
  await context.page.onTakeUnexpectedPhoto();
  assert.equal(context.uploads.length, 0);
  assert.equal(context.page.data.unexpectedUploading, false);
  assert.equal(context.page.data.unexpectedUploadError, '');
  assert.equal(context.page.data.unexpectedPhotos.length, 0);

  context.setChooseMedia(async () => ({
    tempFiles: [{ tempFilePath: '/tmp/plan-outside-retry.jpg' }],
  }));
  state.uploadHandler = async () => {
    throw networkError();
  };
  await context.page.onTakeUnexpectedPhoto();
  assert.equal(context.uploads.length, 1);
  assert.equal(context.page.data.unexpectedUploading, false);
  assert.match(context.page.data.unexpectedUploadError, /网络连接失败/);
  assert.equal(context.page.data.unexpectedPendingPhotoPath, '/tmp/plan-outside-retry.jpg');
  assert.equal(context.page.data.unexpectedPhotos.length, 0);
  assert.equal(context.page.data.unexpectedFormOpen, true);

  state.uploadHandler = null;
  await context.page.onRetryUnexpectedPhoto();
  assert.equal(context.uploads.length, 2);
  assert.equal(context.uploads[1].filePath, '/tmp/plan-outside-retry.jpg');
  assert.equal(context.page.data.unexpectedPendingPhotoPath, '');
  assert.equal(context.page.data.unexpectedUploadError, '');
  assert.equal(context.page.data.unexpectedPhotos.length, 1);
  assert.equal(context.page.data.unexpectedPhotos[0].photo_id, '00000000-0000-4000-8000-000000002901');
});

test('201 refreshes the workbench, adds only the unexpected row, clears its draft, and keeps normal counts and draft', async () => {
  const state = makeState();
  const context = setupPage(state);
  await openWorkbench(context);
  const page = context.page;
  page.selectScope({
    entry_mode: 'PALLET',
    target_kind: 'PALLET',
    ship_no: 'H-A',
    selection_key: 'P-NORMAL',
  }, { prefillQuantity: '1' });
  const normalSnapshot = {
    selectedScope: clone(page.data.selectedScope),
    bucketRows: clone(page.data.bucketRows),
    reportedQuantity: page.data.reportedQuantity,
    draftPhotos: clone(page.data.draftPhotos),
    registrations: clone(page.data.registrations),
    targets: clone(page.data.targets),
    bucket_registered: page.data.countSession.bucket_registered,
    bucket_unregistered: page.data.countSession.bucket_unregistered,
  };
  assert.ok(normalSnapshot.selectedScope);

  page.openUnexpectedForm();
  fillValidPallet(page);
  await page.onTakeUnexpectedPhoto();
  await page.submitUnexpectedReceipt();

  assert.equal(state.detail.unexpected_receipts.length, 1);
  assert.equal(page.data.registrations.length, 0);
  assert.equal(page.data.unexpectedReceipts.length, 1);
  const receipt = page.data.unexpectedReceipts[0];
  assert.equal(receipt.target_kind_label, '托盘');
  assert.equal(receipt.object_text, '托盘 P-UNEXP-1');
  assert.equal(receipt.ship_no_text, 'H-A');
  assert.equal(receipt.material_spec_text, '计划外规格');
  assert.equal(receipt.actual_quantity_text, '2.5');
  assert.equal(receipt.actual_storage_location_text, 'X-191');
  assert.equal(receipt.recorded_by_text, 'tester');
  assert.ok(receipt.recorded_at_text);
  assert.equal(page.data.unexpectedFormOpen, false);
  assert.equal(page.data.unexpectedForm.ship_no, '');
  assert.equal(page.data.unexpectedPhotos.length, 0);
  assert.equal(page.data.unexpectedSuccess.includes('成功'), true);
  assert.equal(page.data.unexpectedSubmitError, '');
  assert.equal(page.data.unexpectedSubmitting, false);
  assert.equal(context.state.detail.session.bucket_registered, normalSnapshot.bucket_registered);
  assert.equal(context.state.detail.session.bucket_unregistered, normalSnapshot.bucket_unregistered);
  assert.deepEqual(page.data.registrations, normalSnapshot.registrations);
  assert.deepEqual(page.data.targets, normalSnapshot.targets);
  assert.deepEqual(page.data.selectedScope, normalSnapshot.selectedScope);
  assert.deepEqual(page.data.bucketRows, normalSnapshot.bucketRows);
  assert.equal(page.data.reportedQuantity, normalSnapshot.reportedQuantity);
  assert.deepEqual(page.data.draftPhotos, normalSnapshot.draftPhotos);
});

test('returning to an active session refreshes unexpected history while preserving form values and photos', async () => {
  const state = makeState();
  const context = setupPage(state);
  await openWorkbench(context);
  const page = context.page;
  page.openUnexpectedForm();
  input(page, 'ship_no', ' H-A ');
  input(page, 'pallet_no', ' P-DRAFT ');
  input(page, 'material_spec', ' 草稿规格 ');
  input(page, 'actual_quantity', ' 4.5 ');
  input(page, 'actual_storage_location', ' D-01 ');
  await page.onTakeUnexpectedPhoto();
  state.detail.unexpected_receipts.push(rawReceipt({ item_name: '刷新后看到的计划外物资' }));
  await page.onShow();
  assert.equal(page.data.unexpectedReceipts.length, 1);
  assert.equal(page.data.unexpectedReceipts[0].item_name, '刷新后看到的计划外物资');
  assert.equal(page.data.unexpectedFormOpen, true);
  assert.deepEqual(page.data.unexpectedForm, {
    target_kind: 'PALLET',
    ship_no: ' H-A ',
    pallet_no: ' P-DRAFT ',
    drawing_no: '',
    item_name: '',
    material_spec: ' 草稿规格 ',
    actual_quantity: ' 4.5 ',
    actual_storage_location: ' D-01 ',
  });
  assert.equal(page.data.unexpectedPhotos.length, 1);
  assert.equal(page.data.registrations.length, 0);
  assert.equal(page.data.countSession.bucket_unregistered, 1);
});

test('network failure keeps the full form and photo, does not auto retry, and a manual retry sends the same strict body', async () => {
  const state = makeState();
  const context = setupPage(state);
  await openWorkbench(context);
  const page = context.page;
  page.openUnexpectedForm();
  fillValidPallet(page);
  await page.onTakeUnexpectedPhoto();
  const photoId = page.data.unexpectedPhotos[0].photo_id;
  const baselineGets = sessionGets(context.calls).length;
  let attempts = 0;
  state.unexpectedHandler = async (options) => {
    attempts += 1;
    if (attempts === 1) throw networkError();
    return recordUnexpected(state, options.data);
  };
  await page.submitUnexpectedReceipt();
  assert.equal(unexpectedPosts(context.calls).length, 1);
  assert.equal(sessionGets(context.calls).length, baselineGets);
  assert.equal(page.data.unexpectedFormOpen, true);
  assert.equal(page.data.unexpectedSubmitting, false);
  assert.equal(page.data.unexpectedSuccess, '');
  assert.match(page.data.unexpectedSubmitError, /网络连接失败/);
  assert.equal(page.data.unexpectedForm.ship_no, ' H-A ');
  assert.equal(page.data.unexpectedForm.pallet_no, ' P-UNEXP-1 ');
  assert.equal(page.data.unexpectedPhotos.length, 1);
  assert.equal(page.data.unexpectedPhotos[0].photo_id, photoId);
  await tick();
  assert.equal(unexpectedPosts(context.calls).length, 1);

  await page.submitUnexpectedReceipt();
  assert.equal(unexpectedPosts(context.calls).length, 2);
  assert.deepEqual(unexpectedPosts(context.calls)[0].data, unexpectedPosts(context.calls)[1].data);
  assert.equal(Object.hasOwn(unexpectedPosts(context.calls)[0].data, 'client_request_id'), false);
  assert.deepEqual(unexpectedPosts(context.calls)[0].data.label_photo_ids, [photoId]);
  assert.equal(page.data.unexpectedReceipts.length, 1);
  assert.equal(page.data.unexpectedFormOpen, false);
  assert.equal(page.data.unexpectedSubmitError, '');
});

test('unexpected submit locks double tap while the first request is pending', async () => {
  const state = makeState();
  const context = setupPage(state);
  await openWorkbench(context);
  const page = context.page;
  page.openUnexpectedForm();
  fillValidPallet(page);
  const gate = deferred();
  let payload = null;
  state.unexpectedHandler = async (options) => {
    payload = clone(options.data);
    return gate.promise;
  };
  const first = page.submitUnexpectedReceipt();
  const second = page.submitUnexpectedReceipt();
  assert.equal(page.data.unexpectedSubmitting, true);
  assert.equal(unexpectedPosts(context.calls).length, 1);
  await second;
  gate.resolve(recordUnexpected(state, payload));
  await first;
  assert.equal(unexpectedPosts(context.calls).length, 1);
  assert.equal(page.data.unexpectedReceipts.length, 1);
  assert.equal(page.data.unexpectedSubmitting, false);
});

test('409 expected-bucket and duplicate conflicts show readable reasons and refresh once without success or normal-registration fallback', async () => {
  const state = makeState();
  const context = setupPage(state);
  await openWorkbench(context);
  const page = context.page;
  page.openUnexpectedForm();
  fillValidPallet(page);
  const baselineGets = sessionGets(context.calls).length;
  state.unexpectedHandler = async () => {
    throw requestError(
      409,
      'prewarehouse_inbound_exception_conflict',
      '该桶已有预期记录',
      { reason: 'USE_NORMAL_REGISTRATION' },
    );
  };
  await page.submitUnexpectedReceipt();
  assert.equal(unexpectedPosts(context.calls).length, 1);
  assert.equal(sessionGets(context.calls).length, baselineGets + 1);
  assert.match(page.data.unexpectedSubmitError, /已有预期/);
  assert.match(page.data.unexpectedSubmitError, /该桶已有预期记录/);
  assert.equal(page.data.unexpectedFormOpen, true);
  assert.equal(page.data.unexpectedForm.pallet_no, ' P-UNEXP-1 ');
  assert.equal(page.data.unexpectedReceipts.length, 0);
  assert.equal(page.data.unexpectedSuccess, '');
  assert.equal(page.data.sessionStale, false);
  assert.equal(page.data.registrations.length, 0);
  assert.equal(context.calls.some((call) => String(call.path).endsWith('/registrations')), false);

  state.unexpectedHandler = async () => {
    state.detail.unexpected_receipts.push(rawReceipt({
      receipt_id: '00000000-0000-4000-8000-000000000292',
      target_kind: 'PALLET',
      pallet_no: 'P-UNEXP-1',
      item_name: null,
      material_spec: '计划外规格',
      actual_quantity: '2.5000',
      actual_storage_location: 'X-191',
    }));
    throw requestError(
      409,
      'prewarehouse_inbound_exception_conflict',
      '该计划外桶已经登记实收，不能覆盖',
      { reason: 'UNEXPECTED_RECEIPT_ALREADY_EXISTS' },
    );
  };
  await page.submitUnexpectedReceipt();
  assert.equal(unexpectedPosts(context.calls).length, 2);
  assert.match(page.data.unexpectedSubmitError, /已经登记实收/);
  assert.equal(page.data.unexpectedReceipts.length, 1);
  assert.equal(page.data.unexpectedReceipts[0].object_text, '托盘 P-UNEXP-1');
  assert.equal(page.data.unexpectedFormOpen, true);
  assert.equal(page.data.unexpectedForm.pallet_no, ' P-UNEXP-1 ');
  assert.equal(page.data.unexpectedSuccess, '');
  assert.equal(page.data.sessionStale, false);
  assert.equal(sessionGets(context.calls).length, baselineGets + 2);
});

test('CLOSED conflict refreshes to read-only history and keeps the backend reason visible', async () => {
  const state = makeState();
  const context = setupPage(state);
  await openWorkbench(context);
  const page = context.page;
  page.openUnexpectedForm();
  fillValidPallet(page);
  state.unexpectedHandler = async () => {
    state.detail.session.status = 'CLOSED';
    state.detail.session.closed_by = 'closer';
    state.detail.session.closed_at = '2026-12-28T06:00:00Z';
    throw requestError(
      409,
      'prewarehouse_drawing_count_session_closed',
      '该送货单清点已结束，不能登记计划外到货',
    );
  };
  await page.submitUnexpectedReceipt();
  assert.equal(unexpectedPosts(context.calls).length, 1);
  assert.equal(page.data.countSession.is_closed, true);
  assert.equal(page.data.unexpectedFormOpen, false);
  assert.equal(page.data.unexpectedPhotos.length, 0);
  assert.equal(page.data.unexpectedForm.pallet_no, '');
  assert.equal(page.data.unexpectedSubmitting, false);
  assert.equal(page.data.sessionStale, false);
  assert.match(page.data.unexpectedSubmitError, /清点已结束/);
  assert.equal(page.data.unexpectedSuccess, '');
});

test('missing session reason triggers one current-session refresh and is never treated as success', async () => {
  const state = makeState();
  const context = setupPage(state);
  await openWorkbench(context);
  const page = context.page;
  page.openUnexpectedForm();
  fillValidPallet(page);
  const baselineGets = sessionGets(context.calls).length;
  state.unexpectedHandler = async () => {
    throw requestError(
      404,
      'prewarehouse_drawing_count_session_not_found',
      '前置仓图号清点会话不存在',
    );
  };
  await page.submitUnexpectedReceipt();
  assert.equal(unexpectedPosts(context.calls).length, 1);
  assert.equal(sessionGets(context.calls).length, baselineGets + 1);
  assert.match(page.data.unexpectedSubmitError, /清点会话不存在/);
  assert.equal(page.data.unexpectedSuccess, '');
  assert.equal(page.data.unexpectedReceipts.length, 0);
  assert.equal(page.data.unexpectedFormOpen, true);
  assert.equal(page.data.unexpectedForm.pallet_no, ' P-UNEXP-1 ');
  assert.equal(page.data.sessionStale, false);
});

test('422 photo diagnostics removes only the unusable photo, preserves other draft fields, refreshes once, and never retries automatically', async () => {
  const state = makeState();
  const context = setupPage(state);
  await openWorkbench(context);
  const page = context.page;
  page.openUnexpectedForm();
  fillValidPallet(page);
  await page.onTakeUnexpectedPhoto();
  const photoId = page.data.unexpectedPhotos[0].photo_id;
  const baselineGets = sessionGets(context.calls).length;
  state.unexpectedHandler = async (options) => {
    assert.deepEqual(options.data.label_photo_ids, [photoId]);
    throw requestError(
      422,
      'prewarehouse_inbound_exception_invalid',
      '计划外到货照片校验失败，整条未写入',
      {
        diagnostics: [{
          code: 'LABEL_PHOTO_ALREADY_BOUND',
          message: '照片已经绑定到另一条登记，不能挪走',
          photo_id: photoId,
        }],
      },
    );
  };
  await page.submitUnexpectedReceipt();
  assert.equal(unexpectedPosts(context.calls).length, 1);
  assert.equal(sessionGets(context.calls).length, baselineGets + 1);
  assert.equal(page.data.unexpectedFormOpen, true);
  assert.equal(page.data.unexpectedPhotos.length, 0);
  assert.equal(page.data.unexpectedForm.ship_no, ' H-A ');
  assert.equal(page.data.unexpectedForm.pallet_no, ' P-UNEXP-1 ');
  assert.equal(page.data.unexpectedForm.actual_quantity, ' +2.5000 ');
  assert.match(page.data.unexpectedSubmitError, /计划外到货照片校验失败/);
  assert.match(page.data.unexpectedSubmitError, /照片已经绑定到另一条登记/);
  assert.match(page.data.unexpectedErrors.label_photo_ids, /移除/);
  assert.equal(page.data.unexpectedSuccess, '');
  assert.equal(page.data.sessionStale, false);
  await tick();
  assert.equal(unexpectedPosts(context.calls).length, 1);
});

test('409 and 422 refresh failure leaves the draft locked as stale until the current session refresh succeeds', async () => {
  const state = makeState();
  const context = setupPage(state);
  await openWorkbench(context);
  const page = context.page;
  page.openUnexpectedForm();
  fillValidPallet(page);
  let failedGet = false;
  state.unexpectedHandler = async () => {
    throw requestError(
      422,
      'prewarehouse_inbound_exception_invalid',
      'actual_quantity 必须大于 0',
      { field: 'actual_quantity' },
    );
  };
  state.getSessionHandler = async () => {
    if (!failedGet) {
      failedGet = true;
      throw networkError();
    }
    return clone(state.detail);
  };
  await page.submitUnexpectedReceipt();
  assert.equal(page.data.unexpectedSubmitting, false);
  assert.equal(page.data.sessionStale, true);
  assert.ok(page.data.sessionError);
  assert.equal(page.data.unexpectedFormOpen, true);
  assert.equal(page.data.unexpectedErrors.actual_quantity, page.data.unexpectedSubmitError);
  const postsBefore = unexpectedPosts(context.calls).length;
  await page.submitUnexpectedReceipt();
  assert.equal(unexpectedPosts(context.calls).length, postsBefore);
  await page.onRetrySession();
  assert.equal(page.data.sessionStale, false);
  assert.equal(page.data.unexpectedFormOpen, true);
  assert.equal(page.data.unexpectedForm.pallet_no, ' P-UNEXP-1 ');
});

test('late unexpected submit responses after unload, warehouse switch, session switch, or close cannot overwrite the page', async () => {
  {
    const state = makeState();
    const context = setupPage(state);
    await openWorkbench(context);
    const page = context.page;
    page.openUnexpectedForm();
    fillValidPallet(page);
    const gate = deferred();
    let payload = null;
    state.unexpectedHandler = async (options) => {
      payload = clone(options.data);
      return gate.promise;
    };
    const pending = page.submitUnexpectedReceipt();
    const beforeUnload = clone(page.data);
    page.onUnload();
    gate.resolve(recordUnexpected(state, payload));
    await pending;
    assert.deepEqual(clone(page.data), beforeUnload);
  }
  {
    const state = makeState();
    const context = setupPage(state);
    await openWorkbench(context);
    const page = context.page;
    page.openUnexpectedForm();
    fillValidPallet(page);
    const gate = deferred();
    let payload = null;
    state.unexpectedHandler = async (options) => {
      payload = clone(options.data);
      return gate.promise;
    };
    const pending = page.submitUnexpectedReceipt();
    context.setSession({ ...ACCESS, warehouseId: 12 });
    await page.onShow();
    gate.resolve(recordUnexpected(state, payload));
    await pending;
    assert.equal(page.data.warehouseId, '12');
    assert.equal(page.data.activeSessionId, '');
    assert.equal(page.data.unexpectedReceipts.length, 0);
    assert.equal(page.data.unexpectedFormOpen, false);
    assert.equal(page.data.unexpectedSuccess, '');
  }
  {
    const state = makeState();
    const context = setupPage(state);
    await openWorkbench(context);
    const page = context.page;
    page.openUnexpectedForm();
    fillValidPallet(page);
    const gate = deferred();
    let payload = null;
    state.unexpectedHandler = async (options) => {
      payload = clone(options.data);
      return gate.promise;
    };
    const pending = page.submitUnexpectedReceipt();
    const other = makeState();
    other.detail.session.session_id = OTHER_SESSION_ID;
    other.detail.session.delivery_note_no = 'DN-U-OTHER';
    page.activateSession(clone(other.detail));
    gate.resolve(recordUnexpected(state, payload));
    await pending;
    assert.equal(page.data.activeSessionId, OTHER_SESSION_ID);
    assert.equal(page.data.unexpectedReceipts.length, 0);
    assert.equal(page.data.unexpectedFormOpen, false);
    assert.equal(page.data.unexpectedSuccess, '');
  }
  {
    const state = makeState();
    const context = setupPage(state);
    await openWorkbench(context);
    const page = context.page;
    page.openUnexpectedForm();
    fillValidPallet(page);
    const gate = deferred();
    let payload = null;
    state.unexpectedHandler = async (options) => {
      payload = clone(options.data);
      return gate.promise;
    };
    const pending = page.submitUnexpectedReceipt();
    const closed = makeState({ open: false, receipts: [rawReceipt()] });
    closed.detail.session.session_id = SESSION_ID;
    page.invalidateAllRequests();
    page.applyClosedPayload(clone(closed.detail));
    gate.resolve(recordUnexpected(state, payload));
    await pending;
    assert.equal(page.data.countSession.is_closed, true);
    assert.equal(page.data.unexpectedReceipts.length, 1);
    assert.equal(page.data.unexpectedFormOpen, false);
    assert.equal(page.data.unexpectedSuccess, '');
    assert.equal(page.data.unexpectedSubmitting, false);
  }
});

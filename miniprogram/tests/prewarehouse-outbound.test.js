const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  allocationSelectionSummary,
  buildConfirmationPayload,
  buildOutboundCandidatesPath,
  buildOutboundConfirmationPath,
  buildOutboundLabelPhotoUploadPath,
  buildOutboundOrderPath,
  buildOutboundOrdersPath,
  canWritePrewarehouseOutbound,
  decorateOutboundCandidate,
  decorateOutboundOrder,
  describeOutboundConflict,
  generateClientRequestId,
  hasPrewarehouseOutboundAccess,
  isValidQuantity,
  quantityToUnits,
  validateSpecAllocations,
} = require('../utils/prewarehouse-outbound');
const {
  installMock,
  instantiate,
  loadPage,
} = require('./page-harness');

const ORDERS_PATH = '/shipyard/prewarehouse/outbound-orders';
const ORDER_ID = 'order-outbound-1';
const L_PALLET = 'line-pallet-1';
const L_SPEC = 'line-spec-2';
const L_DONE = 'line-done-3';
const SESSION_WRITE = {
  warehouseId: 11,
  user: {
    role: 'OUTBOUND',
    allowed_pages: ['dashboard', 'shipyard-outbound'],
  },
};
const SESSION_VIEWER = {
  warehouseId: 11,
  user: {
    role: 'VIEWER',
    allowed_pages: ['shipyard-outbound'],
  },
};

const clone = (value) => JSON.parse(JSON.stringify(value));
const urlOf = (options) => new URL(`http://localhost${options.path}`);
const eventOf = (id) => ({ currentTarget: { dataset: { id } } });
const keyEvent = (key) => ({ currentTarget: { dataset: { key } } });

function makeLine(lineId, overrides = {}) {
  return {
    line_id: lineId,
    order_id: ORDER_ID,
    line_no: 1,
    ship_no: 'H-172',
    pallet_no: null,
    material_spec: '规格甲',
    requested_quantity: '6.0000',
    fulfilled_quantity: '1.0000',
    remaining_quantity: '5.0000',
    status: 'PARTIAL',
    confirmations: [],
    allocations: [],
    ...overrides,
  };
}

const LINE_PALLET = makeLine(L_PALLET, {
  line_no: 1,
  pallet_no: 'P-172',
  material_spec: null,
  requested_quantity: '10.0000',
  fulfilled_quantity: '2.0000',
  remaining_quantity: '8.0000',
});
const LINE_SPEC = makeLine(L_SPEC, {
  line_no: 2,
  ship_no: 'H-SPEC',
  material_spec: '规格乙',
});
const LINE_DONE = makeLine(L_DONE, {
  line_no: 3,
  ship_no: 'H-DONE',
  pallet_no: 'P-DONE',
  requested_quantity: '5.0000',
  fulfilled_quantity: '5.0000',
  remaining_quantity: '0.0000',
  status: 'COMPLETED',
});

const HISTORY_CONFIRMATION = {
  record_id: 'record-old-1',
  order_id: ORDER_ID,
  line_id: L_SPEC,
  mode: 'SPEC',
  client_request_id: 'old-client-key',
  created_by: 'outbound-old',
  created_at: '2026-12-27T03:00:00Z',
  allocations: [
    {
      allocation_id: 'alloc-old-1',
      record_id: 'record-old-1',
      object_type: 'DRAWING',
      object_id: 'obj-old-drawing',
      ship_no: 'H-SPEC',
      pallet_no: null,
      drawing_no: 'DWG-172',
      item_name: null,
      delivery_note_no: 'DN-172',
      material_spec: '规格乙',
      quantity: '1.0000',
    },
  ],
  photos: [{
    photo_id: 'photo-old-1',
    file_name: '旧确认现场.jpg',
    created_at: '2026-12-27T03:00:00Z',
    uploaded_by: 'outbound-old',
  }],
};

function makeDetail(overrides = {}) {
  return {
    order_id: ORDER_ID,
    warehouse_id: 11,
    source_document_no: 'SRC-172',
    status: 'PARTIAL',
    requested_quantity_total: '21.0000',
    fulfilled_quantity_total: '8.0000',
    remaining_quantity_total: '13.0000',
    created_by: 'manager-172',
    created_at: '2026-12-27T02:00:00Z',
    lines: [clone(LINE_PALLET), clone(LINE_SPEC), clone(LINE_DONE)],
    confirmations: [clone(HISTORY_CONFIRMATION)],
    allocations: clone(HISTORY_CONFIRMATION.allocations),
    photos: clone(HISTORY_CONFIRMATION.photos),
    ...overrides,
  };
}

function makePalletCandidate(overrides = {}) {
  return {
    order_id: ORDER_ID,
    line_id: L_PALLET,
    mode: 'PALLET',
    object_id: 'object-pallet-1',
    object_type: 'PALLET',
    ship_no: 'H-172',
    pallet_no: 'P-172',
    specifications: [
      {
        material_spec: '规格甲',
        actual_quantity: '7.0000',
        outbound_quantity: '2.0000',
        remaining_quantity: '5.0000',
        stock_status: 'PARTIAL_OUT',
      },
      {
        material_spec: null,
        actual_quantity: '3.0000',
        outbound_quantity: '3.0000',
        remaining_quantity: '0.0000',
        stock_status: 'OUTBOUND',
      },
      {
        material_spec: '规格丁',
        actual_quantity: '4.0000',
        outbound_quantity: '2.0000',
        remaining_quantity: '2.0000',
        stock_status: 'PARTIAL_OUT',
      },
    ],
    // 7 is the whole pallet's remaining total, not one bucket's balance.
    available_quantity: '7.0000',
    line: clone(LINE_PALLET),
    ...overrides,
  };
}

function specRawCandidate(objectId, type, identity, actual, outbound, remaining) {
  return {
    object_id: objectId,
    object_type: type,
    ship_no: 'H-SPEC',
    pallet_no: type === 'PALLET' ? identity : null,
    drawing_no: type === 'DRAWING' ? identity : null,
    item_name: type === 'MANUAL' ? identity : null,
    material_spec: '规格乙',
    actual_quantity: actual,
    outbound_quantity: outbound,
    remaining_quantity: remaining,
  };
}

function makeSpecCandidate(overrides = {}) {
  return {
    order_id: ORDER_ID,
    line_id: L_SPEC,
    mode: 'SPEC',
    candidates: [
      specRawCandidate('obj-pallet-c', 'PALLET', 'P-CAND', '7.0000', '2.0000', '5.0000'),
      specRawCandidate('obj-drawing-c', 'DRAWING', 'DWG-CAND', '6.0000', '2.0000', '4.0000'),
      specRawCandidate('obj-manual-c', 'MANUAL', '手工候选', '3.0000', '0.0000', '3.0000'),
    ],
    line: clone(LINE_SPEC),
    ...overrides,
  };
}

function httpError(status, data) {
  const error = new Error(data.message || `HTTP ${status}`);
  error.statusCode = status;
  error.code = data.error || '';
  error.response = { statusCode: status, data };
  return error;
}

function networkError() {
  const error = new Error('网络连接失败');
  error.statusCode = 0;
  error.networkError = true;
  return error;
}

function defaultConfirmResponse(state, options) {
  const body = options.data;
  const lineId = urlOf(options).pathname.split('/lines/')[1].split('/')[0];
  const detail = clone(state.detail);
  const line = detail.lines.find((item) => item.line_id === lineId);
  const allocations = body.mode === 'PALLET'
    ? state.pallet.specifications
      .filter((spec) => Number(spec.remaining_quantity) > 0)
      .map((spec, index) => ({
        allocation_id: `alloc-new-pallet-${index}`,
        record_id: 'record-new-1',
        object_type: 'PALLET',
        object_id: state.pallet.object_id,
        ship_no: state.pallet.ship_no,
        pallet_no: state.pallet.pallet_no,
        drawing_no: null,
        item_name: null,
        delivery_note_no: null,
        material_spec: spec.material_spec,
        quantity: spec.remaining_quantity,
      }))
    : (body.allocations || []).map((allocation, index) => {
      const found = state.spec.candidates.find(
        (item) => item.object_id === allocation.object_id,
      );
      return {
        allocation_id: `alloc-new-spec-${index}`,
        record_id: 'record-new-1',
        object_id: allocation.object_id,
        object_type: found.object_type,
        ship_no: found.ship_no,
        pallet_no: found.pallet_no,
        drawing_no: found.drawing_no,
        item_name: found.item_name,
        delivery_note_no: found.delivery_note_no || 'DN-CAND',
        material_spec: allocation.material_spec,
        quantity: allocation.quantity,
      };
    });
  const confirmation = {
    record_id: 'record-new-1',
    order_id: ORDER_ID,
    line_id: lineId,
    mode: body.mode,
    client_request_id: body.client_request_id,
    created_by: 'outbound-now',
    created_at: '2026-12-27T04:00:00Z',
    allocations,
    photos: body.label_photo_ids.map((photoId) => ({
      photo_id: photoId,
      file_name: `现场-${photoId}.jpg`,
    })),
  };
  if (line) {
    line.fulfilled_quantity = line.requested_quantity;
    line.remaining_quantity = '0.0000';
    line.status = 'COMPLETED';
  }
  detail.confirmations.push(confirmation);
  detail.allocations.push(...allocations);
  detail.status = detail.lines.every((item) => item.status === 'COMPLETED')
    ? 'COMPLETED'
    : 'PARTIAL';
  state.detail = detail;
  return { ...clone(detail), confirmation: clone(confirmation) };
}

function createBackend({
  detail = makeDetail(),
  pallet = makePalletCandidate(),
  spec = makeSpecCandidate(),
  onConfirm,
  onDetailRead,
} = {}) {
  const state = {
    detail: clone(detail),
    pallet: clone(pallet),
    spec: clone(spec),
  };
  async function handler(options) {
    const url = urlOf(options);
    if (url.pathname === ORDERS_PATH && (!options.method || options.method === 'GET')) {
      const all = [clone(state.detail)];
      const status = url.searchParams.get('status') || '';
      const matched = status ? all.filter((order) => order.status === status) : all;
      const offset = Number(url.searchParams.get('offset') || 0);
      const limit = Number(url.searchParams.get('limit') || 50);
      return {
        warehouse_id: Number(url.searchParams.get('warehouse_id')),
        orders: matched.slice(offset, offset + limit),
        total: matched.length,
        limit,
        offset,
      };
    }
    if (url.pathname.endsWith('/candidates') && (!options.method || options.method === 'GET')) {
      return clone(url.pathname.includes(`/lines/${L_PALLET}/`)
        ? state.pallet
        : state.spec);
    }
    if (url.pathname.endsWith('/confirmations') && options.method === 'POST') {
      if (onConfirm) return onConfirm(options, state);
      return defaultConfirmResponse(state, options);
    }
    if (url.pathname === `${ORDERS_PATH}/${ORDER_ID}`) {
      if (onDetailRead) return onDetailRead(options, state);
      return clone(state.detail);
    }
    throw new Error(`unexpected request ${options.method || 'GET'} ${options.path}`);
  }
  return { state, handler };
}

function setupPage(backend, {
  session = SESSION_WRITE,
  uploadHandler,
  chooseMediaHandler,
} = {}) {
  const calls = [];
  const uploads = [];
  const toasts = [];
  const navigations = [];
  let currentSession = clone(session);
  let stopPullDownCount = 0;
  installMock('utils/session.js', {
    requireSession: () => currentSession,
    saveSession: (next) => {
      currentSession = next;
      return next;
    },
    clearSession: () => {},
  });
  installMock('utils/request.js', {
    request: async (options) => {
      calls.push(options);
      return backend.handler(options);
    },
    upload: async (options) => {
      uploads.push(options);
      if (uploadHandler) return uploadHandler(options, uploads.length);
      return {
        photo: {
          photo_id: `photo-new-${uploads.length}`,
          file_name: `现场-${uploads.length}.jpg`,
        },
      };
    },
  });
  global.wx = {
    showToast: (options) => toasts.push(options),
    reLaunch: (options) => navigations.push(options),
    chooseMedia: chooseMediaHandler || (async () => ({
      tempFiles: [{ tempFilePath: `/tmp/outbound-photo-${uploads.length + 1}.jpg` }],
    })),
    stopPullDownRefresh: () => {
      stopPullDownCount += 1;
    },
  };
  const page = instantiate(loadPage('pages/prewarehouse-outbound/index.js'));
  const loadResult = page.onLoad();
  return {
    page,
    calls,
    uploads,
    toasts,
    navigations,
    loadResult,
    getSession: () => currentSession,
    setSession: (next) => {
      currentSession = next;
    },
    stopPullDownCount: () => stopPullDownCount,
  };
}

async function openList(context) {
  await context.page.onShow();
  return context;
}

async function openDetail(context) {
  await openList(context);
  await context.page.openDetail(ORDER_ID);
  return context;
}

async function openPallet(context) {
  await openDetail(context);
  await context.page.onLineOutboundTap(eventOf(L_PALLET));
  return context;
}

async function openSpec(context) {
  await openDetail(context);
  await context.page.onLineOutboundTap(eventOf(L_SPEC));
  return context;
}

function choose(page, key, selected = true) {
  page.onCandidateSelectionChange({
    ...keyEvent(key),
    detail: { value: selected ? ['selected'] : [] },
  });
}

function enterQuantity(page, key, value) {
  page.onAllocationQuantityInput({
    ...keyEvent(key),
    detail: { value },
  });
}

function confirmPosts(calls) {
  return calls.filter((options) => options.method === 'POST'
    && options.path.endsWith('/confirmations'));
}

function outboundDraftSnapshot(page) {
  const data = page.data;
  return clone({
    selectedLineId: data.selectedLineId,
    detail: data.detail,
    candidate: data.candidate,
    candidateLine: data.candidateLine,
    draftPhotos: data.draftPhotos,
    pendingPhotoPath: data.pendingPhotoPath,
    clientRequestId: data.clientRequestId,
    lastSubmittedPayload: data.lastSubmittedPayload,
    allocationTotalText: data.allocationTotalText,
    selectedAllocationCount: data.selectedAllocationCount,
    submitError: data.submitError,
    photoError: data.photoError,
  });
}

test('M172 permissions: read needs warehouse plus shipyard-outbound; write needs one of three roles', () => {
  assert.equal(hasPrewarehouseOutboundAccess(SESSION_WRITE), true);
  for (const role of ['VIEWER', 'RECEIVER', 'OUTBOUND', 'SHIPYARD_MANAGER', 'ADMIN']) {
    const session = { warehouseId: 11, user: { role, allowed_pages: ['shipyard-outbound'] } };
    assert.equal(hasPrewarehouseOutboundAccess(session), true, `${role} can read`);
    assert.equal(
      canWritePrewarehouseOutbound(session),
      ['OUTBOUND', 'SHIPYARD_MANAGER', 'ADMIN'].includes(role),
      `${role} write role`,
    );
  }
  for (const session of [
    { warehouseId: null, user: { role: 'ADMIN', allowed_pages: ['shipyard-outbound'] } },
    { warehouseId: '0', user: { role: 'ADMIN', allowed_pages: ['shipyard-outbound'] } },
    { warehouseId: 11, user: { role: 'ADMIN', allowed_pages: ['inbound'] } },
    { warehouseId: 11, user: { role: 'ADMIN' } },
    { warehouseId: 11, user: null },
  ]) {
    assert.equal(hasPrewarehouseOutboundAccess(session), false);
    assert.equal(canWritePrewarehouseOutbound(session), false);
  }
});

test('M172 paths only target B169 order/candidate/confirmation/upload endpoints', () => {
  assert.equal(
    buildOutboundOrdersPath({ warehouseId: 11, status: 'PARTIAL', limit: 50, offset: 50 }),
    `${ORDERS_PATH}?warehouse_id=11&status=PARTIAL&limit=50&offset=50`,
  );
  assert.equal(
    buildOutboundOrdersPath({ warehouseId: 11, status: 'BAD' }),
    `${ORDERS_PATH}?warehouse_id=11&limit=50&offset=0`,
  );
  assert.equal(buildOutboundOrderPath('a b'), `${ORDERS_PATH}/a%20b`);
  assert.equal(buildOutboundCandidatesPath('o/1', 'l/2'), `${ORDERS_PATH}/o%2F1/lines/l%2F2/candidates`);
  assert.equal(buildOutboundConfirmationPath('o', 'l'), `${ORDERS_PATH}/o/lines/l/confirmations`);
  assert.equal(buildOutboundLabelPhotoUploadPath('o'), `${ORDERS_PATH}/o/label-photos`);
});

test('M172 candidate decoration keeps B169 quantities, real object identity and zero-remaining facts', () => {
  const pallet = decorateOutboundCandidate(makePalletCandidate());
  assert.equal(pallet.mode, 'PALLET');
  assert.equal(pallet.available_quantity_text, '7');
  assert.equal(pallet.has_stock, true);
  assert.equal(pallet.specifications.length, 3);
  assert.deepEqual(
    pallet.specifications.map((item) => [item.material_spec_text, item.ratio_text]),
    [['规格甲', '5/7'], ['未填规格', '0/3'], ['规格丁', '2/4']],
  );
  assert.equal(pallet.specifications[1].stock_status_text, '已出库');

  const empty = decorateOutboundCandidate(makePalletCandidate({ available_quantity: '0.0000' }));
  assert.equal(empty.has_stock, false);

  const spec = decorateOutboundCandidate(makeSpecCandidate());
  assert.equal(spec.mode, 'SPEC');
  assert.equal(spec.candidates.length, 3);
  assert.ok(spec.candidates.every((item) => item.selected === false && item.quantity === ''));
  assert.deepEqual(
    spec.candidates.map((item) => [item.object_type_text, item.object_identity_text, item.ratio_text]),
    [
      ['托盘', 'P-CAND', '5/7'],
      ['无托盘图号', 'DWG-CAND', '4/6'],
      ['无图号/无托盘物资', '手工候选', '3/3'],
    ],
  );
});

test('M172 detail decoration is read-only and uses confirmation allocations/photos, not line totals', () => {
  const detail = decorateOutboundOrder(makeDetail());
  assert.equal(detail.lines[0].pallet_no_text, 'P-172');
  assert.equal(detail.lines[0].material_spec_text, '未填规格');
  assert.equal(detail.lines[1].pallet_no_text, '未填托盘号');
  assert.equal(detail.lines[2].status_text, '已出库');
  assert.equal(detail.confirmations.length, 1);
  assert.equal(detail.confirmations[0].mode_text, '按规格出库');
  assert.equal(detail.confirmations[0].allocations[0].object_identity_label, '图号');
  assert.equal(detail.confirmations[0].allocations[0].object_identity_text, 'DWG-172');
  assert.equal(detail.confirmations[0].photo_names_text, '旧确认现场.jpg');
  assert.equal(detail.confirmations[0].created_by_text, 'outbound-old');
});

test('M172 fixed-point validation accepts multiple partial allocations and rejects bad values', () => {
  const rows = decorateOutboundCandidate(makeSpecCandidate()).candidates;
  assert.equal(validateSpecAllocations(rows, '5.0000').ok, false);
  assert.equal(allocationSelectionSummary(rows).selectedCount, 0);

  rows[0].selected = true;
  rows[0].quantity = '0';
  assert.match(validateSpecAllocations(rows, '5').errors[0].message, /大于 0/);
  rows[0].quantity = '1.23456';
  assert.match(validateSpecAllocations(rows, '5').errors[0].message, /最多 4 位小数/);
  rows[0].quantity = '5.0001';
  assert.match(validateSpecAllocations(rows, '5').errors[0].message, /不能超过该候选剩余 5/);
  assert.equal(isValidQuantity('99999999999999.9999'), true);
  assert.equal(isValidQuantity('100000000000000'), false);
  assert.equal(validateSpecAllocations([{
    ...rows[0],
    quantity: '99999999999999.9999',
    remaining_units: quantityToUnits('99999999999999.9999'),
    remaining_quantity: '99999999999999.9999',
  }], '99999999999999.9999').ok, true);

  rows[0].quantity = '4';
  rows[1].selected = true;
  rows[1].quantity = '2';
  const overDemand = validateSpecAllocations(rows, '5');
  assert.equal(overDemand.ok, false);
  assert.equal(overDemand.errors[0].field, 'demand');
  assert.match(overDemand.errors[0].message, /合计不能超过本行需求剩余 5/);

  rows[0].quantity = '2.5';
  rows[1].quantity = '1.5';
  const partial = validateSpecAllocations(rows, '5.0000');
  assert.equal(partial.ok, true);
  assert.deepEqual(partial.allocations, [
    { object_id: 'obj-pallet-c', material_spec: '规格乙', quantity: '2.5' },
    { object_id: 'obj-drawing-c', material_spec: '规格乙', quantity: '1.5' },
  ]);
  assert.equal(partial.total_text, '4');

  const payload = buildConfirmationPayload({
    mode: 'SPEC',
    clientRequestId: 'key-1',
    labelPhotoIds: ['photo-1', 'photo-1', ' photo-2 '],
    allocations: partial.allocations,
  });
  assert.deepEqual(payload, {
    client_request_id: 'key-1',
    mode: 'SPEC',
    label_photo_ids: ['photo-1', 'photo-2'],
    allocations: partial.allocations,
  });
  const palletPayload = buildConfirmationPayload({
    mode: 'PALLET',
    clientRequestId: 'key-2',
    labelPhotoIds: ['photo-1'],
    allocations: partial.allocations,
  });
  assert.equal(Object.hasOwn(palletPayload, 'allocations'), false);
  assert.deepEqual(Object.keys(palletPayload).sort(), ['client_request_id', 'label_photo_ids', 'mode']);
  assert.ok(generateClientRequestId().length <= 255);
  assert.notEqual(generateClientRequestId(), generateClientRequestId());
  assert.match(describeOutboundConflict('INSUFFICIENT_STOCK'), /库存不足/);
});

test('M172 home shows outbound only with warehouse and confirmed page grant; VIEWER is read-only', async () => {
  async function loadHome(session, requestHandler) {
    const calls = [];
    installMock('utils/session.js', {
      requireSession: () => session,
      saveSession: (next) => next,
      clearSession: () => {},
    });
    installMock('utils/request.js', {
      request: async (options) => {
        calls.push(options.path);
        if (requestHandler) return requestHandler(options);
        if (options.path.includes('/shipyard/prewarehouse/outbound-orders?')) {
          return { orders: [], total: 0, limit: 200, offset: 0 };
        }
        return { warehouses: [] };
      },
    });
    const navigations = [];
    const toasts = [];
    global.wx = {
      navigateTo: (options) => navigations.push(options),
      reLaunch: (options) => navigations.push(options),
      showToast: (options) => toasts.push(options),
      showModal: () => {},
    };
    const page = instantiate(loadPage('pages/home/index.js'));
    page.onShow();
    return { page, calls, navigations, toasts };
  }

  for (const role of ['VIEWER', 'OUTBOUND', 'RECEIVER', 'ADMIN']) {
    const context = await loadHome({
      warehouseId: 11,
      user: { role, allowed_pages: ['shipyard-outbound'] },
    });
    assert.equal(context.page.data.canPrewarehouseOutbound, true, role);
    context.page.openPrewarehouseOutbound();
    assert.equal(context.navigations[0].url, '/pages/prewarehouse-outbound/index');
    const countCalls = context.calls.filter((item) => item.includes('outbound-orders?'));
    assert.equal(countCalls.length, 1, role);
    assert.ok(countCalls[0].includes('status=COMPLETED'), role);
  }

  const missingWarehouse = await loadHome({
    warehouseId: null,
    user: { role: 'ADMIN', allowed_pages: ['shipyard-outbound'] },
  });
  assert.equal(missingWarehouse.page.data.canPrewarehouseOutbound, false);
  missingWarehouse.page.openPrewarehouseOutbound();
  assert.equal(missingWarehouse.toasts[0].title, '请先选择仓库');
  assert.equal(missingWarehouse.navigations.length, 0);

  const missingPage = await loadHome({
    warehouseId: 11,
    user: { role: 'ADMIN', allowed_pages: ['inbound'] },
  });
  assert.equal(missingPage.page.data.canPrewarehouseOutbound, false);
  missingPage.page.openPrewarehouseOutbound();
  assert.equal(missingPage.toasts[0].title, '当前账号没有该作业权限');
  assert.equal(missingPage.navigations.length, 0);

  const missingPages = await loadHome({
    warehouseId: 11,
    user: { role: 'VIEWER' },
  }, async (options) => {
    if (options.path === '/auth/me') return { allowed_pages: ['dashboard', 'shipyard-outbound'] };
    if (options.path.includes('/shipyard/prewarehouse/outbound-orders?')) {
      return { orders: [], total: 0, limit: 200, offset: 0 };
    }
    return { warehouses: [] };
  });
  assert.equal(missingPages.page.data.canPrewarehouseOutbound, false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(missingPages.page.data.canPrewarehouseOutbound, true);
  assert.equal(missingPages.page.data.canPrewarehouseCount, false);
  missingPages.page.openPrewarehouseOutbound();
  assert.equal(missingPages.navigations[0].url, '/pages/prewarehouse-outbound/index');
});

test('M172 page permissions load /auth/me for missing allowed_pages and never fetch orders before confirmation', async () => {
  let resolveAuth;
  const gate = new Promise((resolve) => { resolveAuth = resolve; });
  const backend = createBackend();
  const queued = [];
  const session = { warehouseId: 11, user: { role: 'VIEWER' } };
  const context = setupPage({
    handler: async (options) => {
      queued.push(options.path);
      if (options.path === '/auth/me') return gate;
      return backend.handler(options);
    },
  }, { session });
  assert.equal(context.page.data.permissionLoading, true);
  assert.equal(context.page.data.canUse, false);
  assert.deepEqual(queued, ['/auth/me']);
  resolveAuth({ allowed_pages: ['dashboard', 'shipyard-outbound'] });
  await context.loadResult;
  assert.equal(context.page.data.canUse, true);
  assert.equal(context.page.data.canWrite, false);
  assert.equal(queued.filter((item) => item.includes('outbound-orders')).length, 1);
});

test('M172 list reads current warehouse, filters/paginates with dedupe and retries errors', async () => {
  const orderA = makeDetail({ order_id: 'order-a' });
  const orderB = makeDetail({ order_id: 'order-b', status: 'PENDING' });
  const calls = [];
  let failFirst = true;
  let failMore = true;
  const backend = {
    handler: async (options) => {
      calls.push(options);
      if (failFirst) {
        failFirst = false;
        throw httpError(500, { message: '出库单暂时不可用' });
      }
      const url = urlOf(options);
      const offset = Number(url.searchParams.get('offset'));
      if (options.method === 'GET' || !options.method) {
        if (url.pathname === `${ORDERS_PATH}/${ORDER_ID}`) return clone(orderA);
        if (offset === 0) {
          return { orders: [clone(orderA), clone(orderA)], total: 3, limit: 50, offset: 0 };
        }
        if (failMore) {
          failMore = false;
          throw networkError();
        }
        return { orders: [clone(orderA), clone(orderB)], total: 3, limit: 50, offset: 2 };
      }
      throw new Error(`unexpected ${options.path}`);
    },
  };
  const context = setupPage(backend);
  await openList(context);
  assert.equal(context.page.data.listError, '出库单暂时不可用');
  await context.page.onRetryOrders();
  assert.equal(context.page.data.listError, '');
  assert.deepEqual(context.page.data.orders.map((item) => item.order_id), ['order-a']);
  assert.equal(context.page.data.hasMore, true);
  assert.equal(context.page.data.offset, 2);
  assert.equal(urlOf(calls[1]).searchParams.get('warehouse_id'), '11');

  await context.page.onLoadMore();
  assert.match(context.page.data.listMoreError, /网络|失败/);
  assert.deepEqual(context.page.data.orders.map((item) => item.order_id), ['order-a']);
  await context.page.onRetryLoadMore();
  assert.equal(context.page.data.listMoreError, '');
  assert.deepEqual(context.page.data.orders.map((item) => item.order_id), ['order-a', 'order-b']);
  assert.equal(context.page.data.hasMore, false);

  await context.page.onStatusChange({ detail: { value: 2 } });
  const last = urlOf(calls[calls.length - 1]);
  assert.equal(last.searchParams.get('status'), 'PARTIAL');
  assert.equal(last.searchParams.get('offset'), '0');
  assert.equal(context.page.data.statusFilter, 'PARTIAL');
});

test('M172 detail is read-only for VIEWER: no candidate/upload/confirm requests and no confirm action', async () => {
  const backend = createBackend();
  const context = setupPage(backend, { session: SESSION_VIEWER });
  await openDetail(context);
  assert.equal(context.page.data.canWrite, false);
  assert.equal(context.page.data.detail.lines.length, 3);
  await context.page.onLineOutboundTap(eventOf(L_PALLET));
  await context.page.onConfirmOutbound();
  assert.equal(context.calls.some((item) => item.path.includes('/candidates')), false);
  assert.equal(confirmPosts(context.calls).length, 0);
  assert.equal(context.uploads.length, 0);
  const template = fs.readFileSync(
    path.join(__dirname, '..', 'pages', 'prewarehouse-outbound', 'index.wxml'),
    'utf8',
  );
  assert.ok(template.includes(
    "wx:if=\"{{canWrite && !detail.withdrawn && item.status !== 'COMPLETED'}}\"",
  ));
  assert.ok(template.includes('已撤回入库'));
  assert.ok(template.includes('当前账号只读查看，不能上传照片或确认出库。'));
  assert.ok(template.includes('wx:for="{{detail.confirmations}}"'));
  assert.equal(template.includes('wx.scanCode'), false);
});

test('M172 PALLET reads full specs, requires evidence, sends exactly B169 fields and clears drafts on 201', async () => {
  const backend = createBackend();
  const context = setupPage(backend);
  await openPallet(context);
  const { page } = context;
  assert.equal(page.data.candidate.mode, 'PALLET');
  assert.equal(page.data.candidate.mode_text, '整托出库');
  assert.equal(page.data.candidate.specifications.length, 3);
  assert.equal(page.data.candidate.available_quantity_text, '7');
  assert.equal(page.data.selectedAllocationCount, 0);
  assert.ok(page.data.confirmDisabled === false);

  await page.onConfirmOutbound();
  assert.equal(confirmPosts(context.calls).length, 0);
  assert.match(page.data.photoError, /至少拍照上传/);

  await page.onChoosePhoto();
  assert.equal(context.uploads.length, 1);
  assert.equal(page.data.draftPhotos.length, 1);
  assert.equal(page.data.draftPhotos[0].preview_path, '/tmp/outbound-photo-1.jpg');
  assert.equal(page.data.candidate.candidates.length, 0, 'PALLET exposes no quantity inputs');
  const keyBefore = page.data.clientRequestId;
  const callsBefore = context.calls.length;
  await page.onConfirmOutbound();
  const posts = confirmPosts(context.calls.slice(callsBefore));
  assert.equal(posts.length, 1);
  const body = posts[0].data;
  assert.equal(body.client_request_id, keyBefore);
  assert.equal(body.mode, 'PALLET');
  assert.deepEqual(body.label_photo_ids, ['photo-new-1']);
  assert.equal(Object.hasOwn(body, 'allocations'), false);
  assert.equal(page.data.selectedLineId, '');
  assert.equal(page.data.candidate, null);
  assert.equal(page.data.draftPhotos.length, 0);
  assert.equal(page.data.clientRequestId, '');
  assert.equal(page.data.submissionLocked, false);
  assert.match(page.data.successMessage, /出库确认成功/);
  assert.equal(page.data.detail.status, 'PARTIAL');
  assert.equal(page.data.detail.lines.find((line) => line.line_id === L_PALLET).status, 'COMPLETED');
  assert.ok(page.data.detail.confirmations.some((item) => item.record_id === 'record-new-1'));
  assert.ok(context.calls.slice(callsBefore).some((item) => item.path === `${ORDERS_PATH}?warehouse_id=11&limit=50&offset=0`));
});

test('M172 PALLET available 0 is explicit and confirmation is disabled without posting', async () => {
  const backend = createBackend({
    pallet: makePalletCandidate({ available_quantity: '0.0000' }),
  });
  const context = setupPage(backend);
  await openPallet(context);
  assert.equal(context.page.data.candidate.has_stock, false);
  assert.equal(context.page.data.confirmDisabled, true);
  assert.equal(context.page.data.photoButtonDisabled, true);
  await context.page.onConfirmOutbound();
  await context.page.onChoosePhoto();
  assert.equal(confirmPosts(context.calls).length, 0);
  assert.equal(context.uploads.length, 0);
  const template = fs.readFileSync(
    path.join(__dirname, '..', 'pages', 'prewarehouse-outbound', 'index.wxml'),
    'utf8',
  );
  assert.ok(template.includes('确认会把本托所有规格的剩余全部出完，不能只取一部分。'));
  assert.ok(template.includes('该托盘当前已无剩余可出数量，不能确认。'));
  assert.ok(template.includes('type="digit"'));
});

test('M172 SPEC starts unchecked, requires human choice/quantity, enforces limits and sends partial allocations', async () => {
  const backend = createBackend();
  const context = setupPage(backend);
  await openSpec(context);
  const { page } = context;
  assert.equal(page.data.candidate.mode, 'SPEC');
  assert.equal(page.data.candidate.candidates.length, 3);
  assert.ok(page.data.candidate.candidates.every((row) => !row.selected && !row.quantity));

  await page.onChoosePhoto();
  let postsBefore = confirmPosts(context.calls).length;
  await page.onConfirmOutbound();
  assert.equal(confirmPosts(context.calls).length, postsBefore);
  assert.match(page.data.submitError, /至少勾选/);

  const [palletRow, drawingRow, manualRow] = page.data.candidate.candidates;
  choose(page, palletRow.key, true);
  enterQuantity(page, palletRow.key, '0');
  postsBefore = confirmPosts(context.calls).length;
  await page.onConfirmOutbound();
  assert.equal(confirmPosts(context.calls).length, postsBefore);
  assert.match(page.data.candidate.candidates[0].quantity_error, /大于 0/);
  enterQuantity(page, palletRow.key, '5.0001');
  await page.onConfirmOutbound();
  assert.equal(confirmPosts(context.calls).length, postsBefore);
  assert.match(page.data.candidate.candidates[0].quantity_error, /不能超过该候选剩余 5/);

  enterQuantity(page, palletRow.key, '4');
  choose(page, drawingRow.key, true);
  enterQuantity(page, drawingRow.key, '2');
  await page.onConfirmOutbound();
  assert.equal(confirmPosts(context.calls).length, postsBefore);
  assert.match(page.data.submitError, /合计不能超过本行需求剩余 5/);

  enterQuantity(page, palletRow.key, '2.5');
  enterQuantity(page, drawingRow.key, '1.5');
  assert.equal(page.data.selectedAllocationCount, 2);
  assert.equal(page.data.allocationTotalText, '4');
  assert.equal(page.data.candidate.candidates[2].selected, false);
  const keyBefore = page.data.clientRequestId;
  await page.onConfirmOutbound();
  const posts = confirmPosts(context.calls);
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].data, {
    client_request_id: keyBefore,
    mode: 'SPEC',
    label_photo_ids: ['photo-new-1'],
    allocations: [
      { object_id: 'obj-pallet-c', material_spec: '规格乙', quantity: '2.5' },
      { object_id: 'obj-drawing-c', material_spec: '规格乙', quantity: '1.5' },
    ],
  });
  assert.equal(page.data.selectedLineId, '');
  assert.equal(page.data.draftPhotos.length, 0);
});

test('M172 empty SPEC candidates cannot upload or confirm', async () => {
  const backend = createBackend({ spec: makeSpecCandidate({ candidates: [] }) });
  const context = setupPage(backend);
  await openSpec(context);
  assert.equal(context.page.data.candidate.has_stock, false);
  assert.equal(context.page.data.confirmDisabled, true);
  assert.equal(context.page.data.photoButtonDisabled, true);
  await context.page.onConfirmOutbound();
  await context.page.onChoosePhoto();
  assert.equal(confirmPosts(context.calls).length, 0);
  assert.equal(context.uploads.length, 0);
  const template = fs.readFileSync(
    path.join(__dirname, '..', 'pages', 'prewarehouse-outbound', 'index.wxml'),
    'utf8',
  );
  assert.ok(template.includes('当前没有可用库存候选'));
});

test('M172 candidate loading failure stays retryable in place and does not lock returning to the list', async () => {
  const base = createBackend();
  let failCandidate = true;
  const backend = {
    handler: async (options) => {
      if (options.path.endsWith('/candidates') && failCandidate) {
        failCandidate = false;
        throw networkError();
      }
      return base.handler(options);
    },
  };
  const context = setupPage(backend);
  await openDetail(context);
  const { page } = context;
  await page.onLineOutboundTap(eventOf(L_PALLET));
  assert.match(page.data.candidateError, /网络|失败/);
  assert.equal(page.data.candidate, null);
  assert.equal(page.data.selectedLineId, L_PALLET);
  assert.equal(page.data.navigationDisabled, false);
  assert.equal(page.data.candidateRetryDisabled, false);
  assert.equal(context.calls.filter((item) => item.path.endsWith('/candidates')).length, 1);
  await page.onRetryCandidate();
  assert.equal(page.data.candidateError, '');
  assert.equal(page.data.candidate.mode, 'PALLET');
  assert.equal(page.data.candidate.available_quantity_text, '7');
  assert.equal(context.calls.filter((item) => item.path.endsWith('/candidates')).length, 2);
  assert.equal(page.data.detailOrderId, ORDER_ID);
});

test('M172 upload failure keeps local preview and existing photos; retry uses same file; 422 preserves drafts', async () => {
  let failUpload = true;
  let failConfirm = true;
  const backend = createBackend({
    onConfirm: async () => {
      if (failConfirm) {
        throw httpError(422, { message: '确认内容暂时不合法' });
      }
      return { ...makeDetail(), confirmation: {} };
    },
  });
  const context = setupPage(backend, {
    uploadHandler: async (options, attempt) => {
      if (attempt === 1 && failUpload) throw networkError();
      return {
        photo: {
          photo_id: `photo-${attempt}`,
          file_name: `现场-${attempt}.jpg`,
        },
      };
    },
  });
  await openSpec(context);
  const { page } = context;
  await page.onChoosePhoto();
  assert.equal(page.data.draftPhotos.length, 0);
  assert.equal(page.data.pendingPhotoPath, '/tmp/outbound-photo-1.jpg');
  assert.equal(page.data.uploading, false);
  assert.match(page.data.uploadError, /网络|失败/);
  assert.equal(page.data.retryPhotoDisabled, false);
  failUpload = false;
  await page.onRetryUploadPhoto();
  assert.equal(page.data.draftPhotos.length, 1);
  assert.equal(page.data.pendingPhotoPath, '');
  assert.equal(context.uploads.length, 2);
  assert.equal(context.uploads[1].filePath, '/tmp/outbound-photo-1.jpg');

  const row = page.data.candidate.candidates[0];
  choose(page, row.key, true);
  enterQuantity(page, row.key, '2');
  const keyBefore = page.data.clientRequestId;
  const beforePhotos = clone(page.data.draftPhotos);
  const beforeCandidate = clone(page.data.candidate);
  await page.onConfirmOutbound();
  assert.equal(page.data.submitting, false);
  assert.equal(page.data.submissionLocked, false);
  assert.equal(page.data.clientRequestId, keyBefore);
  assert.equal(page.data.submitError, '确认内容暂时不合法');
  assert.deepEqual(page.data.draftPhotos, beforePhotos);
  assert.deepEqual(page.data.candidate, beforeCandidate);
  assert.equal(page.data.selectedLineId, L_SPEC);

  enterQuantity(page, row.key, '2.5');
  assert.notEqual(page.data.clientRequestId, keyBefore, 'editing after 422 creates a new pending payload key');
  failConfirm = false;
  await page.onConfirmOutbound();
  assert.equal(confirmPosts(context.calls).length, 2);
  assert.equal(page.data.draftPhotos.length, 0);
});

test('M172 network-unknown confirmation keeps key and exact payload, locks edits, and retries identically', async () => {
  let attempts = 0;
  const backend = createBackend({
    onConfirm: async (options, state) => {
      attempts += 1;
      if (attempts === 1) throw networkError();
      return defaultConfirmResponse(state, options);
    },
  });
  const context = setupPage(backend);
  await openSpec(context);
  const { page } = context;
  await page.onChoosePhoto();
  const row = page.data.candidate.candidates[0];
  choose(page, row.key, true);
  enterQuantity(page, row.key, '2');
  const keyBefore = page.data.clientRequestId;
  await page.onConfirmOutbound();
  assert.equal(attempts, 1);
  assert.equal(page.data.submitting, false);
  assert.equal(page.data.submissionLocked, true);
  assert.equal(page.data.clientRequestId, keyBefore);
  assert.equal(page.data.lastSubmittedPayload.client_request_id, keyBefore);
  const firstBody = confirmPosts(context.calls)[0].data;
  assert.deepEqual(page.data.lastSubmittedPayload, firstBody);
  assert.equal(page.data.editDisabled, true);
  assert.equal(page.data.photoButtonDisabled, true);
  assert.equal(page.data.navigationDisabled, true);

  const frozen = clone(page.data.lastSubmittedPayload);
  page.onCandidateSelectionChange({
    ...keyEvent(row.key),
    detail: { value: [] },
  });
  page.onAllocationQuantityInput({ ...keyEvent(row.key), detail: { value: '3' } });
  await page.onChoosePhoto();
  page.onLineOutboundTap(eventOf(L_PALLET));
  page.closeDetail();
  assert.equal(page.data.selectedLineId, L_SPEC);
  assert.equal(page.data.selectedAllocationCount, 1);
  assert.equal(page.data.candidate.candidates[0].quantity, '2');
  assert.equal(page.data.draftPhotos.length, 1);
  assert.equal(page.data.detailOrderId, ORDER_ID);
  assert.equal(context.uploads.length, 1);

  await page.onConfirmOutbound();
  assert.equal(attempts, 2);
  const posts = confirmPosts(context.calls);
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[1].data, frozen);
  assert.equal(posts[1].path, posts[0].path);
  assert.equal(page.data.submissionLocked, false);
  assert.equal(page.data.submitting, false);
  assert.equal(page.data.draftPhotos.length, 0);
  assert.equal(page.data.clientRequestId, '');
  assert.match(page.data.successMessage, /出库确认成功/);
});

test('M172 unknown confirmation can be reconciled by detail refresh and matched by client_request_id', async () => {
  const backend = createBackend({
    onConfirm: async (options, state) => {
      defaultConfirmResponse(state, options);
      throw networkError();
    },
  });
  const context = setupPage(backend);
  await openPallet(context);
  const { page } = context;
  await page.onChoosePhoto();
  await page.onConfirmOutbound();
  assert.equal(page.data.submissionLocked, true);
  const key = page.data.clientRequestId;
  // The stateful backend committed even though the client saw a network error.
  await page.onReconcileUnknownResult();
  assert.equal(page.data.detail.confirmations.some((item) => item.client_request_id === key), true);
  assert.equal(page.data.submissionLocked, false);
  assert.equal(page.data.selectedLineId, '');
  assert.equal(page.data.draftPhotos.length, 0);
  assert.match(page.data.successMessage, /出库确认成功/);
  assert.equal(confirmPosts(context.calls).length, 1, 'refresh never repeats the POST');
});

test('M172 refresh without the confirmation record keeps the unknown request locked and does not re-post', async () => {
  const backend = createBackend({
    onConfirm: async () => { throw networkError(); },
  });
  const context = setupPage(backend);
  await openPallet(context);
  const { page } = context;
  await page.onChoosePhoto();
  await page.onConfirmOutbound();
  const key = page.data.clientRequestId;
  await page.onReconcileUnknownResult();
  assert.equal(page.data.submissionLocked, true);
  assert.equal(page.data.clientRequestId, key);
  assert.match(page.data.submitError, /仍未看到这次确认记录/);
  assert.equal(confirmPosts(context.calls).length, 1);
  await page.onConfirmOutbound();
  assert.equal(confirmPosts(context.calls).length, 2);
  assert.equal(confirmPosts(context.calls)[1].data.client_request_id, key);
});

test('M172 409 CANDIDATE_MODE_CHANGED re-reads detail and candidate, drops stale selections and shows latest mode', async () => {
  const backend = createBackend({
    onConfirm: async () => {
      throw httpError(409, {
        error: 'prewarehouse_outbound_conflict',
        reason: 'CANDIDATE_MODE_CHANGED',
        message: '候选模式已变化',
      });
    },
  });
  const context = setupPage(backend);
  await openPallet(context);
  const { page } = context;
  await page.onChoosePhoto();
  const oldKey = page.data.clientRequestId;
  const changedLine = makeLine(L_PALLET, {
    line_no: 1,
    pallet_no: 'P-172',
    material_spec: null,
    remaining_quantity: '8.0000',
  });
  backend.state.pallet = makeSpecCandidate({
    line_id: L_PALLET,
    line: changedLine,
  });
  const beforeReads = context.calls.length;
  await page.onConfirmOutbound();
  assert.equal(confirmPosts(context.calls).length, 1);
  const reads = context.calls.slice(beforeReads).map((item) => urlOf(item).pathname);
  assert.ok(reads.includes(`${ORDERS_PATH}/${ORDER_ID}`));
  assert.ok(reads.includes(`${ORDERS_PATH}/${ORDER_ID}/lines/${L_PALLET}/candidates`));
  assert.equal(page.data.resyncing, false);
  assert.equal(page.data.submitting, false);
  assert.equal(page.data.submissionLocked, false);
  assert.equal(page.data.candidate.mode, 'SPEC');
  assert.equal(page.data.candidate.candidates.length, 3);
  assert.ok(page.data.candidate.candidates.every((row) => !row.selected && !row.quantity));
  assert.notEqual(page.data.clientRequestId, oldKey);
  assert.match(page.data.submitError, /候选模式已变化/);
  assert.equal(page.data.draftPhotos.length, 1, 'usable uploaded photos remain for the new mode');
});

test('M172 409 INSUFFICIENT_STOCK refreshes lower remaining, clears stale allocation, and allows refill with new key', async () => {
  const backend = createBackend({
    onConfirm: async (options) => {
      assert.equal(options.data.mode, 'SPEC');
      throw httpError(409, {
        error: 'prewarehouse_outbound_conflict',
        reason: 'INSUFFICIENT_STOCK',
        message: '库存不足',
        allocation_index: 0,
        object_id: 'obj-pallet-c',
      });
    },
  });
  const context = setupPage(backend);
  await openSpec(context);
  const { page } = context;
  await page.onChoosePhoto();
  const row = page.data.candidate.candidates[0];
  choose(page, row.key, true);
  enterQuantity(page, row.key, '4');
  const oldKey = page.data.clientRequestId;
  backend.state.spec.candidates[0].actual_quantity = '4.0000';
  backend.state.spec.candidates[0].outbound_quantity = '3.0000';
  backend.state.spec.candidates[0].remaining_quantity = '1.0000';
  await page.onConfirmOutbound();
  assert.equal(page.data.submitting, false);
  assert.equal(page.data.submissionLocked, false);
  assert.equal(page.data.candidate.mode, 'SPEC');
  assert.equal(page.data.candidate.candidates[0].remaining_quantity_text, '1');
  assert.equal(page.data.candidate.candidates[0].ratio_text, '1/4');
  assert.equal(page.data.candidate.candidates[0].selected, false);
  assert.equal(page.data.candidate.candidates[0].quantity, '');
  assert.equal(page.data.selectedAllocationCount, 0);
  assert.notEqual(page.data.clientRequestId, oldKey);
  assert.match(page.data.submitError, /库存不足/);

  const refreshed = page.data.candidate.candidates[0];
  choose(page, refreshed.key, true);
  enterQuantity(page, refreshed.key, '1');
  assert.notEqual(page.data.clientRequestId, oldKey);
  assert.equal(page.data.confirmDisabled, false);
});

test('M172 409 PHOTO_UNAVAILABLE removes only unusable draft photo and 409 LINE_COMPLETED disables confirm', async () => {
  let reason = 'PHOTO_UNAVAILABLE';
  const backend = createBackend({
    onConfirm: async (options) => {
      if (reason === 'PHOTO_UNAVAILABLE') {
        throw httpError(409, {
          error: 'prewarehouse_outbound_conflict',
          reason,
          message: '照片不可用',
          photo_id: 'photo-new-1',
        });
      }
      throw httpError(409, {
        error: 'prewarehouse_outbound_conflict',
        reason,
        message: '出库行已完成',
      });
    },
  });
  const context = setupPage(backend);
  await openPallet(context);
  const { page } = context;
  await page.onChoosePhoto();
  // Two uploads are available before confirmation.
  await page.onChoosePhoto();
  assert.equal(page.data.draftPhotos.length, 2);
  await page.onConfirmOutbound();
  assert.deepEqual(page.data.draftPhotos.map((item) => item.photo_id), ['photo-new-2']);
  assert.match(page.data.submitError, /照片已不可用/);
  assert.match(page.data.photoError, /已从本次草稿移除/);

  reason = 'LINE_COMPLETED';
  const completedPalletLine = makeLine(L_PALLET, {
    pallet_no: 'P-172',
    material_spec: null,
    requested_quantity: '10',
    fulfilled_quantity: '10',
    remaining_quantity: '0',
    status: 'COMPLETED',
  });
  backend.state.detail = makeDetail({
    status: 'COMPLETED',
    lines: [
      completedPalletLine,
      makeLine(L_SPEC),
      makeLine(L_DONE, { status: 'COMPLETED' }),
    ],
    confirmations: [clone(HISTORY_CONFIRMATION)],
  });
  backend.state.pallet.line = clone(completedPalletLine);
  await page.onConfirmOutbound();
  assert.equal(page.data.candidateLine.status, 'COMPLETED');
  assert.equal(page.data.detail.lines[0].status, 'COMPLETED');
  assert.equal(page.data.confirmDisabled, true);
  assert.equal(page.data.photoButtonDisabled, true);
  assert.match(page.data.submitError, /该出库行已完成/);
});

test('M172 409 PALLET_EXHAUSTED refreshes empty candidate and disables confirm', async () => {
  const backend = createBackend({
    onConfirm: async () => {
      backend.state.pallet.available_quantity = '0.0000';
      backend.state.pallet.specifications.forEach((spec) => {
        spec.outbound_quantity = spec.actual_quantity;
        spec.remaining_quantity = '0.0000';
      });
      throw httpError(409, { reason: 'PALLET_EXHAUSTED', message: '该托盘已无剩余' });
    },
  });
  const context = setupPage(backend);
  await openPallet(context);
  await context.page.onChoosePhoto();
  await context.page.onConfirmOutbound();
  assert.equal(context.page.data.candidate.available_quantity_text, '0');
  assert.equal(context.page.data.candidate.has_stock, false);
  assert.equal(context.page.data.confirmDisabled, true);
  assert.equal(context.page.data.photoButtonDisabled, true);
  assert.match(context.page.data.submitError, /已无剩余/);
});

test('M172 late candidate/upload/confirm responses after switching warehouse or unload cannot overwrite current state', async () => {
  let releaseCandidate;
  let releaseUpload;
  let releaseConfirm;
  const candidateGate = new Promise((resolve) => { releaseCandidate = resolve; });
  const uploadGate = new Promise((resolve) => { releaseUpload = resolve; });
  const confirmGate = new Promise((resolve) => { releaseConfirm = resolve; });
  let stage = 'candidate';
  const backend = createBackend({
    onConfirm: async (options, state) => {
      if (stage === 'confirm-pending') return confirmGate.then(() => defaultConfirmResponse(state, options));
      return defaultConfirmResponse(state, options);
    },
  });
  const context = setupPage(backend, {
    uploadHandler: async () => uploadGate.then(() => ({
      photo: { photo_id: 'late-photo', file_name: '迟到照片.jpg' },
    })),
  });
  await openDetail(context);
  const { page } = context;
  stage = 'candidate';
  const candidateBackendHandler = backend.handler;
  backend.handler = async (options) => {
    if (options.path.endsWith('/candidates')) {
      const payload = await candidateBackendHandler(options);
      await candidateGate;
      return payload;
    }
    return candidateBackendHandler(options);
  };
  const candidateCall = page.onLineOutboundTap(eventOf(L_PALLET));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(page.data.candidateLoading, true);
  page.onUnload();
  releaseCandidate();
  await candidateCall;
  assert.equal(page.data.candidate, null, 'late candidate after unload is ignored');

  backend.handler = candidateBackendHandler;
  const freshContext = setupPage(backend, {
    uploadHandler: async () => uploadGate.then(() => ({
      photo: { photo_id: 'late-photo', file_name: '迟到照片.jpg' },
    })),
  });
  await openSpec(freshContext);
  const uploadCall = freshContext.page.onChoosePhoto();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(freshContext.page.data.uploading, true);
  freshContext.setSession({ ...clone(SESSION_WRITE), warehouseId: 22, user: { ...clone(SESSION_WRITE.user) } });
  await freshContext.page.onShow();
  releaseUpload();
  await uploadCall;
  assert.equal(freshContext.page.data.warehouseId, '22');
  assert.equal(freshContext.page.data.draftPhotos.length, 0);
  assert.equal(freshContext.page.data.detailOrderId, '');

  backend.handler = async (options) => {
    if (options.method === 'POST' && options.path.endsWith('/confirmations')) {
      return confirmGate.then(() => candidateBackendHandler(options));
    }
    return candidateBackendHandler(options);
  };
  const confirmContext = setupPage(backend, {
    uploadHandler: async () => ({ photo: { photo_id: 'photo-new-1', file_name: '现场.jpg' } }),
  });
  await openPallet(confirmContext);
  await confirmContext.page.onChoosePhoto();
  stage = 'confirm-pending';
  const confirmCall = confirmContext.page.onConfirmOutbound();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(confirmContext.page.data.submitting, true);
  confirmContext.setSession({ ...clone(SESSION_WRITE), warehouseId: 22 });
  await confirmContext.page.onShow();
  releaseConfirm();
  await confirmCall;
  assert.equal(confirmContext.page.data.warehouseId, '22');
  assert.equal(confirmContext.page.data.detailOrderId, '');
  assert.equal(confirmContext.page.data.draftPhotos.length, 0);
  assert.equal(confirmContext.page.data.submissionLocked, false);
  assert.equal(confirmContext.page.data.detail, null);
});

test('M172 structural contract: no old outbound APIs/manual editing and no fabricated allocation code', () => {
  const page = fs.readFileSync(
    path.join(__dirname, '..', 'pages', 'prewarehouse-outbound', 'index.js'),
    'utf8',
  );
  const template = fs.readFileSync(
    path.join(__dirname, '..', 'pages', 'prewarehouse-outbound', 'index.wxml'),
    'utf8',
  );
  const helper = fs.readFileSync(
    path.join(__dirname, '..', 'utils', 'prewarehouse-outbound.js'),
    'utf8',
  );
  const source = `${page}\n${template}\n${helper}`;
  assert.equal(source.includes('wx.scanCode'), false);
  assert.equal(source.includes('wx.request'), false);
  assert.equal(source.includes('/shipyard/outbound/'), false);
  assert.equal(source.includes('prewarehouse/receipts'), false);
  assert.equal(source.includes('label_photos'), false, 'only label_photo_ids is a request field');
  // M187 adds only a read-only-pages navigation entry on this line-level page;
  // the logistics writes live on the independent whole-order page.
  for (const forbidden of ['新建出库单', '编辑出库单', '删除出库单', '撤销出库']) {
    assert.equal(template.includes(forbidden), false, forbidden);
  }
  assert.ok(template.includes('bindtap="openLogistics"'));
  assert.ok(template.includes('整单出库物流'));
  assert.ok(page.includes('wx.chooseMedia'));
  assert.ok(page.includes('upload({'));
  assert.ok(page.includes('buildOutboundLabelPhotoUploadPath'));
  assert.ok(page.includes('buildOutboundConfirmationPath'));
  assert.ok(template.includes('sourceType') === false);
  assert.ok(template.includes('wx:for="{{detail.confirmations}}"'));
  assert.ok(template.includes('item.photo_names_text'));
  assert.ok(template.includes('data-key="{{item.key}}"'));
});

test('M180 pull-down blocks a SPEC draft with uploaded photo: zero requests and unchanged draft/key/balance', async () => {
  const backend = createBackend();
  const context = setupPage(backend);
  await openSpec(context);
  const { page } = context;
  const row = page.data.candidate.candidates[0];
  choose(page, row.key, true);
  enterQuantity(page, row.key, '2.5');
  await page.onChoosePhoto();
  assert.equal(page.data.draftPhotos.length, 1);
  assert.equal(page.data.selectedAllocationCount, 1);
  assert.equal(page.data.candidateLine.remaining_quantity_text, '5');
  assert.ok(page.data.clientRequestId);
  const before = outboundDraftSnapshot(page);

  // The server has newer balances, but this pull-down cannot fetch either
  // detail or candidates: keeping the old draft usable would be unsafe.
  backend.state.detail.lines.find((line) => line.line_id === L_SPEC).remaining_quantity = '1.0000';
  backend.state.spec.line.remaining_quantity = '1.0000';
  backend.state.spec.candidates[0].remaining_quantity = '1.0000';
  context.calls.length = 0;
  await page.onPullDownRefresh();

  assert.equal(context.calls.length, 0, 'an active draft sends no detail/candidate GET');
  assert.equal(context.toasts.length, 1);
  assert.equal(context.toasts[0].title, '当前有出库草稿，请先完成或返回');
  assert.equal(context.toasts[0].icon, 'none');
  assert.equal(context.stopPullDownCount(), 1);
  assert.deepEqual(outboundDraftSnapshot(page), before);
  assert.equal(page.data.candidateLine.remaining_quantity_text, '5');
  assert.equal(page.data.candidate.candidates[0].remaining_quantity, '5.0000');
  assert.equal(page.data.candidate.candidates[0].quantity, '2.5');
});

test('M180 pull-down blocks a PALLET candidate alone and a pending failed-photo draft', async () => {
  const palletContext = setupPage(createBackend());
  await openPallet(palletContext);
  const palletBefore = outboundDraftSnapshot(palletContext.page);
  palletContext.calls.length = 0;
  await palletContext.page.onPullDownRefresh();
  assert.equal(palletContext.calls.length, 0);
  assert.equal(palletContext.toasts[0].title, '当前有出库草稿，请先完成或返回');
  assert.deepEqual(outboundDraftSnapshot(palletContext.page), palletBefore);
  assert.equal(palletContext.stopPullDownCount(), 1);

  const pendingContext = setupPage(createBackend(), {
    uploadHandler: async () => { throw networkError(); },
  });
  await openSpec(pendingContext);
  const { page } = pendingContext;
  const row = page.data.candidate.candidates[0];
  choose(page, row.key, true);
  enterQuantity(page, row.key, '2.5');
  await page.onChoosePhoto();
  assert.equal(page.data.draftPhotos.length, 0);
  assert.ok(page.data.pendingPhotoPath);
  assert.equal(pendingContext.uploads.length, 1);
  const pendingBefore = outboundDraftSnapshot(page);
  pendingContext.calls.length = 0;
  await page.onPullDownRefresh();
  assert.equal(pendingContext.calls.length, 0);
  assert.equal(pendingContext.uploads.length, 1, 'pull-down never retries or replaces the pending upload');
  assert.equal(pendingContext.toasts[0].title, '当前有出库草稿，请先完成或返回');
  assert.deepEqual(outboundDraftSnapshot(page), pendingBefore);
  assert.ok(page.data.pendingPhotoPath);
  assert.equal(page.data.candidate.candidates[0].quantity, '2.5');
  assert.equal(pendingContext.stopPullDownCount(), 1);
});

test('M180 pull-down keeps an unresolved confirmation locked and leaves reconciliation to its explicit action', async () => {
  const backend = createBackend({
    onConfirm: async (options, state) => {
      defaultConfirmResponse(state, options);
      throw networkError();
    },
  });
  const context = setupPage(backend);
  await openPallet(context);
  const { page } = context;
  await page.onChoosePhoto();
  await page.onConfirmOutbound();
  assert.equal(page.data.submissionLocked, true);
  assert.equal(page.data.editDisabled, true);
  assert.equal(page.data.navigationDisabled, true);
  const before = outboundDraftSnapshot(page);
  const originalKey = page.data.clientRequestId;
  const originalPosts = confirmPosts(context.calls).length;
  assert.equal(originalPosts, 1);
  context.calls.length = 0;

  await page.onPullDownRefresh();
  assert.equal(context.calls.length, 0, 'pull-down does not call the detail reconcile GET');
  assert.equal(context.toasts.length, 1);
  assert.equal(context.toasts[0].title, '当前有出库草稿，请先完成或返回');
  assert.equal(context.stopPullDownCount(), 1);
  assert.equal(page.data.submissionLocked, true);
  assert.equal(page.data.editDisabled, true);
  assert.equal(page.data.navigationDisabled, true);
  assert.equal(page.data.clientRequestId, originalKey);
  assert.deepEqual(outboundDraftSnapshot(page), before);
  assert.equal(confirmPosts(context.calls).length, 0);

  await page.onReconcileUnknownResult();
  assert.equal(page.data.submissionLocked, false);
  assert.equal(page.data.selectedLineId, '');
  assert.equal(confirmPosts(context.calls).length, 0, 'explicit reconciliation still only GETs detail');
  assert.match(page.data.successMessage, /出库确认成功/);
});

test('M180 pull-down without interaction still refreshes both the list and an open detail', async () => {
  const backend = createBackend();
  const context = setupPage(backend);
  await openList(context);
  const { page } = context;
  assert.equal(page.data.orders.length, 1);
  assert.equal(page.data.detailOrderId, '');

  backend.state.detail.source_document_no = 'SRC-180-LIST';
  context.calls.length = 0;
  await page.onPullDownRefresh();
  assert.equal(context.calls.length, 1);
  assert.equal(urlOf(context.calls[0]).pathname, ORDERS_PATH);
  assert.equal(page.data.orders[0].source_document_no, 'SRC-180-LIST');
  assert.equal(context.toasts.length, 0);
  assert.equal(context.stopPullDownCount(), 1);

  await page.openDetail(ORDER_ID);
  backend.state.detail.source_document_no = 'SRC-180-DETAIL';
  context.calls.length = 0;
  await page.onPullDownRefresh();
  assert.equal(context.calls.length, 2, 'detail pull-down refreshes the open detail and the list');
  assert.deepEqual(
    context.calls.map((options) => urlOf(options).pathname).sort(),
    [ORDERS_PATH, `${ORDERS_PATH}/${ORDER_ID}`].sort(),
  );
  assert.equal(page.data.detail.source_document_no, 'SRC-180-DETAIL');
  assert.equal(page.data.detailLoading, false);
  assert.equal(page.data.detailError, '');
  assert.equal(page.data.detailRefreshError, '');
  assert.equal(page.data.orders[0].source_document_no, 'SRC-180-DETAIL');
  assert.equal(context.toasts.length, 0);
  assert.equal(context.stopPullDownCount(), 2);
});

test('M180 failed detail refresh keeps the displayed detail and retries without entering destructive clearing', async () => {
  let failDetail = false;
  const backend = createBackend({
    onDetailRead: async (options, state) => {
      if (failDetail) throw networkError();
      return clone(state.detail);
    },
  });
  const context = setupPage(backend);
  await openDetail(context);
  const { page } = context;
  const beforeDetail = clone(page.data.detail);
  failDetail = true;
  backend.state.detail.source_document_no = 'SRC-180-NEW';
  context.calls.length = 0;

  await page.onPullDownRefresh();
  assert.equal(context.calls.length, 2, 'failed detail refresh still asked detail and list, never candidates');
  assert.deepEqual(page.data.detail, beforeDetail);
  assert.equal(page.data.detailLoading, false);
  assert.equal(page.data.detailError, '');
  assert.equal(
    page.data.detailRefreshError,
    '刷新详情失败：网络连接失败。已保留当前页面和已有内容。',
  );
  assert.equal(page.data.navigationDisabled, false);
  assert.equal(page.data.editDisabled, true);
  assert.equal(context.toasts.length, 0);
  assert.equal(context.stopPullDownCount(), 1);

  context.calls.length = 0;
  await page.onDetailRetry();
  assert.equal(context.calls.length, 1, 'retrying a displayed page only re-reads its detail');
  assert.equal(urlOf(context.calls[0]).pathname, `${ORDERS_PATH}/${ORDER_ID}`);
  assert.deepEqual(page.data.detail, beforeDetail);
  assert.equal(page.data.detailLoading, false);
  assert.equal(page.data.detailError, '');
  assert.match(page.data.detailRefreshError, /^刷新详情失败：/);
  assert.equal(context.toasts.length, 0);

  failDetail = false;
  context.calls.length = 0;
  await page.onDetailRefreshRetry();
  assert.equal(context.calls.length, 1);
  assert.equal(page.data.detail.source_document_no, 'SRC-180-NEW');
  assert.equal(page.data.detailRefreshError, '');
  assert.equal(page.data.detailError, '');
  assert.equal(page.data.detailLoading, false);
  assert.equal(context.stopPullDownCount(), 1);
});

test('M180 a preserved-draft detail refresh failure keeps draft/photo/key; retry cannot update only the detail', async () => {
  let failDetail = false;
  const backend = createBackend({
    onDetailRead: async (options, state) => {
      if (failDetail) throw networkError();
      return clone(state.detail);
    },
  });
  const context = setupPage(backend);
  await openSpec(context);
  const { page } = context;
  const row = page.data.candidate.candidates[0];
  choose(page, row.key, true);
  enterQuantity(page, row.key, '2.5');
  await page.onChoosePhoto();
  failDetail = true;
  const before = outboundDraftSnapshot(page);
  assert.equal(page.data.editDisabled, false);
  assert.equal(page.data.confirmDisabled, false);
  context.calls.length = 0;

  await page.loadDetail(ORDER_ID, { preserveInteraction: true });
  assert.equal(context.calls.length, 1);
  assert.equal(urlOf(context.calls[0]).pathname, `${ORDERS_PATH}/${ORDER_ID}`);
  assert.deepEqual(outboundDraftSnapshot(page), before);
  assert.equal(page.data.selectedAllocationCount, 1);
  assert.equal(page.data.draftPhotos.length, 1);
  assert.equal(page.data.candidateLine.remaining_quantity_text, '5');
  assert.equal(page.data.detailLoading, false);
  assert.equal(page.data.detailError, '');
  assert.equal(
    page.data.detailRefreshError,
    '刷新详情失败：网络连接失败。已保留当前页面和已有内容。',
  );
  assert.equal(page.data.editDisabled, false);
  assert.equal(page.data.confirmDisabled, false);

  context.calls.length = 0;
  await page.onDetailRetry();
  assert.equal(context.calls.length, 0, 'a draft blocks a half-refresh, even through the displayed-page retry');
  assert.equal(context.toasts.length, 1);
  assert.equal(context.toasts[0].title, '当前有出库草稿，请先完成或返回');
  assert.deepEqual(outboundDraftSnapshot(page), before);
  assert.equal(page.data.detailLoading, false);
  assert.match(page.data.detailRefreshError, /^刷新详情失败：/);
  assert.equal(page.data.editDisabled, false);
  assert.equal(page.data.confirmDisabled, false);
});

test('M180 template wires the non-destructive detail notice to the safe retry handler', () => {
  const template = fs.readFileSync(
    path.join(__dirname, '..', 'pages', 'prewarehouse-outbound', 'index.wxml'),
    'utf8',
  );
  const page = fs.readFileSync(
    path.join(__dirname, '..', 'pages', 'prewarehouse-outbound', 'index.js'),
    'utf8',
  );
  assert.ok(template.includes('wx:if="{{detailRefreshError}}"'));
  assert.ok(template.includes('{{detailRefreshError}}'));
  assert.ok(template.includes('bindtap="onDetailRefreshRetry"'));
  assert.ok(page.includes('当前有出库草稿，请先完成或返回'));
  assert.ok(page.includes('hasUnfinishedOutboundInteraction(this.data)'));
});

test('M225 withdrawn outbound orders decorate safely and block candidate, upload and confirm writes', async () => {
  assert.equal(decorateOutboundOrder(makeDetail()).withdrawn, false);
  assert.equal(decorateOutboundOrder(makeDetail({ withdrawn: false })).withdrawn, false);
  const decorated = decorateOutboundOrder(makeDetail({
    withdrawn: true,
    withdrawn_at: '2026-12-28T05:00:00Z',
    withdrawn_by: '主管',
    withdraw_reason: '现场撤回入库',
  }));
  assert.equal(decorated.withdrawn, true);
  assert.equal(decorated.withdrawn_at_text, '12-28 13:00');
  assert.equal(decorated.withdrawn_by_text, '主管');
  assert.equal(decorated.withdraw_reason_text, '现场撤回入库');

  const backend = createBackend({
    detail: makeDetail({
      withdrawn: true,
      withdrawn_at: '2026-12-28T05:00:00Z',
      withdrawn_by: '主管',
      withdraw_reason: '现场撤回入库',
    }),
  });
  const context = setupPage(backend);
  await openDetail(context);
  const { page } = context;
  assert.equal(page.data.detail.withdrawn, true);
  assert.equal(page.data.detail.withdraw_reason_text, '现场撤回入库');
  assert.equal(page.data.detail.status, 'PARTIAL');
  assert.equal(page.data.orders.length, 1);
  assert.equal(page.data.orders[0].withdrawn, true);
  assert.equal(page.data.editDisabled, true);
  assert.equal(page.data.photoButtonDisabled, true);
  assert.equal(page.data.retryPhotoDisabled, true);
  assert.equal(page.data.photoRemoveDisabled, true);
  assert.equal(page.data.confirmDisabled, true);
  assert.equal(page.data.detail.confirmations.length, 1, 'existing confirmations stay readable');

  const callsBefore = context.calls.length;
  const uploadsBefore = context.uploads.length;
  await page.onLineOutboundTap(eventOf(L_PALLET));
  await page.onConfirmOutbound();
  await page.onChoosePhoto();
  await page.onRetryUploadPhoto();
  assert.equal(context.calls.length, callsBefore);
  assert.equal(context.uploads.length, uploadsBefore);
  assert.equal(page.data.selectedLineId, '');
  assert.equal(page.data.candidate, null);
  assert.equal(confirmPosts(context.calls).length, 0);

  page.applyPatch({
    selectedLineId: L_PALLET,
    candidate: clone(makePalletCandidate()),
    candidateLine: clone(LINE_PALLET),
    draftPhotos: [{
      photo_id: 'stale-photo',
      file_name: '旧照片.jpg',
      preview_path: '/tmp/stale-photo.jpg',
    }],
    pendingPhotoPath: '/tmp/stale-pending.jpg',
  });
  assert.equal(page.data.editDisabled, true);
  assert.equal(page.data.photoButtonDisabled, true);
  assert.equal(page.data.photoRemoveDisabled, true);
  assert.equal(page.data.retryPhotoDisabled, true);
  assert.equal(page.data.confirmDisabled, true);
  const staleCalls = context.calls.length;
  const staleUploads = context.uploads.length;
  await page.fetchLineCandidate(L_PALLET);
  await page.onChoosePhoto();
  await page.onRetryUploadPhoto();
  await page.performPhotoUpload('/tmp/stale.jpg', {
    viewSeq: page.viewSeq,
    lineSeq: page.lineSeq,
    warehouseId: page.data.warehouseId,
    orderId: ORDER_ID,
    lineId: L_PALLET,
  }, page.uploadSeq + 1);
  await page.sendConfirmationPayload({
    mode: 'PALLET',
    client_request_id: 'stale-m225',
    label_photo_ids: ['stale-photo'],
    allocations: [],
  });
  await page.onConfirmOutbound();
  assert.equal(context.calls.length, staleCalls);
  assert.equal(context.uploads.length, staleUploads);
  assert.equal(confirmPosts(context.calls).length, 0);
  assert.equal(page.data.submitting, false);

  const template = fs.readFileSync(
    path.join(__dirname, '..', 'pages', 'prewarehouse-outbound', 'index.wxml'),
    'utf8',
  );
  for (const marker of [
    '已撤回入库',
    'wx:if="{{detail.withdrawn}}"',
    'wx:if="{{item.withdrawn}}"',
    "wx:if=\"{{canWrite && !detail.withdrawn && item.status !== 'COMPLETED'}}\"",
    'wx:if="{{selectedLineId === item.line_id && !detail.withdrawn}}"',
  ]) {
    assert.ok(template.includes(marker), marker);
  }
});

test('M225 409 ORDER_WITHDRAWN on the outbound page shows a local message, refreshes read-only and never resends', async () => {
  assert.equal(
    describeOutboundConflict('ORDER_WITHDRAWN'),
    '该出库单已撤回入库，不能继续办理；已刷新最新状态。',
  );
  let confirmAttempts = 0;
  const backend = createBackend({
    onConfirm: async (options, state) => {
      confirmAttempts += 1;
      state.detail = makeDetail({
        withdrawn: true,
        withdrawn_at: '2026-12-28T05:00:00Z',
        withdrawn_by: '主管',
        withdraw_reason: '并发撤回入库',
      });
      throw httpError(409, {
        error: 'prewarehouse_outbound_conflict',
        reason: 'ORDER_WITHDRAWN',
        message: '服务端原文：已撤回',
      });
    },
  });
  const context = setupPage(backend);
  await openPallet(context);
  const { page } = context;
  await page.onChoosePhoto();
  const listGets = () => context.calls.filter((call) => (
    (!call.method || call.method === 'GET')
    && urlOf(call).pathname === ORDERS_PATH
  ));
  const detailGets = () => context.calls.filter((call) => (
    (!call.method || call.method === 'GET')
    && urlOf(call).pathname === `${ORDERS_PATH}/${ORDER_ID}`
  ));
  const beforeLists = listGets().length;
  const beforeDetails = detailGets().length;

  await page.onConfirmOutbound();
  assert.equal(confirmAttempts, 1);
  assert.equal(confirmPosts(context.calls).length, 1);
  assert.equal(page.data.detail.withdrawn, true);
  assert.equal(page.data.submitError, '该出库单已撤回入库，不能继续办理；已刷新最新状态。');
  assert.equal(page.data.submitError.includes('服务端原文'), false);
  assert.equal(page.data.selectedLineId, '');
  assert.equal(page.data.candidate, null);
  assert.equal(page.data.candidateLine, null);
  assert.equal(page.data.draftPhotos.length, 0);
  assert.equal(page.data.submitting, false);
  assert.equal(page.data.submissionLocked, false);
  assert.equal(page.data.resyncing, false);
  assert.equal(page.data.confirmDisabled, true);
  assert.equal(page.data.photoButtonDisabled, true);
  assert.equal(page.data.editDisabled, true);
  assert.equal(listGets().length, beforeLists + 1);
  assert.equal(detailGets().length, beforeDetails + 1);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(confirmPosts(context.calls).length, 1, 'ORDER_WITHDRAWN is never auto resent');

  const callsAfter = context.calls.length;
  const uploadsAfter = context.uploads.length;
  await page.onLineOutboundTap(eventOf(L_PALLET));
  await page.onConfirmOutbound();
  await page.onChoosePhoto();
  assert.equal(context.calls.length, callsAfter);
  assert.equal(context.uploads.length, uploadsAfter);
  assert.equal(confirmPosts(context.calls).length, 1);
  assert.equal(page.data.selectedLineId, '');
});

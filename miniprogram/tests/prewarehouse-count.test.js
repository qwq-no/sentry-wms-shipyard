const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  buildCloseSessionPath,
  buildCreateSessionPath,
  buildDeliveryNotesPath,
  buildRegistrationPath,
  buildRegistrationPayload,
  buildSessionPath,
  closeConfirmText,
  decorateCountPayload,
  decorateCountObject,
  decorateDeliveryNote,
  describeCountError,
  exactPalletMatches,
  filterObjectsByKeyword,
  groupVisibleObjects,
  hasPrewarehouseCountAccess,
  isAlreadyRegisteredError,
  isCountConflictError,
  isSessionClosedError,
  isValidActualQuantity,
  mergeDraftIntoObject,
  needsPrewarehouseCountPermission,
  prewarehouseCountAccessError,
  validateRegistrationForm,
  visibleObjectsForTab,
} = require('../utils/prewarehouse-count');
const {
  installMock,
  instantiate,
  loadPage,
} = require('./page-harness');

const NOTES_PATH = '/shipyard/prewarehouse/counting/delivery-notes';
const SESSIONS_PATH = '/shipyard/prewarehouse/counting/sessions';
const OPEN_ID = '00000000-0000-4000-8000-000000000149';
const CLOSED_ID = '00000000-0000-4000-8000-000000000150';
const NEW_ID = '00000000-0000-4000-8000-000000000151';
const ACCESS = {
  warehouseId: 11,
  user: {
    role: 'RECEIVER',
    allowed_pages: ['dashboard', 'inbound'],
  },
};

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

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function urlOf(options) {
  return new URL(`http://localhost${options.path}`);
}

function requestError(statusCode, code, message = '', extra = {}) {
  const error = new Error(message || code);
  error.statusCode = statusCode;
  error.code = code;
  error.response = {
    statusCode,
    data: {
      error: code,
      message,
      ...extra,
    },
  };
  return error;
}

function networkError() {
  const error = new Error('socket hang up');
  error.statusCode = 0;
  error.networkError = true;
  return error;
}

function makeNewObjects() {
  return [
    {
      object_type: 'PALLET_GROUP',
      object_id: 'obj-new-1',
      ship_no: 'H-NEW',
      pallet_no: 'P-NEW-1',
      pallet_description: '新单托盘一',
      item_name: '新单物资甲',
      specification: 'N-1',
      item_count: 1,
      listed_quantity_total: '1.0000',
      registered: false,
      lines: [
        {
          line_kind: 'PALLET_ITEM',
          line_id: 'line-new-1',
          drawing_no: 'DWG-N1',
          item_name: '新单物资甲',
          unit: '件',
          listed_quantity: '1.0000',
        },
      ],
    },
    {
      object_type: 'PALLET_GROUP',
      object_id: 'obj-new-2',
      ship_no: 'H-NEW-2',
      pallet_no: 'P-NEW-2',
      pallet_description: '新单托盘二',
      item_name: '新单物资乙',
      specification: 'N-2',
      item_count: 2,
      listed_quantity_total: '5.0000',
      registered: false,
      lines: [
        {
          line_kind: 'PALLET_ITEM',
          line_id: 'line-new-2a',
          drawing_no: 'DWG-N2',
          item_name: '新单物资乙',
          unit: '件',
          listed_quantity: '2.0000',
        },
        {
          line_kind: 'PALLET_ITEM',
          line_id: 'line-new-2b',
          drawing_no: 'DWG-N3',
          item_name: '新单物资丙',
          unit: '根',
          listed_quantity: '3.0000',
        },
      ],
    },
    {
      object_type: 'POOL',
      object_id: 'obj-new-pool',
      ship_no: 'H-NEW',
      pallet_no: null,
      pallet_description: '新单无托盘描述',
      item_name: '新单散件',
      specification: 'N-POOL',
      item_count: 1,
      listed_quantity_total: '2.0000',
      registered: false,
      lines: [
        {
          line_kind: 'POOL_LINE',
          line_id: 'line-new-pool',
          drawing_no: 'DWG-NP',
          item_name: '新单散件',
          unit: '件',
          listed_quantity: '2.0000',
        },
      ],
    },
  ];
}

function makeOpenObjects() {
  return [
    {
      object_type: 'PALLET_GROUP',
      object_id: 'obj-u1',
      ship_no: 'H-OPEN',
      pallet_no: 'P-100',
      pallet_description: '木托甲',
      item_name: '甲法兰',
      specification: 'DN100',
      item_count: 2,
      listed_quantity_total: '9.0000',
      registered: false,
      lines: [
        {
          line_kind: 'PALLET_ITEM',
          line_id: 'line-u1-a',
          drawing_no: 'DWG-A1',
          item_name: '甲法兰',
          unit: '件',
          listed_quantity: '4.0000',
        },
        {
          line_kind: 'PALLET_ITEM',
          line_id: 'line-u1-b',
          drawing_no: 'DWG-A2',
          item_name: '甲垫片',
          unit: '件',
          listed_quantity: '5.0000',
        },
      ],
    },
    {
      object_type: 'PALLET_GROUP',
      object_id: 'obj-dup1',
      ship_no: 'H-OPEN',
      pallet_no: 'P-DUP',
      pallet_description: '重复托盘一',
      item_name: '乙垫片',
      specification: 'DUP-SPEC-1',
      item_count: 1,
      listed_quantity_total: '2.0000',
      registered: false,
      lines: [
        {
          line_kind: 'PALLET_ITEM',
          line_id: 'line-dup1',
          drawing_no: 'DWG-D1',
          item_name: '乙垫片',
          unit: '件',
          listed_quantity: '2.0000',
        },
      ],
    },
    {
      object_type: 'PALLET_GROUP',
      object_id: 'obj-dup2',
      ship_no: 'H-OPEN',
      pallet_no: 'P-DUP',
      pallet_description: '重复托盘二',
      item_name: '乙垫片二',
      specification: 'DUP-SPEC-2',
      item_count: 1,
      listed_quantity_total: '1.0000',
      registered: false,
      lines: [
        {
          line_kind: 'PALLET_ITEM',
          line_id: 'line-dup2',
          drawing_no: 'DWG-D2',
          item_name: '乙垫片二',
          unit: '件',
          listed_quantity: '1.0000',
        },
      ],
    },
    {
      object_type: 'POOL',
      object_id: 'obj-pool-u',
      ship_no: 'H-OPEN',
      pallet_no: null,
      pallet_description: '无托散件描述',
      item_name: '散件甲',
      specification: '散件规格',
      item_count: 1,
      listed_quantity_total: '2.0000',
      registered: false,
      lines: [
        {
          line_kind: 'POOL_LINE',
          line_id: 'line-pool-u',
          drawing_no: 'DWG-P',
          item_name: '散件甲',
          unit: '件',
          listed_quantity: '2.0000',
        },
      ],
    },
    {
      object_type: 'PALLET_GROUP',
      object_id: 'obj-r',
      ship_no: 'H-OPEN',
      pallet_no: 'R-300',
      pallet_description: '已登记托盘',
      item_name: '已登记物资',
      specification: 'R-SPEC',
      item_count: 2,
      listed_quantity_total: '6.0000',
      registered: true,
      registration: {
        record_id: 'rec-r',
        actual_storage_location: '库位甲',
        recorded_by: 'receiver-x',
        recorded_at: '2026-12-25T02:30:00Z',
        lines: [
          { line_id: 'line-r1', actual_quantity: '3.5000' },
          { line_id: 'line-r2', actual_quantity: '0.0000' },
        ],
      },
      lines: [
        {
          line_kind: 'PALLET_ITEM',
          line_id: 'line-r1',
          drawing_no: 'DWG-R1',
          item_name: '已登记物资',
          unit: '件',
          listed_quantity: '5.0000',
        },
        {
          line_kind: 'PALLET_ITEM',
          line_id: 'line-r2',
          drawing_no: null,
          item_name: '辅材',
          unit: null,
          listed_quantity: '1.0000',
        },
      ],
    },
    {
      object_type: 'POOL',
      object_id: 'obj-pool-r',
      ship_no: 'H-OPEN',
      pallet_no: null,
      pallet_description: '已登记无托',
      item_name: '已登记散件',
      specification: 'P-R-SPEC',
      item_count: 1,
      listed_quantity_total: '1.0000',
      registered: true,
      registration: {
        record_id: 'rec-pool-r',
        actual_storage_location: '库位乙',
        recorded_by: 'receiver-y',
        recorded_at: '2026-12-25T02:45:00Z',
        lines: [{ line_id: 'line-pool-r', actual_quantity: '1.0000' }],
      },
      lines: [
        {
          line_kind: 'POOL_LINE',
          line_id: 'line-pool-r',
          drawing_no: 'DWG-PR',
          item_name: '已登记散件',
          unit: '件',
          listed_quantity: '1.0000',
        },
      ],
    },
  ];
}

function recountSession(session, objects) {
  const pallets = objects.filter((object) => object.object_type === 'PALLET_GROUP');
  const pools = objects.filter((object) => object.object_type === 'POOL');
  let lineTotal = 0;
  let lineRegistered = 0;
  for (const object of objects) {
    const lineCount = object.lines.length;
    lineTotal += lineCount;
    if (object.registered) lineRegistered += lineCount;
  }
  Object.assign(session, {
    pallet_total: pallets.length,
    pallet_registered: pallets.filter((object) => object.registered).length,
    pallet_unregistered: pallets.filter((object) => !object.registered).length,
    pool_total: pools.length,
    pool_registered: pools.filter((object) => object.registered).length,
    pool_unregistered: pools.filter((object) => !object.registered).length,
    line_total: lineTotal,
    line_registered: lineRegistered,
    line_unregistered: lineTotal - lineRegistered,
  });
  return session;
}

function makeDefaultState() {
  const newObjects = makeNewObjects();
  const newNote = recountSession({
    warehouse_id: 11,
    delivery_note_no: 'DN-NEW',
    session_id: null,
    status: 'NOT_STARTED',
    ship_nos: ['H-NEW', 'H-NEW-2'],
    opened_by: null,
    opened_at: null,
    closed_by: null,
    closed_at: null,
  }, newObjects);

  const openObjects = makeOpenObjects();
  const openNote = recountSession({
    warehouse_id: 11,
    delivery_note_no: 'DN-OPEN',
    session_id: OPEN_ID,
    status: 'OPEN',
    ship_nos: ['H-OPEN'],
    opened_by: 'receiver-a',
    opened_at: '2026-12-25T01:00:00Z',
    closed_by: null,
    closed_at: null,
  }, openObjects);

  const closedObjects = makeOpenObjects();
  const closedNote = recountSession({
    warehouse_id: 11,
    delivery_note_no: 'DN-CLOSED',
    session_id: CLOSED_ID,
    status: 'CLOSED',
    ship_nos: ['H-DONE'],
    opened_by: 'receiver-a',
    opened_at: '2026-12-24T23:00:00Z',
    closed_by: 'receiver-b',
    closed_at: '2026-12-25T03:00:00Z',
  }, closedObjects);

  return {
    notes: [clone(newNote), clone(openNote), clone(closedNote)],
    sessions: new Map([
      [OPEN_ID, { session: clone(openNote), objects: clone(openObjects) }],
      [CLOSED_ID, { session: clone(closedNote), objects: clone(closedObjects) }],
    ]),
    newObjects,
  };
}

function syncNote(state, session) {
  const index = state.notes.findIndex((note) => (
    note.delivery_note_no === session.delivery_note_no
  ));
  if (index >= 0) state.notes[index] = clone(session);
}

function makeBackend(state = makeDefaultState()) {
  const handler = async (options) => {
    const url = urlOf(options);
    const method = String(options.method || 'GET').toUpperCase();
    if (url.pathname === NOTES_PATH && method === 'GET') {
      const warehouseId = Number(url.searchParams.get('warehouse_id'));
      const notes = state.notes.filter((note) => Number(note.warehouse_id) === warehouseId);
      return {
        warehouse_id: warehouseId,
        delivery_notes: clone(notes),
        total: notes.length,
      };
    }
    if (url.pathname === SESSIONS_PATH && method === 'POST') {
      const noteNo = String(options.data?.delivery_note_no || '').trim();
      const noteIndex = state.notes.findIndex((note) => note.delivery_note_no === noteNo);
      if (noteIndex < 0) {
        throw requestError(404, 'prewarehouse_delivery_note_not_found', '该送货单不存在');
      }
      const note = state.notes[noteIndex];
      if (note.status === 'CLOSED') {
        throw requestError(409, 'prewarehouse_count_session_closed', '该送货单清点已结束');
      }
      if (note.status === 'OPEN' && note.session_id && state.sessions.has(note.session_id)) {
        return { ...clone(state.sessions.get(note.session_id)), reason: 'already_open' };
      }
      const objects = makeNewObjects();
      const session = recountSession({
        ...clone(note),
        session_id: NEW_ID,
        status: 'OPEN',
        opened_by: 'receiver-a',
        opened_at: '2026-12-25T05:00:00Z',
        closed_by: null,
        closed_at: null,
      }, objects);
      state.sessions.set(NEW_ID, { session, objects });
      state.notes[noteIndex] = clone(session);
      return { ...clone({ session, objects }), reason: 'created' };
    }
    let match = url.pathname.match(
      /^\/shipyard\/prewarehouse\/counting\/sessions\/([^/]+)\/registrations$/,
    );
    if (match && method === 'POST') {
      const sessionId = decodeURIComponent(match[1]);
      const item = state.sessions.get(sessionId);
      if (!item) {
        throw requestError(404, 'prewarehouse_count_session_not_found', '清点会话不存在');
      }
      if (item.session.status === 'CLOSED') {
        throw requestError(409, 'prewarehouse_count_session_closed', '该送货单清点已结束');
      }
      const payload = options.data || {};
      const object = item.objects.find((candidate) => (
        candidate.object_type === payload.object_type
        && candidate.object_id === payload.object_id
      ));
      if (!object) {
        throw requestError(422, 'prewarehouse_count_registration_invalid', '对象不在会话中', {
          diagnostics: [{ code: 'OBJECT_NOT_IN_SESSION', message: '对象不属于本会话' }],
        });
      }
      if (object.registered) {
        throw requestError(409, 'prewarehouse_count_already_registered', '该对象已登记');
      }
      if (!payload.actual_storage_location || !String(payload.actual_storage_location).trim()) {
        throw requestError(422, 'prewarehouse_count_registration_invalid', '库位必填', {
          diagnostics: [{ code: 'INVALID_ACTUAL_STORAGE_LOCATION', message: '库位无效' }],
        });
      }
      const expected = object.lines.map((line) => line.line_id).sort();
      const submitted = (payload.lines || []).map((line) => line.line_id).sort();
      if (
        expected.length !== submitted.length
        || expected.some((lineId, index) => lineId !== submitted[index])
      ) {
        throw requestError(422, 'prewarehouse_count_registration_invalid', '行覆盖不正确', {
          diagnostics: [
            ...(expected.length > submitted.length ? [{ code: 'MISSING_LINE' }] : []),
            ...(submitted.length > expected.length ? [{ code: 'UNEXPECTED_LINE' }] : []),
          ],
        });
      }
      object.registered = true;
      object.registration = {
        record_id: `rec-${object.object_id}`,
        actual_storage_location: String(payload.actual_storage_location).trim(),
        recorded_by: 'tester',
        recorded_at: '2026-12-25T06:00:00Z',
        lines: (payload.lines || []).map((line) => ({
          line_id: line.line_id,
          actual_quantity: String(line.actual_quantity),
        })),
      };
      recountSession(item.session, item.objects);
      syncNote(state, item.session);
      return { ...clone(item), reason: 'registered' };
    }
    match = url.pathname.match(
      /^\/shipyard\/prewarehouse\/counting\/sessions\/([^/]+)\/close$/,
    );
    if (match && method === 'POST') {
      const sessionId = decodeURIComponent(match[1]);
      const item = state.sessions.get(sessionId);
      if (!item) {
        throw requestError(404, 'prewarehouse_count_session_not_found', '清点会话不存在');
      }
      if (item.session.status === 'CLOSED') {
        return { ...clone(item), reason: 'already_closed' };
      }
      item.session.status = 'CLOSED';
      item.session.closed_by = 'tester';
      item.session.closed_at = '2026-12-25T07:00:00Z';
      syncNote(state, item.session);
      return { ...clone(item), reason: 'closed' };
    }
    match = url.pathname.match(/^\/shipyard\/prewarehouse\/counting\/sessions\/([^/]+)$/);
    if (match && method === 'GET') {
      const sessionId = decodeURIComponent(match[1]);
      const item = state.sessions.get(sessionId);
      if (!item) {
        throw requestError(404, 'prewarehouse_count_session_not_found', '清点会话不存在');
      }
      return clone(item);
    }
    throw new Error(`unexpected request ${method} ${options.path}`);
  };
  handler.state = state;
  return handler;
}

function setupPage(handler, { session = ACCESS } = {}) {
  const calls = [];
  const savedSessions = [];
  const navigations = [];
  const modalCalls = [];
  let currentSession = session;
  let activeHandler = handler;
  let modalResponder = { confirm: true };
  let stopPullDownCount = 0;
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
      return activeHandler(options);
    },
  });
  global.wx = {
    navigateTo: (options) => navigations.push(options),
    reLaunch: (options) => navigations.push(options),
    showToast: () => {},
    stopPullDownRefresh: () => {
      stopPullDownCount += 1;
    },
    showModal: (options) => {
      modalCalls.push(options);
      const result = typeof modalResponder === 'function'
        ? modalResponder(options)
        : modalResponder;
      if (result && typeof result.then === 'function') {
        result.then((value) => options.success?.(value));
        return;
      }
      if (result && typeof result === 'object' && Object.hasOwn(result, 'confirm')) {
        options.success?.(result);
        return;
      }
      options.success?.({ confirm: result !== false, cancel: result === false });
    },
    nextTick: (callback) => callback(),
  };
  const page = instantiate(loadPage('pages/prewarehouse-count/index.js'));
  const onLoadResult = page.onLoad();
  return {
    page,
    calls,
    savedSessions,
    navigations,
    modalCalls,
    onLoadResult,
    setSession: (next) => {
      currentSession = next;
    },
    setHandler: (next) => {
      activeHandler = next;
    },
    setModalResponder: (next) => {
      modalResponder = next;
    },
    stopPullDownCount: () => stopPullDownCount,
  };
}

async function loadList(handler, options = {}) {
  const context = setupPage(handler, options);
  await context.page.onShow();
  return context;
}

function eventFor(dataset, detail = {}) {
  return { currentTarget: { dataset }, detail };
}

async function openNote(context, noteNo = 'DN-OPEN') {
  await context.page.onDeliveryNoteTap(eventFor({ note: noteNo }));
}

async function selectUnregisteredForm(context) {
  context.page.onKeywordInput(eventFor({}, { value: 'P-100' }));
  context.page.onConfirmObjectSearch();
  assert.equal(context.page.data.selectedObjectKey, 'PALLET_GROUP:obj-u1');
}

function fillDraft(context, { first = '3.50', second = '0.0000', location = ' A-01 ' } = {}) {
  context.page.onLineQuantityInput(eventFor({ index: 0 }, { value: first }));
  context.page.onLineQuantityInput(eventFor({ index: 1 }, { value: second }));
  context.page.onFormLocationInput(eventFor({}, { value: location }));
}

function isRegistrationCall(options) {
  return String(options.method || 'GET').toUpperCase() === 'POST'
    && /\/counting\/sessions\/[^/]+\/registrations$/.test(urlOf(options).pathname);
}

function isCloseCall(options) {
  return String(options.method || 'GET').toUpperCase() === 'POST'
    && /\/counting\/sessions\/[^/]+\/close$/.test(urlOf(options).pathname);
}

function isSessionGet(options) {
  return String(options.method || 'GET').toUpperCase() === 'GET'
    && /\/counting\/sessions\/[^/]+$/.test(urlOf(options).pathname);
}

function isListGet(options) {
  return String(options.method || 'GET').toUpperCase() === 'GET'
    && urlOf(options).pathname === NOTES_PATH;
}

test('count access requires warehouse, user, eligible write role and confirmed inbound page grant', () => {
  for (const role of ['ADMIN', 'SHIPYARD_MANAGER', 'RECEIVER']) {
    assert.equal(hasPrewarehouseCountAccess({
      warehouseId: 11,
      user: { role, allowed_pages: ['dashboard', 'inbound'] },
    }), true, role);
  }
  for (const role of ['VIEWER', 'OUTBOUND', 'AUDITOR']) {
    assert.equal(hasPrewarehouseCountAccess({
      warehouseId: 11,
      user: { role, allowed_pages: ['inbound'] },
    }), false, role);
  }
  assert.equal(hasPrewarehouseCountAccess({
    warehouseId: null,
    user: { role: 'RECEIVER', allowed_pages: ['inbound'] },
  }), false);
  assert.equal(hasPrewarehouseCountAccess({
    warehouseId: '   ',
    user: { role: 'RECEIVER', allowed_pages: ['inbound'] },
  }), false);
  assert.equal(hasPrewarehouseCountAccess({
    warehouseId: 11,
    user: null,
  }), false);
  assert.equal(hasPrewarehouseCountAccess({
    warehouseId: 11,
    user: { role: 'RECEIVER' },
  }), false);
  assert.equal(hasPrewarehouseCountAccess({
    warehouseId: 11,
    user: { role: 'RECEIVER', allowed_pages: ['dashboard'] },
  }), false);

  const missing = { warehouseId: 11, user: { role: 'RECEIVER' } };
  assert.equal(needsPrewarehouseCountPermission(missing), true);
  assert.equal(needsPrewarehouseCountPermission({
    ...missing,
    user: { role: 'RECEIVER', allowed_pages: [] },
  }), false);
  assert.equal(needsPrewarehouseCountPermission({
    warehouseId: null,
    user: { role: 'RECEIVER' },
  }), false);
  assert.equal(prewarehouseCountAccessError({ warehouseId: null }), '请先选择仓库');
  assert.equal(prewarehouseCountAccessError({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ['inbound'] },
  }), '当前账号没有该作业权限');
  assert.equal(prewarehouseCountAccessError(ACCESS), '');
});

test('counting paths are scoped to B148 counting endpoints and encode session ids', () => {
  assert.equal(buildDeliveryNotesPath('11'), `${NOTES_PATH}?warehouse_id=11`);
  assert.equal(buildDeliveryNotesPath('A B'), `${NOTES_PATH}?warehouse_id=A%20B`);
  assert.equal(buildCreateSessionPath(), SESSIONS_PATH);
  assert.equal(buildSessionPath('a/b'), `${SESSIONS_PATH}/a%2Fb`);
  assert.equal(buildRegistrationPath('a/b'), `${SESSIONS_PATH}/a%2Fb/registrations`);
  assert.equal(buildCloseSessionPath('a/b'), `${SESSIONS_PATH}/a%2Fb/close`);
  for (const built of [
    buildDeliveryNotesPath(11),
    buildCreateSessionPath(),
    buildSessionPath(OPEN_ID),
    buildRegistrationPath(OPEN_ID),
    buildCloseSessionPath(OPEN_ID),
  ]) {
    assert.equal(built.includes('checklists'), false);
    assert.equal(built.includes('receipts'), false);
    assert.equal(built.includes('in-stock'), false);
    assert.equal(built.includes('pallet-groups'), false);
  }
});

test('delivery note, session and object decoration preserves backend order, counts and readonly quantities', () => {
  const state = makeDefaultState();
  const note = decorateDeliveryNote(state.notes[2]);
  assert.equal(note.status_label, '已结束');
  assert.equal(note.status_class, 'status-closed');
  assert.equal(note.ship_nos_text, 'H-DONE');
  assert.equal(note.line_total, 8);
  assert.equal(note.line_registered, 3);
  assert.equal(note.line_unregistered, 5);
  assert.equal(note.pallet_unregistered, 3);
  assert.equal(note.pool_unregistered, 1);
  assert.equal(note.closed_by_text, 'receiver-b');
  assert.equal(note.closed_at_text, '12-25 11:00');

  const parsed = decorateCountPayload({
    session: state.sessions.get(OPEN_ID).session,
    objects: state.sessions.get(OPEN_ID).objects,
  });
  assert.equal(parsed.session.is_open, true);
  assert.equal(parsed.session.unregistered_total, 4);
  assert.equal(parsed.session.registered_total, 2);
  assert.deepEqual(
    parsed.objects.map((object) => object.object_id),
    ['obj-u1', 'obj-dup1', 'obj-dup2', 'obj-pool-u', 'obj-r', 'obj-pool-r'],
  );
  const unregistered = parsed.objects.find((object) => object.object_id === 'obj-u1');
  assert.equal(unregistered.pallet_no_text, 'P-100');
  assert.equal(unregistered.lines[0].listed_quantity_text, '4');
  assert.deepEqual(unregistered.lines.map((line) => line.actual_quantity), ['', '']);
  assert.deepEqual(unregistered.lines.map((line) => line.actual_quantity_text), ['—', '—']);
  assert.equal(unregistered.registration, null);

  const registered = parsed.objects.find((object) => object.object_id === 'obj-r');
  assert.equal(registered.registration.actual_storage_location_text, '库位甲');
  assert.equal(registered.registration.recorded_by_text, 'receiver-x');
  assert.equal(registered.registration.recorded_at_text, '12-25 10:30');
  assert.deepEqual(
    registered.lines.map((line) => line.actual_quantity_text),
    ['3.5', '0'],
  );
  assert.equal(registered.lines[1].drawing_no_text, '—');
  assert.equal(registered.lines[1].unit_text, '—');

  const pool = parsed.objects.find((object) => object.object_id === 'obj-pool-u');
  assert.equal(pool.is_pool, true);
  assert.equal(pool.object_type_label, '无托盘货池');
  assert.equal(pool.pallet_no_text, '无托盘');
  assert.equal(decorateDeliveryNote({ status: 'UNKNOWN', ship_nos: [] }).status_label, 'UNKNOWN');
  assert.equal(decorateCountObject({}).key, 'PALLET_GROUP:');
});

test('pallet lookup is exact and keyword filtering covers all required fields case-insensitively', () => {
  const { objects } = decorateCountPayload({
    session: makeDefaultState().sessions.get(OPEN_ID).session,
    objects: makeDefaultState().sessions.get(OPEN_ID).objects,
  });
  assert.deepEqual(exactPalletMatches(objects, '  P-100  ').map((item) => item.object_id), ['obj-u1']);
  assert.deepEqual(exactPalletMatches(objects, 'p-100'), []);
  assert.deepEqual(exactPalletMatches(objects, 'P-DUP').map((item) => item.object_id), ['obj-dup1', 'obj-dup2']);
  assert.deepEqual(exactPalletMatches(objects, 'R-300').map((item) => item.object_id), ['obj-r']);
  assert.deepEqual(exactPalletMatches(objects, ''), []);
  assert.deepEqual(exactPalletMatches(objects, '散件甲'), []);

  assert.deepEqual(filterObjectsByKeyword(objects, 'h-open').length, 6);
  assert.deepEqual(filterObjectsByKeyword(objects, 'p-100').map((item) => item.object_id), ['obj-u1']);
  assert.deepEqual(filterObjectsByKeyword(objects, '甲法兰').map((item) => item.object_id), ['obj-u1']);
  assert.deepEqual(filterObjectsByKeyword(objects, 'dn100').map((item) => item.object_id), ['obj-u1']);
  assert.deepEqual(filterObjectsByKeyword(objects, '辅材').map((item) => item.object_id), ['obj-r']);
  assert.deepEqual(filterObjectsByKeyword(objects, 'dwg-a1').map((item) => item.object_id), ['obj-u1']);
  assert.deepEqual(filterObjectsByKeyword(objects, 'dwg-p').map((item) => item.object_id), ['obj-pool-u', 'obj-pool-r']);
  assert.deepEqual(filterObjectsByKeyword(objects, '散件规格').map((item) => item.object_id), ['obj-pool-u']);
  assert.deepEqual(filterObjectsByKeyword(objects, 'missing-keyword'), []);

  const unregistered = visibleObjectsForTab(objects, 'unregistered', '');
  assert.deepEqual(unregistered.map((item) => item.object_id), ['obj-u1', 'obj-dup1', 'obj-dup2', 'obj-pool-u']);
  assert.deepEqual(
    visibleObjectsForTab(objects, 'registered', 'h-open').map((item) => item.object_id),
    ['obj-r', 'obj-pool-r'],
  );
  assert.deepEqual(
    visibleObjectsForTab(objects, 'unregistered', 'dwg-r1'),
    [],
  );
  const grouped = groupVisibleObjects(unregistered);
  assert.deepEqual(grouped.palletObjects.map((item) => item.object_id), ['obj-u1', 'obj-dup1', 'obj-dup2']);
  assert.deepEqual(grouped.poolObjects.map((item) => item.object_id), ['obj-pool-u']);
});

test('registration validation accepts zero and numeric limits and rejects bad values and locations', () => {
  for (const value of ['0', '0.0000', '3.5', '.5', '1.', '+1', ' 2.50 ']) {
    assert.equal(isValidActualQuantity(value), true, value);
  }
  assert.equal(isValidActualQuantity('99999999999999.9999'), true);
  assert.equal(isValidActualQuantity('00099999999999999.9999'), true);
  for (const value of [
    '', '   ', '-1', '-0.1', 'abc', 'NaN', 'Infinity', '1e3',
    '1.00000', '0.00001', '100000000000000', '100000000000000.0000',
    '99999999999999.99990', '1,000', '1 2', null, undefined,
  ]) {
    assert.equal(isValidActualQuantity(value), false, String(value));
  }

  const good = validateRegistrationForm([
    { actual_quantity: '0' },
    { actual_quantity: '99999999999999.9999' },
  ], '  A-01  ');
  assert.deepEqual(good, { ok: true, errors: [] });
  assert.equal(validateRegistrationForm([
    { actual_quantity: '0' },
  ], 'x'.repeat(255)).ok, true);

  const bad = validateRegistrationForm([
    { actual_quantity: '' },
    { actual_quantity: '1.00000' },
  ], '   ');
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.errors.map((error) => error.field), [
    'actual_storage_location', 'actual_quantity', 'actual_quantity',
  ]);
  assert.equal(bad.errors[0].message, '请填写实际库位');
  assert.match(bad.errors[1].message, /第 1 行请填写实际数量/);
  assert.match(bad.errors[2].message, /第 2 行.*最多 4 位小数/);
  assert.equal(validateRegistrationForm([], 'A-01').errors[0].field, 'lines');
  const long = validateRegistrationForm([{ actual_quantity: '0' }], 'x'.repeat(256));
  assert.equal(long.errors[0].message, '实际库位最多 255 个字符');
});

test('registration payload covers every line and close text carries backend counts', () => {
  const object = decorateCountObject(makeOpenObjects()[0]);
  const payload = buildRegistrationPayload({
    ...object,
    lines: [
      { ...object.lines[0], actual_quantity: ' 3.50 ' },
      { ...object.lines[1], actual_quantity: '＋０' },
    ],
  }, '  A-01  ');
  assert.deepEqual(payload, {
    object_type: 'PALLET_GROUP',
    object_id: 'obj-u1',
    actual_storage_location: 'A-01',
    lines: [
      { line_id: 'line-u1-a', actual_quantity: '3.50' },
      { line_id: 'line-u1-b', actual_quantity: '0' },
    ],
  });
  assert.equal(payload.lines.length, 2);

  const session = decorateCountPayload({
    session: makeDefaultState().sessions.get(OPEN_ID).session,
    objects: [],
  }).session;
  const text = closeConfirmText(session);
  assert.match(text, /未登记托盘 3 托/);
  assert.match(text, /无托盘货池 1 池/);
  assert.match(text, /未登记行 5 行/);
  assert.match(text, /结束后不能再登记/);
  assert.match(text, /确认结束/);
});

test('count errors stay local and readable while summarizing diagnostics', () => {
  const invalid = requestError(422, 'prewarehouse_count_registration_invalid', 'RAW_BACKEND_MESSAGE', {
    diagnostics: [
      { code: 'INVALID_ACTUAL_QUANTITY', message: 'RAW_DIAGNOSTIC' },
      { code: 'MISSING_LINE', message: 'RAW_DIAGNOSTIC_2' },
      { code: 'INVALID_ACTUAL_STORAGE_LOCATION' },
    ],
  });
  const invalidText = describeCountError(invalid);
  assert.match(invalidText, /登记数据未通过校验/);
  assert.match(invalidText, /实际数量/);
  assert.match(invalidText, /有物资行未填写/);
  assert.equal(invalidText.includes('RAW_BACKEND_MESSAGE'), false);
  assert.equal(invalidText.includes('RAW_DIAGNOSTIC'), false);
  assert.equal(describeCountError(requestError(403, 'role_forbidden')), '当前账号没有该仓库的清点权限');
  assert.equal(describeCountError(requestError(404, 'x')), '记录不存在，请刷新清单后重试');
  assert.equal(describeCountError(requestError(409, 'prewarehouse_count_session_closed')), '该送货单清点已结束，不能继续登记或重新打开');
  assert.equal(describeCountError(requestError(409, 'prewarehouse_count_already_registered')), '该对象已登记，不能重复登记');
  assert.equal(describeCountError(requestError(409, 'other_code')), '会话状态已变化，请重新加载当前送货单后重试');
  assert.equal(describeCountError(networkError()), '网络连接失败，请检查网络后重试');
  assert.equal(describeCountError(requestError(503, 'x')), '服务暂时不可用，请稍后重试');
  assert.equal(describeCountError(new Error('secret stack'), '兜底'), '兜底');
  assert.equal(describeCountError({ statusCode: 500, message: 'secret stack' }), '服务暂时不可用，请稍后重试');
  assert.equal(describeCountError({
    statusCode: 422,
    response: { data: { error: 'prewarehouse_count_registration_invalid', diagnostics: [] } },
  }), '登记数据未通过校验，请核对全部实际数量和实际库位后重新提交');
});

test('error classifiers and draft merging are narrow', () => {
  assert.equal(isAlreadyRegisteredError(requestError(409, 'prewarehouse_count_already_registered')), true);
  assert.equal(isSessionClosedError(requestError(409, 'prewarehouse_count_session_closed')), true);
  assert.equal(isCountConflictError(requestError(409, 'x')), true);
  assert.equal(isCountConflictError(requestError(422, 'x')), false);
  assert.deepEqual(exactPalletMatches([], 'P'), []);

  const fresh = decorateCountObject(makeOpenObjects()[0]);
  const draft = {
    ...fresh,
    lines: fresh.lines.map((line, index) => ({
      ...line,
      actual_quantity: index === 0 ? '9.90' : '0',
      error: index === 0 ? 'old error' : '',
    })),
  };
  const merged = mergeDraftIntoObject(fresh, draft);
  assert.deepEqual(merged.lines.map((line) => line.actual_quantity), ['9.90', '0']);
  assert.equal(merged.lines[0].error, 'old error');
  assert.equal(fresh.lines[0].actual_quantity, '');
  const registeredFresh = { ...fresh, registered: true };
  assert.equal(mergeDraftIntoObject(registeredFresh, draft), registeredFresh);
});

test('no warehouse and confirmed-no-permission page states send no business reads', async () => {
  const backend = makeBackend();
  const noWarehouse = setupPage(backend, {
    session: { warehouseId: null, user: { role: 'RECEIVER', allowed_pages: ['inbound'] } },
  });
  assert.equal(noWarehouse.page.data.canUse, false);
  assert.equal(noWarehouse.page.data.accessError, '请先选择仓库');
  await noWarehouse.page.onShow();
  assert.equal(noWarehouse.calls.length, 0);

  for (const user of [
    { role: 'VIEWER', allowed_pages: ['inbound'] },
    { role: 'OUTBOUND', allowed_pages: ['inbound'] },
    { role: 'RECEIVER', allowed_pages: ['dashboard'] },
    null,
  ]) {
    const context = setupPage(backend, {
      session: { warehouseId: 11, user },
    });
    assert.equal(context.page.data.canUse, false);
    await context.page.onShow();
    assert.equal(context.page.data.accessError, '当前账号没有该作业权限');
    assert.equal(context.calls.length, 0);
    assert.equal(context.calls.some(isListGet), false);
  }
});

test('missing allowed_pages asks /auth/me and sends no counting read before confirmation', async () => {
  const auth = deferred();
  const backend = makeBackend();
  const context = setupPage((options) => (
    options.path === '/auth/me' ? auth.promise : backend(options)
  ), {
    session: { warehouseId: 11, user: { role: 'RECEIVER' } },
  });
  assert.equal(context.page.data.permissionLoading, true);
  assert.deepEqual(context.calls.map((options) => options.path), ['/auth/me']);
  await context.page.onShow();
  assert.deepEqual(context.calls.map((options) => options.path), ['/auth/me']);
  assert.equal(context.page.data.canUse, false);
  assert.equal(context.page.data.deliveryNotes.length, 0);

  auth.resolve({ allowed_pages: ['dashboard', 'inbound'] });
  await context.onLoadResult;
  assert.equal(context.savedSessions.length, 1);
  assert.deepEqual(context.savedSessions[0].user.allowed_pages, ['dashboard', 'inbound']);
  assert.equal(context.page.data.canUse, true);
  assert.equal(context.page.data.permissionLoading, false);
  assert.equal(context.page.data.accessError, '');
  assert.equal(context.page.data.deliveryNotes.length, 3);
  assert.equal(context.calls.every((options) => (
    options.path === '/auth/me' || options.path.startsWith('/shipyard/prewarehouse/counting/')
  )), true);
});

test('permission denial and failure expose explicit retry without business reads', async () => {
  const backend = makeBackend();
  const denied = setupPage((options) => (
    options.path === '/auth/me' ? { allowed_pages: ['dashboard'] } : backend(options)
  ), {
    session: { warehouseId: 11, user: { role: 'RECEIVER' } },
  });
  await denied.onLoadResult;
  assert.equal(denied.page.data.canUse, false);
  assert.equal(denied.page.data.accessError, '当前账号没有该作业权限');
  assert.equal(denied.page.data.permissionRetryable, false);
  assert.equal(denied.calls.every((options) => options.path === '/auth/me'), true);

  let phase = 'network';
  const retrying = setupPage((options) => {
    if (options.path !== '/auth/me') return backend(options);
    if (phase === 'network') throw networkError();
    if (phase === '403') throw requestError(403, 'forbidden');
    return { allowed_pages: ['dashboard', 'inbound'] };
  }, {
    session: { warehouseId: 11, user: { role: 'RECEIVER' } },
  });
  await retrying.onLoadResult;
  assert.equal(retrying.page.data.accessError, '无法确认当前账号的作业权限，请重试');
  assert.equal(retrying.page.data.permissionRetryable, true);
  assert.equal(retrying.page.data.deliveryNotes.length, 0);
  assert.equal(retrying.calls.every((options) => options.path === '/auth/me'), true);

  phase = '403';
  await retrying.page.onRetryPermission();
  assert.equal(retrying.page.data.accessError, '当前账号没有该作业权限');
  assert.equal(retrying.page.data.permissionRetryable, true);
  assert.equal(retrying.page.data.canUse, false);
  assert.equal(retrying.calls.every((options) => options.path === '/auth/me'), true);

  phase = 'ok';
  await retrying.page.onRetryPermission();
  assert.equal(retrying.page.data.canUse, true);
  assert.equal(retrying.page.data.accessError, '');
  assert.equal(retrying.page.data.permissionLoading, false);
  assert.equal(retrying.page.data.deliveryNotes.length, 3);
  assert.equal(retrying.calls.some(isListGet), true);
});

test('list loading, empty and error states are distinct and error can retry', async () => {
  const first = deferred();
  let attempt = 0;
  const handler = (options) => {
    if (!isListGet(options)) throw new Error('unexpected call');
    attempt += 1;
    if (attempt === 1) return first.promise;
    if (attempt === 2) throw networkError();
    return { warehouse_id: 11, delivery_notes: [], total: 0 };
  };
  const context = setupPage(handler);
  const pending = context.page.onShow();
  assert.equal(context.page.data.listLoading, true);
  assert.equal(context.page.data.deliveryNotes.length, 0);
  first.resolve({ warehouse_id: 11, delivery_notes: [], total: 0 });
  await pending;
  assert.equal(context.page.data.listLoading, false);
  assert.deepEqual(context.page.data.deliveryNotes, []);
  assert.equal(context.page.data.listError, '');

  const failed = setupPage(handler);
  await failed.page.onShow();
  assert.equal(failed.page.data.listLoading, false);
  assert.equal(failed.page.data.deliveryNotes.length, 0);
  assert.equal(failed.page.data.listError, '网络连接失败，请检查网络后重试');
  await failed.page.onRetryList();
  assert.equal(failed.page.data.listError, '');
  assert.equal(failed.page.data.listLoading, false);
  assert.equal(failed.page.data.listTotal, 0);
  assert.equal(attempt, 3);
});

test('initial list uses only delivery-notes and shows stable backend note fields', async () => {
  const backend = makeBackend();
  const context = await loadList(backend);
  assert.equal(context.calls.length, 1);
  assert.equal(isListGet(context.calls[0]), true);
  assert.equal(
    context.calls[0].path,
    '/shipyard/prewarehouse/counting/delivery-notes?warehouse_id=11',
  );
  assert.equal(context.page.data.listLoading, false);
  assert.equal(context.page.data.listError, '');
  assert.equal(context.page.data.listTotal, 3);
  const notes = context.page.data.deliveryNotes;
  assert.deepEqual(notes.map((note) => note.delivery_note_no), ['DN-NEW', 'DN-OPEN', 'DN-CLOSED']);
  assert.deepEqual(notes.map((note) => note.status_label), ['未开始', '登记中', '已结束']);
  assert.equal(notes[0].ship_nos_text, 'H-NEW、H-NEW-2');
  assert.equal(notes[1].pallet_unregistered, 3);
  assert.equal(notes[1].pool_unregistered, 1);
  assert.equal(notes[1].line_registered, 3);
  assert.equal(notes[1].line_total, 8);
  assert.equal(notes[2].closed_by_text, 'receiver-b');
});

test('NOT_STARTED opens with POST sessions and a second tap is locked out', async () => {
  const backend = makeBackend();
  const gate = deferred();
  let opens = 0;
  const context = await loadList(async (options) => {
    if (options.path === SESSIONS_PATH && options.method === 'POST') {
      opens += 1;
      await gate.promise;
    }
    return backend(options);
  });
  const first = context.page.onDeliveryNoteTap(eventFor({ note: 'DN-NEW' }));
  assert.equal(context.page.data.opening, true);
  assert.equal(context.page.data.openingDeliveryNoteNo, 'DN-NEW');
  const second = context.page.onDeliveryNoteTap(eventFor({ note: 'DN-NEW' }));
  await second;
  assert.equal(opens, 1);
  assert.equal(context.page.data.opening, true);
  gate.resolve();
  await first;
  assert.equal(context.page.data.opening, false);
  assert.equal(context.page.data.activeDeliveryNoteNo, 'DN-NEW');
  assert.equal(context.page.data.activeSessionId, NEW_ID);
  assert.equal(context.page.data.activeTab, 'unregistered');
  assert.equal(context.page.data.keyword, '');
  assert.equal(context.page.data.countSession.is_open, true);
  assert.equal(context.page.data.countSession.pallet_total, 2);
  assert.equal(context.page.data.countSession.pool_total, 1);
  assert.equal(context.page.data.objects.length, 3);
  assert.equal(opens, 1, 'second tap was a no-op and did not reach POST');

  const post = context.calls.find((options) => options.path === SESSIONS_PATH && options.method === 'POST');
  assert.deepEqual(post.data, { warehouse_id: 11, delivery_note_no: 'DN-NEW' });
  assert.equal(context.calls.filter((options) => options.path === SESSIONS_PATH).length, 1);
  assert.equal(context.calls.some((options) => options.path.includes('receipts')), false);
});

test('OPEN and CLOSED cards load GET session details without POST and restore tabs', async () => {
  const backend = makeBackend();
  const context = await loadList(backend);
  await openNote(context, 'DN-OPEN');
  assert.equal(context.calls.filter((options) => options.path === SESSIONS_PATH).length, 0);
  assert.equal(context.calls.filter(isSessionGet).length, 1);
  assert.equal(context.calls.at(-1).path, buildSessionPath(OPEN_ID));
  assert.equal(context.page.data.activeTab, 'unregistered');
  assert.equal(context.page.data.countSession.is_open, true);

  const back = await context.page.onBackToList();
  assert.equal(back, undefined);
  assert.equal(context.page.data.activeSessionId, '');
  assert.equal(context.page.data.countSession, null);
  assert.equal(context.calls.filter(isListGet).length, 2);

  await openNote(context, 'DN-CLOSED');
  assert.equal(context.page.data.activeSessionId, CLOSED_ID);
  assert.equal(context.page.data.countSession.is_open, false);
  assert.equal(context.page.data.countSession.is_closed, true);
  assert.equal(context.page.data.countSession.closed_by_text, 'receiver-b');
  assert.equal(context.page.data.activeTab, 'unregistered');
  assert.equal(context.calls.filter((options) => options.path === SESSIONS_PATH).length, 0);
});

test('open 409 reloads the list to correct the note and retry then reads the readonly detail', async () => {
  const backend = makeBackend();
  let listCalls = 0;
  const context = await loadList(async (options) => {
    if (isListGet(options)) {
      listCalls += 1;
      if (listCalls === 2) {
        const note = backend.state.notes.find((item) => item.delivery_note_no === 'DN-NEW');
        note.status = 'CLOSED';
        note.session_id = CLOSED_ID;
        note.closed_by = 'receiver-b';
        note.closed_at = '2026-12-25T03:00:00Z';
      }
      return backend(options);
    }
    if (options.path === SESSIONS_PATH && options.method === 'POST') {
      throw requestError(409, 'prewarehouse_count_session_closed', 'RAW');
    }
    return backend(options);
  });
  await openNote(context, 'DN-NEW');
  assert.equal(context.page.data.opening, false);
  assert.equal(context.page.data.activeSessionId, '');
  assert.equal(context.page.data.openError, '该送货单清点已结束，不能继续登记或重新打开');
  assert.equal(context.page.data.openRetryNoteNo, 'DN-NEW');
  assert.equal(listCalls, 2);
  assert.equal(context.page.data.listError, '');
  assert.equal(
    context.page.data.deliveryNotes.find((note) => note.delivery_note_no === 'DN-NEW').status_label,
    '已结束',
  );

  await context.page.onRetryOpen();
  assert.equal(context.page.data.openError, '');
  assert.equal(context.page.data.activeSessionId, CLOSED_ID);
  assert.equal(context.page.data.countSession.is_closed, true);
  assert.equal(context.calls.filter((options) => options.path === SESSIONS_PATH).length, 1);
});

test('open failures show local errors and remain retryable for 403 and network', async () => {
  const backend = makeBackend();
  let fail = true;
  const context = await loadList(async (options) => {
    if (options.path === SESSIONS_PATH && options.method === 'POST' && fail) {
      throw requestError(403, 'role_forbidden', 'RAW_STACK');
    }
    return backend(options);
  });
  await openNote(context, 'DN-NEW');
  assert.equal(context.page.data.openError, '当前账号没有该仓库的清点权限');
  assert.equal(context.page.data.openError.includes('RAW_STACK'), false);
  assert.equal(context.page.data.activeSessionId, '');
  assert.equal(context.page.data.deliveryNotes.length, 3);

  fail = false;
  await context.page.onRetryOpen();
  assert.equal(context.page.data.openError, '');
  assert.equal(context.page.data.activeSessionId, NEW_ID);

  const back = await context.page.onBackToList();
  assert.equal(back, undefined);
  let network = true;
  const backend2 = makeBackend();
  const context2 = await loadList(async (options) => {
    if (options.path === SESSIONS_PATH && options.method === 'POST' && network) {
      throw networkError();
    }
    return backend2(options);
  });
  await openNote(context2, 'DN-NEW');
  assert.equal(context2.page.data.openError, '网络连接失败，请检查网络后重试');
  assert.equal(context2.page.data.opening, false);
  assert.equal(context2.page.data.deliveryNotes.length, 3);
  network = false;
  await context2.page.onRetryOpen();
  assert.equal(context2.page.data.activeSessionId, NEW_ID);
});

test('workbench defaults to unregistered using backend counts and tabs keep the keyword', async () => {
  const backend = makeBackend();
  const context = await loadList(async (options) => {
    const data = await backend(options);
    if (isSessionGet(options)) {
      data.session.pallet_unregistered = 99;
    }
    return data;
  });
  await openNote(context, 'DN-OPEN');
  const { page } = context;
  assert.equal(page.data.activeTab, 'unregistered');
  assert.equal(page.data.countSession.unregistered_total, 100);
  assert.equal(page.data.visibleObjects.length, 4);
  assert.deepEqual(
    page.data.visibleObjects.map((object) => object.object_id),
    ['obj-u1', 'obj-dup1', 'obj-dup2', 'obj-pool-u'],
  );
  assert.deepEqual(page.data.displayGroups.map((group) => group.title), ['托盘对象', '无托盘货']);
  assert.equal(page.data.displayGroups[0].items.length, 3);
  assert.equal(page.data.displayGroups[1].items.length, 1);

  page.onKeywordInput(eventFor({}, { value: 'h-open' }));
  assert.equal(page.data.visibleObjects.length, 4);
  page.onTabTap(eventFor({ tab: 'registered' }));
  assert.equal(page.data.activeTab, 'registered');
  assert.equal(page.data.keyword, 'h-open');
  assert.deepEqual(
    page.data.visibleObjects.map((object) => object.object_id),
    ['obj-r', 'obj-pool-r'],
  );
  page.onTabTap(eventFor({ tab: 'unregistered' }));
  assert.equal(page.data.keyword, 'h-open');
  assert.equal(page.data.visibleObjects.length, 4);
  page.onClearKeyword();
  assert.equal(page.data.keyword, '');
  assert.equal(page.data.visibleObjects.length, 4);
});

test('pallet confirmation routes unique, registered, duplicate and missing values correctly', async () => {
  const backend = makeBackend();
  const context = await loadList(backend);
  await openNote(context);
  const { page } = context;
  const callsBefore = context.calls.length;

  page.onKeywordInput(eventFor({}, { value: '  P-100  ' }));
  page.onConfirmObjectSearch();
  assert.equal(page.data.keyword, 'P-100');
  assert.equal(page.data.activeTab, 'unregistered');
  assert.equal(page.data.selectedObjectKey, 'PALLET_GROUP:obj-u1');
  assert.equal(page.data.selectedObject.registered, false);
  assert.deepEqual(page.data.selectedObject.lines.map((line) => line.actual_quantity), ['', '']);
  assert.equal(page.data.formLocation, '');
  assert.equal(context.calls.length, callsBefore);

  page.onKeywordInput(eventFor({}, { value: ' R-300 ' }));
  page.onConfirmObjectSearch();
  assert.equal(page.data.keyword, 'R-300');
  assert.equal(page.data.activeTab, 'registered');
  assert.equal(page.data.selectedObjectKey, 'PALLET_GROUP:obj-r');
  assert.equal(page.data.selectedObject.registered, true);
  assert.deepEqual(
    page.data.selectedObject.lines.map((line) => line.actual_quantity_text),
    ['3.5', '0'],
  );
  assert.equal(page.data.selectedObject.registration.actual_storage_location_text, '库位甲');
  assert.equal(context.calls.length, callsBefore);

  page.onTabTap(eventFor({ tab: 'unregistered' }));
  page.onKeywordInput(eventFor({}, { value: ' P-DUP ' }));
  page.onConfirmObjectSearch();
  assert.equal(page.data.selectedObject, null);
  assert.equal(page.data.keyword, 'P-DUP');
  assert.deepEqual(
    page.data.visibleObjects.map((object) => object.object_id),
    ['obj-dup1', 'obj-dup2'],
  );
  assert.equal(page.data.activeTab, 'unregistered');

  page.onKeywordInput(eventFor({}, { value: ' P-NOPE ' }));
  page.onConfirmObjectSearch();
  assert.equal(page.data.selectedObject, null);
  assert.equal(page.data.keyword, 'P-NOPE');
  assert.equal(page.data.visibleObjects.length, 0);
  assert.equal(context.calls.length, callsBefore);
});

test('keyword filtering is case-insensitive across ship, pallet, object and line fields', async () => {
  const backend = makeBackend();
  const context = await loadList(backend);
  await openNote(context);
  const { page } = context;
  const cases = [
    ['h-open', 4],
    ['p-100', 1],
    ['甲法兰', 1],
    ['dn100', 1],
    ['dwg-a1', 1],
    ['散件规格', 1],
    ['dwg-p', 1],
    ['nothing-here', 0],
  ];
  for (const [query, count] of cases) {
    page.onKeywordInput(eventFor({}, { value: query }));
    assert.equal(page.data.visibleObjects.length, count, query);
  }
  page.onTabTap(eventFor({ tab: 'registered' }));
  page.onKeywordInput(eventFor({}, { value: '辅材' }));
  assert.deepEqual(page.data.visibleObjects.map((object) => object.object_id), ['obj-r']);
  page.onKeywordInput(eventFor({}, { value: 'dwg-pr' }));
  assert.deepEqual(page.data.visibleObjects.map((object) => object.object_id), ['obj-pool-r']);
});

test('pools have no pallet shortcut and require an extra card tap; closed objects stay readonly', async () => {
  const backend = makeBackend();
  const list = await loadList(backend);
  await openNote(list);
  let { page } = list;
  page.onKeywordInput(eventFor({}, { value: '散件甲' }));
  page.onConfirmObjectSearch();
  assert.equal(page.data.selectedObjectKey, '');
  assert.deepEqual(page.data.visibleObjects.map((object) => object.object_id), ['obj-pool-u']);
  page.onObjectTap(eventFor({ key: 'POOL:obj-pool-u' }));
  assert.equal(page.data.selectedObjectKey, 'POOL:obj-pool-u');
  assert.equal(page.data.activeTab, 'unregistered');
  assert.deepEqual(page.data.selectedObject.lines.map((line) => line.actual_quantity), ['']);
  assert.equal(page.data.countSession.is_open, true);

  await page.onBackToList();
  await openNote(list, 'DN-CLOSED');
  page = list.page;
  page.onKeywordInput(eventFor({}, { value: ' P-100 ' }));
  page.onConfirmObjectSearch();
  assert.equal(page.data.selectedObjectKey, 'PALLET_GROUP:obj-u1');
  assert.equal(page.data.countSession.is_closed, true);
  assert.equal(page.data.selectedObject.registered, false);
  const callsBefore = list.calls.length;
  page.onLineQuantityInput(eventFor({ index: 0 }, { value: '8' }));
  page.onFormLocationInput(eventFor({}, { value: '库位甲' }));
  await page.submitRegistration();
  await page.onCloseSession();
  assert.equal(page.data.selectedObject.lines[0].actual_quantity, '');
  assert.equal(page.data.formLocation, '');
  assert.equal(list.calls.length, callsBefore);
  assert.equal(list.modalCalls.length, 0);
});

test('card selection opens a blank form, card selection is read-only when registered, and cancel posts nothing', async () => {
  const backend = makeBackend();
  const context = await loadList(backend);
  await openNote(context);
  const { page } = context;
  const callsBefore = context.calls.length;
  page.onObjectTap(eventFor({ key: 'PALLET_GROUP:obj-u1' }));
  assert.equal(page.data.selectedObjectKey, 'PALLET_GROUP:obj-u1');
  assert.deepEqual(page.data.selectedObject.lines.map((line) => line.actual_quantity), ['', '']);
  assert.equal(page.data.selectedObject.lines[0].listed_quantity_text, '4');
  assert.equal(page.data.selectedObject.lines[0].drawing_no_text, 'DWG-A1');
  fillDraft(context, { first: '7', second: '8', location: 'A-01' });
  page.onCancelSelection();
  assert.equal(page.data.selectedObject, null);
  assert.equal(page.data.selectedObjectKey, '');
  assert.equal(page.data.formLocation, '');
  assert.equal(page.data.formError, '');
  assert.equal(context.calls.length, callsBefore);
  page.onObjectTap(eventFor({ key: 'PALLET_GROUP:obj-r' }));
  page.onLineQuantityInput(eventFor({ index: 0 }, { value: '999' }));
  page.onFormLocationInput(eventFor({}, { value: '修改' }));
  await page.submitRegistration();
  assert.equal(page.data.selectedObjectKey, 'PALLET_GROUP:obj-r');
  assert.deepEqual(page.data.selectedObject.lines.map((line) => line.actual_quantity_text), ['3.5', '0']);
  assert.equal(context.calls.length, callsBefore);
});

test('validation marks missing and invalid values locally and sends no POST', async () => {
  const backend = makeBackend();
  const context = await loadList(backend);
  await openNote(context);
  await selectUnregisteredForm(context);
  const callsBefore = context.calls.length;
  await context.page.submitRegistration();
  const page = context.page;
  assert.equal(context.calls.length, callsBefore);
  assert.equal(page.data.locationError, '请填写实际库位');
  assert.equal(page.data.formError, '请修正表单中标出的问题');
  assert.deepEqual(page.data.selectedObject.lines.map((line) => line.error), [
    '第 1 行请填写实际数量',
    '第 2 行请填写实际数量',
  ]);
  assert.equal(page.data.submitting, false);

  page.onLineQuantityInput(eventFor({ index: 0 }, { value: '1.00000' }));
  page.onLineQuantityInput(eventFor({ index: 1 }, { value: '0' }));
  page.onFormLocationInput(eventFor({}, { value: 'X'.repeat(256) }));
  await page.submitRegistration();
  assert.equal(context.calls.length, callsBefore);
  assert.equal(page.data.locationError, '实际库位最多 255 个字符');
  assert.match(page.data.selectedObject.lines[0].error, /第 1 行实际数量须为不超过/);
  assert.equal(page.data.selectedObject.lines[1].error, '');
  assert.equal(page.data.selectedObject.lines[0].actual_quantity, '1.00000');
  assert.equal(page.data.selectedObject.lines[1].actual_quantity, '0');
  assert.equal(page.data.formLocation, 'X'.repeat(256));
});

test('successful registration covers all lines, locks duplicate submits and uses returned counts', async () => {
  const backend = makeBackend();
  const gate = deferred();
  let registrationCalls = 0;
  const context = await loadList(async (options) => {
    if (isRegistrationCall(options)) {
      registrationCalls += 1;
      await gate.promise;
    }
    return backend(options);
  });
  await openNote(context);
  await selectUnregisteredForm(context);
  fillDraft(context);
  const first = context.page.submitRegistration();
  assert.equal(context.page.data.submitting, true);
  const second = context.page.submitRegistration();
  await second;
  assert.equal(registrationCalls, 1);
  assert.equal(context.page.data.selectedObject.registered, false);
  assert.equal(context.page.data.formLocation, ' A-01 ');

  gate.resolve();
  await first;
  const page = context.page;
  assert.equal(page.data.submitting, false);
  assert.equal(page.data.activeTab, 'unregistered');
  assert.equal(page.data.keyword, '');
  assert.equal(page.data.keywordFocus, true);
  assert.equal(page.data.selectedObjectKey, '');
  assert.equal(page.data.selectedObject, null);
  assert.equal(page.data.formLocation, '');
  assert.equal(page.data.formError, '');
  assert.equal(page.data.submitError, '');
  assert.equal(page.data.sessionStale, false);
  assert.equal(page.data.countSession.pallet_registered, 2);
  assert.equal(page.data.countSession.pallet_unregistered, 2);
  assert.equal(page.data.countSession.line_registered, 5);
  assert.equal(page.data.countSession.line_unregistered, 3);
  assert.equal(page.data.objects.find((object) => object.object_id === 'obj-u1').registered, true);
  assert.equal(page.data.visibleObjects.some((object) => object.object_id === 'obj-u1'), false);
  assert.equal(registrationCalls, 1);

  const post = context.calls.find(isRegistrationCall);
  assert.equal(post.path, buildRegistrationPath(OPEN_ID));
  assert.deepEqual(post.data, {
    object_type: 'PALLET_GROUP',
    object_id: 'obj-u1',
    actual_storage_location: 'A-01',
    lines: [
      { line_id: 'line-u1-a', actual_quantity: '3.50' },
      { line_id: 'line-u1-b', actual_quantity: '0.0000' },
    ],
  });
});

test('422 and network failures preserve the selected draft with local messages and no resync', async () => {
  const backend = makeBackend();
  let attempt = 0;
  const context = await loadList(async (options) => {
    if (isRegistrationCall(options)) {
      attempt += 1;
      if (attempt === 1) {
        throw requestError(422, 'prewarehouse_count_registration_invalid', 'RAW_STACK', {
          diagnostics: [{ code: 'INVALID_ACTUAL_QUANTITY', message: 'RAW_DETAIL' }],
        });
      }
      if (attempt === 2) throw networkError();
    }
    return backend(options);
  });
  await openNote(context);
  await selectUnregisteredForm(context);
  fillDraft(context);
  const callsBefore = context.calls.length;
  await context.page.submitRegistration();
  assert.equal(context.page.data.submitting, false);
  assert.equal(context.page.data.submitError, '登记数据未通过校验：实际数量须为不超过上限的非负数，最多 4 位小数');
  assert.equal(context.page.data.submitError.includes('RAW_STACK'), false);
  assert.equal(context.page.data.submitError.includes('RAW_DETAIL'), false);
  assert.equal(context.page.data.selectedObjectKey, 'PALLET_GROUP:obj-u1');
  assert.deepEqual(context.page.data.selectedObject.lines.map((line) => line.actual_quantity), ['3.50', '0.0000']);
  assert.equal(context.page.data.formLocation, ' A-01 ');
  assert.equal(context.page.data.sessionStale, false);
  assert.equal(context.calls.length, callsBefore + 1);
  assert.equal(context.calls.slice(callsBefore).some(isSessionGet), false);

  await context.page.submitRegistration();
  assert.equal(context.page.data.submitError, '网络连接失败，请检查网络后重试');
  assert.equal(context.page.data.selectedObjectKey, 'PALLET_GROUP:obj-u1');
  assert.deepEqual(context.page.data.selectedObject.lines.map((line) => line.actual_quantity), ['3.50', '0.0000']);
  assert.equal(context.page.data.formLocation, ' A-01 ');
  assert.equal(context.page.data.sessionStale, false);
  assert.equal(context.page.data.submitting, false);
  assert.equal(context.calls.slice(callsBefore).some(isSessionGet), false);
});

test('409 already_registered resyncs to the readonly registered state and blocks blind retry', async () => {
  const backend = makeBackend();
  let first = true;
  const context = await loadList(async (options) => {
    if (isRegistrationCall(options) && first) {
      first = false;
      await backend(options);
      throw requestError(409, 'prewarehouse_count_already_registered', 'RAW');
    }
    return backend(options);
  });
  await openNote(context);
  await selectUnregisteredForm(context);
  fillDraft(context);
  const callsBefore = context.calls.length;
  await context.page.submitRegistration();
  const page = context.page;
  assert.equal(page.data.submitting, false);
  assert.equal(page.data.submitError, '该对象已登记，不能重复登记');
  assert.equal(page.data.sessionStale, false);
  assert.equal(page.data.activeTab, 'registered');
  assert.equal(page.data.selectedObjectKey, 'PALLET_GROUP:obj-u1');
  assert.equal(page.data.selectedObject.registered, true);
  assert.equal(page.data.selectedObject.registration.actual_storage_location_text, 'A-01');
  assert.deepEqual(page.data.selectedObject.lines.map((line) => line.actual_quantity_text), ['3.5', '0']);
  assert.equal(page.data.formLocation, ' A-01 ');
  assert.equal(page.data.countSession.registered_total, 3);
  assert.equal(page.data.countSession.unregistered_total, 3);
  assert.equal(context.calls.slice(callsBefore).some(isSessionGet), true);
  const postsAfterConflict = context.calls.filter(isRegistrationCall).length;
  await page.submitRegistration();
  assert.equal(context.calls.filter(isRegistrationCall).length, postsAfterConflict);
  assert.equal(context.calls.filter(isRegistrationCall).length, 1);
});

test('409 session_closed resyncs read-only state and disables further registration and close', async () => {
  const backend = makeBackend();
  let first = true;
  const context = await loadList(async (options) => {
    if (isRegistrationCall(options) && first) {
      first = false;
      const item = backend.state.sessions.get(OPEN_ID);
      item.session.status = 'CLOSED';
      item.session.closed_by = 'other-user';
      item.session.closed_at = '2026-12-25T06:30:00Z';
      throw requestError(409, 'prewarehouse_count_session_closed', 'RAW');
    }
    return backend(options);
  });
  await openNote(context);
  await selectUnregisteredForm(context);
  fillDraft(context);
  await context.page.submitRegistration();
  const page = context.page;
  assert.equal(page.data.submitError, '该送货单清点已结束，不能继续登记或重新打开');
  assert.equal(page.data.sessionStale, false);
  assert.equal(page.data.countSession.is_open, false);
  assert.equal(page.data.countSession.is_closed, true);
  assert.equal(page.data.countSession.closed_by_text, 'other-user');
  assert.equal(page.data.selectedObjectKey, 'PALLET_GROUP:obj-u1');
  assert.equal(page.data.selectedObject.registered, false);
  assert.equal(page.data.formLocation, ' A-01 ');
  assert.deepEqual(
    page.data.selectedObject.lines.map((line) => line.actual_quantity),
    ['3.50', '0.0000'],
  );
  assert.deepEqual(
    page.data.selectedObject.lines.map((line) => line.actual_quantity_text),
    ['—', '—'],
  );
  const callsBefore = context.calls.length;
  const modalBefore = context.modalCalls.length;
  await page.submitRegistration();
  await page.onCloseSession();
  assert.equal(context.calls.length, callsBefore);
  assert.equal(context.modalCalls.length, modalBefore);
});

test('conflict refresh failure keeps stale state and blocks retry until an explicit session reload succeeds', async () => {
  const backend = makeBackend();
  let first = true;
  let failGet = false;
  const context = await loadList(async (options) => {
    if (isRegistrationCall(options) && first) {
      first = false;
      await backend(options);
      failGet = true;
      throw requestError(409, 'prewarehouse_count_already_registered', 'RAW');
    }
    if (isSessionGet(options) && failGet) throw networkError();
    return backend(options);
  });
  await openNote(context);
  await selectUnregisteredForm(context);
  fillDraft(context);
  await context.page.submitRegistration();
  const page = context.page;
  assert.equal(page.data.sessionStale, true);
  assert.equal(page.data.sessionError, '网络连接失败，请检查网络后重试');
  assert.equal(page.data.submitting, false);
  assert.equal(page.data.submitError, '该对象已登记，不能重复登记');
  assert.equal(page.data.activeTab, 'unregistered');
  assert.equal(page.data.selectedObject.registered, false);
  const registrationPosts = context.calls.filter(isRegistrationCall).length;
  await page.submitRegistration();
  assert.equal(context.calls.filter(isRegistrationCall).length, registrationPosts);
  assert.equal(context.calls.filter(isRegistrationCall).length, 1);

  failGet = false;
  await page.onRetrySession();
  assert.equal(page.data.sessionStale, false);
  assert.equal(page.data.sessionError, '');
  assert.equal(page.data.activeTab, 'registered');
  assert.equal(page.data.selectedObject.registered, true);
  assert.equal(page.data.selectedObject.lines[0].actual_quantity_text, '3.5');
  assert.equal(page.data.countSession.registered_total, 3);
});

test('pull-down refresh reloads the current session, preserves a draft, then reflects external registration', async () => {
  const backend = makeBackend();
  const context = await loadList(backend);
  await openNote(context);
  await selectUnregisteredForm(context);
  fillDraft(context);
  const draftSnapshot = JSON.parse(JSON.stringify(context.page.data.selectedObject.lines));
  const stopBefore = context.stopPullDownCount();
  await context.page.onPullDownRefresh();
  assert.equal(context.stopPullDownCount(), stopBefore + 1);
  assert.equal(context.page.data.keyword, 'P-100');
  assert.equal(context.page.data.formLocation, ' A-01 ');
  assert.deepEqual(context.page.data.selectedObject.lines, draftSnapshot);
  assert.equal(context.page.data.selectedObjectKey, 'PALLET_GROUP:obj-u1');

  const session = backend.state.sessions.get(OPEN_ID);
  await backend({
    path: buildRegistrationPath(OPEN_ID),
    method: 'POST',
    data: {
      object_type: 'PALLET_GROUP',
      object_id: 'obj-u1',
      actual_storage_location: '库位丙',
      lines: session.objects.find((object) => object.object_id === 'obj-u1').lines.map((line) => ({
        line_id: line.line_id,
        actual_quantity: '1',
      })),
    },
  });
  await context.page.onPullDownRefresh();
  const page = context.page;
  assert.equal(page.data.activeTab, 'registered');
  assert.equal(page.data.selectedObject.registered, true);
  assert.equal(page.data.selectedObject.registration.actual_storage_location_text, '库位丙');
  assert.deepEqual(page.data.selectedObject.lines.map((line) => line.actual_quantity_text), ['1', '1']);
  assert.equal(page.data.formLocation, ' A-01 ');
  assert.equal(page.data.keyword, 'P-100');
  assert.equal(page.data.countSession.registered_total, 3);
});

test('a late refresh response cannot overwrite a newer registration or close result', async () => {
  const registrationBackend = makeBackend();
  const registrationGate = deferred();
  let slowRegistrationGet = false;
  const registrationContext = await loadList(async (options) => {
    if (isSessionGet(options) && slowRegistrationGet) {
      slowRegistrationGet = false;
      return registrationGate.promise;
    }
    return registrationBackend(options);
  });
  await openNote(registrationContext);
  slowRegistrationGet = true;
  await selectUnregisteredForm(registrationContext);
  fillDraft(registrationContext);
  const staleRegistrationPayload = clone({
    session: registrationBackend.state.sessions.get(OPEN_ID).session,
    objects: registrationBackend.state.sessions.get(OPEN_ID).objects,
  });
  const pendingRegistrationRefresh = registrationContext.page.onPullDownRefresh();
  assert.equal(registrationContext.page.data.sessionRefreshing, true);
  await registrationContext.page.submitRegistration();
  assert.equal(registrationContext.page.data.countSession.registered_total, 3);
  registrationGate.resolve(staleRegistrationPayload);
  await pendingRegistrationRefresh;
  assert.equal(registrationContext.page.data.countSession.registered_total, 3);
  assert.equal(registrationContext.page.data.objects.find((object) => object.object_id === 'obj-u1').registered, true);
  assert.equal(registrationContext.page.data.selectedObject, null);
  assert.equal(registrationContext.page.data.submitError, '');

  const closeBackend = makeBackend();
  const closeGate = deferred();
  let slowCloseGet = false;
  const closeContext = await loadList(async (options) => {
    if (isSessionGet(options) && slowCloseGet) {
      slowCloseGet = false;
      return closeGate.promise;
    }
    return closeBackend(options);
  });
  await openNote(closeContext);
  slowCloseGet = true;
  const staleClosePayload = clone({
    session: closeBackend.state.sessions.get(OPEN_ID).session,
    objects: closeBackend.state.sessions.get(OPEN_ID).objects,
  });
  const pendingCloseRefresh = closeContext.page.onPullDownRefresh();
  assert.equal(closeContext.page.data.sessionRefreshing, true);
  closeContext.setModalResponder({ confirm: true });
  await closeContext.page.onCloseSession();
  assert.equal(closeContext.page.data.countSession.is_closed, true);
  closeGate.resolve(staleClosePayload);
  await pendingCloseRefresh;
  assert.equal(closeContext.page.data.countSession.is_closed, true);
  assert.equal(closeContext.page.data.countSession.is_open, false);
  assert.equal(closeContext.page.data.objects.length, 6);
});

test('reference list pull-down reloads the list and always stops the indicator', async () => {
  const backend = makeBackend();
  const context = await loadList(backend);
  const before = context.calls.filter(isListGet).length;
  await context.page.onPullDownRefresh();
  assert.equal(context.calls.filter(isListGet).length, before + 1);
  assert.equal(context.stopPullDownCount(), 1);
  assert.equal(context.page.data.deliveryNotes.length, 3);
  await openNote(context);
  const activeCalls = context.calls.length;
  await context.page.onPullDownRefresh();
  assert.equal(context.calls.slice(activeCalls).filter(isSessionGet).length, 1);
  assert.equal(context.stopPullDownCount(), 2);
});

test('returning to the list refreshes it and the next onShow reloads the active session', async () => {
  const backend = makeBackend();
  const context = await loadList(backend);
  await openNote(context);
  const { page } = context;
  page.onKeywordInput(eventFor({}, { value: 'P-100' }));
  page.onConfirmObjectSearch();
  fillDraft(context, { first: '5', second: '0', location: 'A-01' });
  const callsBeforeShow = context.calls.length;
  await page.onShow();
  assert.equal(context.calls.slice(callsBeforeShow).filter(isSessionGet).length, 1);
  assert.equal(page.data.selectedObjectKey, 'PALLET_GROUP:obj-u1');
  assert.deepEqual(page.data.selectedObject.lines.map((line) => line.actual_quantity), ['5', '0']);
  assert.equal(page.data.formLocation, 'A-01');

  const listBefore = context.calls.filter(isListGet).length;
  await page.onBackToList();
  assert.equal(context.calls.filter(isListGet).length, listBefore + 1);
  assert.equal(page.data.activeSessionId, '');
  assert.equal(page.data.countSession, null);
  assert.equal(page.data.selectedObject, null);
  assert.equal(page.data.keyword, '');
  assert.equal(page.data.formLocation, '');
  assert.equal(page.data.deliveryNotes.length, 3);
});

test('close confirmation carries backend counts, cancel posts nothing, confirm closes read-only', async () => {
  const backend = makeBackend();
  const context = await loadList(backend);
  await openNote(context);
  const { page } = context;
  context.setModalResponder({ confirm: false });
  await page.onCloseSession();
  assert.equal(context.modalCalls.length, 1);
  const content = context.modalCalls[0].content;
  assert.match(content, /未登记托盘 3 托/);
  assert.match(content, /无托盘货池 1 池/);
  assert.match(content, /未登记行 5 行/);
  assert.match(content, /结束后不能再登记/);
  assert.equal(context.calls.filter(isCloseCall).length, 0);
  assert.equal(page.isWriteBusy(), false);
  assert.equal(page.data.closePromptOpen, false);
  assert.equal(page.data.closing, false);
  assert.equal(page.data.countSession.is_open, true);

  context.setModalResponder({ confirm: true });
  await page.onCloseSession();
  assert.equal(context.modalCalls.length, 2);
  assert.equal(context.calls.filter(isCloseCall).length, 1);
  const post = context.calls.find(isCloseCall);
  assert.equal(post.path, buildCloseSessionPath(OPEN_ID));
  assert.equal(post.data, undefined);
  assert.equal(page.data.closing, false);
  assert.equal(page.data.closePromptOpen, false);
  assert.equal(page.data.countSession.is_open, false);
  assert.equal(page.data.countSession.is_closed, true);
  assert.equal(page.data.countSession.closed_by_text, 'tester');
  assert.equal(page.data.countSession.closed_at_text, '12-25 15:00');
  assert.equal(page.data.countSession.unregistered_total, 4);
  assert.equal(page.data.objects.length, 6);
  assert.equal(page.data.selectedObject, null);
  assert.equal(page.data.submitError, '');
  assert.equal(page.data.deliveryNotes.find((note) => note.delivery_note_no === 'DN-OPEN').status_label, '已结束');

  const callsAfterClose = context.calls.length;
  const modalsAfterClose = context.modalCalls.length;
  await page.onCloseSession();
  await page.submitRegistration();
  assert.equal(context.calls.length, callsAfterClose);
  assert.equal(context.modalCalls.length, modalsAfterClose);
});

test('close is locked during its POST and an already_closed response is applied idempotently', async () => {
  const backend = makeBackend();
  const gate = deferred();
  let closeCalls = 0;
  const context = await loadList(async (options) => {
    if (isCloseCall(options)) {
      closeCalls += 1;
      await gate.promise;
    }
    return backend(options);
  });
  await openNote(context);
  context.setModalResponder({ confirm: true });
  const first = context.page.onCloseSession();
  await tick();
  assert.equal(context.page.data.closing, true);
  assert.equal(closeCalls, 1);
  await context.page.onCloseSession();
  assert.equal(context.modalCalls.length, 1);
  gate.resolve();
  await first;
  assert.equal(context.page.data.closing, false);
  assert.equal(context.page.data.countSession.is_closed, true);
  assert.equal(closeCalls, 1);

  const second = makeBackend();
  const context2 = await loadList(second);
  await openNote(context2);
  const item = second.state.sessions.get(OPEN_ID);
  item.session.status = 'CLOSED';
  item.session.closed_by = 'other';
  item.session.closed_at = '2026-12-25T08:00:00Z';
  context2.setModalResponder({ confirm: true });
  await context2.page.onCloseSession();
  assert.equal(context2.page.data.countSession.is_closed, true);
  assert.equal(context2.page.data.countSession.closed_by_text, 'other');
  assert.equal(context2.calls.filter(isCloseCall).length, 1);
  assert.equal(context2.page.data.closePromptOpen, false);
});

test('close network failure keeps the session OPEN and can retry, then updates only once', async () => {
  const backend = makeBackend();
  let failures = 1;
  const context = await loadList(async (options) => {
    if (isCloseCall(options) && failures > 0) {
      failures -= 1;
      throw networkError();
    }
    return backend(options);
  });
  await openNote(context);
  context.setModalResponder({ confirm: true });
  await context.page.onCloseSession();
  const page = context.page;
  assert.equal(page.data.countSession.is_open, true);
  assert.equal(page.data.closing, false);
  assert.equal(page.data.closePromptOpen, false);
  assert.equal(page.data.closeError, '网络连接失败，请检查网络后重试');
  assert.equal(page.data.submitError, '');
  assert.equal(context.calls.filter(isCloseCall).length, 1);
  assert.equal(context.modalCalls.length, 1);

  await page.onCloseSession();
  assert.equal(context.calls.filter(isCloseCall).length, 2);
  assert.equal(context.modalCalls.length, 2);
  assert.equal(page.data.closeError, '');
  assert.equal(page.data.countSession.is_closed, true);
  assert.equal(page.data.countSession.closed_by_text, 'tester');
});

test('late list and detail responses cannot overwrite the new warehouse or returned list', async () => {
  const oldListGate = deferred();
  let oldListCalls = 0;
  const base = makeBackend();
  const context = setupPage(async (options) => {
    if (isListGet(options)) {
      const warehouseId = urlOf(options).searchParams.get('warehouse_id');
      if (warehouseId === '11') {
        oldListCalls += 1;
        return oldListGate.promise;
      }
      return {
        warehouse_id: 22,
        delivery_notes: [{
          warehouse_id: 22,
          delivery_note_no: 'DN-22',
          session_id: null,
          status: 'NOT_STARTED',
          ship_nos: ['H-22'],
          pallet_total: 1,
          pallet_registered: 0,
          pallet_unregistered: 1,
          pool_total: 0,
          pool_registered: 0,
          pool_unregistered: 0,
          line_total: 1,
          line_registered: 0,
          line_unregistered: 1,
        }],
        total: 1,
      };
    }
    return base(options);
  });
  const firstShow = context.page.onShow();
  assert.equal(context.page.data.deliveryNotes.length, 0);
  assert.equal(oldListCalls, 1);
  const access22 = {
    warehouseId: 22,
    user: { role: 'RECEIVER', allowed_pages: ['inbound'] },
  };
  context.setSession(access22);
  await context.page.onShow();
  assert.equal(context.page.data.warehouseId, '22');
  assert.deepEqual(context.page.data.deliveryNotes.map((note) => note.delivery_note_no), ['DN-22']);
  oldListGate.resolve({
    warehouse_id: 11,
    delivery_notes: [{
      warehouse_id: 11,
      delivery_note_no: 'DN-OLD',
      session_id: null,
      status: 'NOT_STARTED',
      ship_nos: ['H-OLD'],
    }],
    total: 1,
  });
  await firstShow;
  assert.equal(context.page.data.warehouseId, '22');
  assert.deepEqual(context.page.data.deliveryNotes.map((note) => note.delivery_note_no), ['DN-22']);
  assert.equal(context.page.data.listLoading, false);

  const backend = makeBackend();
  const detailContext = await loadList(backend);
  await openNote(detailContext);
  const detailGate = deferred();
  backend.state.sessions.get(OPEN_ID).session.line_unregistered = 99;
  let slowGet = true;
  detailContext.setHandler(async (options) => {
    if (isSessionGet(options) && slowGet) {
      slowGet = false;
      return detailGate.promise;
    }
    return backend(options);
  });
  const pendingRefresh = detailContext.page.onShow();
  assert.equal(detailContext.page.data.sessionRefreshing, true);
  await detailContext.page.onBackToList();
  assert.equal(detailContext.page.data.activeSessionId, '');
  assert.equal(detailContext.page.data.countSession, null);
  detailGate.resolve(clone({
    session: backend.state.sessions.get(OPEN_ID).session,
    objects: backend.state.sessions.get(OPEN_ID).objects,
  }));
  await pendingRefresh;
  assert.equal(detailContext.page.data.activeSessionId, '');
  assert.equal(detailContext.page.data.countSession, null);
  assert.equal(detailContext.page.data.deliveryNotes.length, 3);
});

test('late registration and close responses cannot overwrite a newly selected warehouse', async () => {
  const backend = makeBackend();
  const registrationGate = deferred();
  const registerContext = await loadList(async (options) => {
    if (isRegistrationCall(options)) {
      await registrationGate.promise;
    }
    return backend(options);
  });
  await openNote(registerContext);
  await selectUnregisteredForm(registerContext);
  fillDraft(registerContext);
  const pendingRegistration = registerContext.page.submitRegistration();
  assert.equal(registerContext.page.data.submitting, true);
  const access22 = {
    warehouseId: 22,
    user: { role: 'RECEIVER', allowed_pages: ['inbound'] },
  };
  registerContext.setSession(access22);
  const switchHandler = async (options) => {
    if (isListGet(options) && urlOf(options).searchParams.get('warehouse_id') === '22') {
      return {
        warehouse_id: 22,
        delivery_notes: [{
          warehouse_id: 22,
          delivery_note_no: 'DN-22',
          session_id: null,
          status: 'NOT_STARTED',
          ship_nos: ['H-22'],
          pallet_total: 1,
          pallet_registered: 0,
          pallet_unregistered: 1,
          pool_total: 0,
          pool_registered: 0,
          pool_unregistered: 0,
          line_total: 1,
          line_registered: 0,
          line_unregistered: 1,
        }],
        total: 1,
      };
    }
    throw new Error(`unexpected switch request ${options.path}`);
  };
  registerContext.setHandler(switchHandler);
  await registerContext.page.onShow();
  assert.equal(registerContext.page.data.warehouseId, '22');
  assert.equal(registerContext.page.data.activeSessionId, '');
  assert.equal(registerContext.page.data.countSession, null);
  registrationGate.resolve();
  await pendingRegistration;
  assert.equal(registerContext.page.data.warehouseId, '22');
  assert.equal(registerContext.page.data.activeSessionId, '');
  assert.equal(registerContext.page.data.countSession, null);
  assert.deepEqual(registerContext.page.data.deliveryNotes.map((note) => note.delivery_note_no), ['DN-22']);

  const closeBackend = makeBackend();
  const closeGate = deferred();
  const closeContext = await loadList(async (options) => {
    if (isCloseCall(options)) {
      await closeGate.promise;
    }
    return closeBackend(options);
  });
  await openNote(closeContext);
  closeContext.setModalResponder({ confirm: true });
  const pendingClose = closeContext.page.onCloseSession();
  await tick();
  assert.equal(closeContext.page.data.closing, true);
  closeContext.setSession(access22);
  closeContext.setHandler(switchHandler);
  await closeContext.page.onShow();
  assert.equal(closeContext.page.data.warehouseId, '22');
  assert.equal(closeContext.page.data.activeSessionId, '');
  closeGate.resolve();
  await pendingClose;
  assert.equal(closeContext.page.data.warehouseId, '22');
  assert.equal(closeContext.page.data.activeSessionId, '');
  assert.equal(closeContext.page.data.countSession, null);
  assert.equal(closeContext.page.data.closing, false);
  assert.deepEqual(closeContext.page.data.deliveryNotes.map((note) => note.delivery_note_no), ['DN-22']);
});

test('unload makes an in-flight list response invisible', async () => {
  const gate = deferred();
  const pendingContext = setupPage(() => gate.promise);
  const pending = pendingContext.page.onShow();
  assert.equal(pendingContext.page.data.listLoading, true);
  pendingContext.page.onUnload();
  gate.resolve({
    warehouse_id: 11,
    delivery_notes: [{
      warehouse_id: 11,
      delivery_note_no: 'DN-LATE',
      session_id: null,
      status: 'NOT_STARTED',
      ship_nos: [],
    }],
    total: 1,
  });
  await pending;
  assert.equal(pendingContext.page.data.deliveryNotes.length, 0);
  assert.equal(pendingContext.page.data.listLoading, true);
});

test('new page config and template expose only counting actions and read-only closed/registered state', () => {
  const root = path.resolve(__dirname, '..');
  const template = fs.readFileSync(
    path.join(root, 'pages/prewarehouse-count/index.wxml'),
    'utf8',
  );
  const pageJs = fs.readFileSync(
    path.join(root, 'pages/prewarehouse-count/index.js'),
    'utf8',
  );
  const util = fs.readFileSync(
    path.join(root, 'utils/prewarehouse-count.js'),
    'utf8',
  );
  const config = JSON.parse(fs.readFileSync(
    path.join(root, 'pages/prewarehouse-count/index.json'),
    'utf8',
  ));
  assert.equal(config.navigationBarTitleText, '前置仓现场清点');
  assert.equal(config.enablePullDownRefresh, true);
  for (const label of [
    '前置仓现场清点', '待清点送货单', '当前仓暂无待清点送货单',
    '未登记', '已登记', '本次未登记', '本单已全部登记', '结束登记',
    '托盘号直达', '实际数量', '实际库位',
    '清单数量', '图号', '名称', '单位', '实收地点', '登记人', '登记时间',
    '关闭人', '关闭时间', '返回清单', '没有匹配的当前送货单对象',
    '已登记明细（只读）', '未提交的实际数量', '未提交的实际库位',
  ]) {
    assert.ok(template.includes(label), `template includes ${label}`);
  }
  assert.ok(pageJs.includes('托盘对象'), 'page builds the pallet object group');
  assert.ok(pageJs.includes('无托盘货'), 'page builds the separate no-pallet group');
  for (const forbidden of ['缺件', '库存', '在库', '异常', '齐套', '重新打开', '删除']) {
    assert.equal(template.includes(forbidden), false, `template excludes ${forbidden}`);
  }
  for (const source of [template, pageJs, util]) {
    for (const forbidden of [
      '/receipts', 'prewarehouse-receipt', 'pallet-groups', 'in-stock',
      'checklists',
    ]) {
      assert.equal(source.includes(forbidden), false, `source excludes ${forbidden}`);
    }
  }
  assert.equal(pageJs.includes('onPullDownRefresh'), true);
  assert.equal(pageJs.includes('onUnload'), true);
  assert.equal(pageJs.includes('wx.showModal'), true);
  assert.equal(pageJs.includes('isOpen'), false);
  assert.equal(pageJs.includes('listed_quantity_total_text'), false);
  assert.equal(template.includes('loading="{{closing}}"'), true);
  assert.equal(template.includes('loading="{{submitting}}"'), true);
  assert.equal(template.includes('disabled="{{submitting || closing || sessionStale}}"'), true);
  assert.equal(template.includes('wx:if="{{countSession.is_open}}"'), true);
  assert.equal(template.includes('wx:if="{{countSession.is_closed}}"'), true);
  assert.equal(template.includes('wx:if="{{keyword && !visibleObjects.length}}"'), true);
  assert.equal(template.includes('{{selectedObject.registered ?'), true);
  assert.equal((template.match(/class="line-card"/g) || []).length, 1);
});

test('home count entry has no legacy receipt request and direct role checks match the helper', async () => {
  const { hasPrewarehouseCountAccess: homeHas } = require('../utils/prewarehouse-count');
  assert.equal(homeHas(ACCESS), true);
  const backend = makeBackend();
  const context = await loadList(backend);
  assert.equal(context.calls.every((options) => (
    options.path === '/auth/me' || options.path.startsWith('/shipyard/prewarehouse/counting/')
  )), true);
  assert.equal(context.calls.some((options) => options.path.includes('receipt')), false);
});

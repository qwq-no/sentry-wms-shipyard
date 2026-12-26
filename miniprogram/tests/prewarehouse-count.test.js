const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  buildCloseSessionPath,
  buildCreateSessionPath,
  buildDeliveryNotesPath,
  buildLabelPhotoPath,
  buildRegistrationPath,
  buildRegistrationPayload,
  buildSessionPath,
  closeConfirmText,
  decorateDeliveryNote,
  decorateGroup,
  decorateLabelPhotoUpload,
  decorateSessionPayload,
  describeCountError,
  hasPrewarehouseCountAccess,
  isAlreadyRegisteredError,
  isCountConflictError,
  isSessionClosedError,
  isValidActualQuantity,
  matchDrawingGroups,
  needsPrewarehouseCountPermission,
  normalizeQuantity,
  prewarehouseCountAccessError,
  validateRegistrationForm,
} = require('../utils/prewarehouse-count');
const {
  installMock,
  instantiate,
  loadPage,
} = require('./page-harness');

const BASE = '/shipyard/prewarehouse/drawing-counting';
const NOTES_PATH = `${BASE}/delivery-notes`;
const SESSIONS_PATH = `${BASE}/sessions`;
const OPEN_ID = '00000000-0000-4000-8000-000000000155';
const CLOSED_ID = '00000000-0000-4000-8000-000000000156';
const NEW_ID = '00000000-0000-4000-8000-000000000157';
const STALE_ID = '00000000-0000-4000-8000-000000000158';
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

function methodOf(options) {
  return String(options.method || 'GET').toUpperCase();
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

function registrationFor(id, {
  quantity = '4.0000',
  location = 'C-03',
  photos = [{ photo_id: 'opaque-old-photo', file_name: '已绑定吊牌.jpg' }],
} = {}) {
  return {
    record_id: `record-${id}`,
    actual_quantity: quantity,
    actual_storage_location: location,
    recorded_by: 'receiver-a',
    recorded_at: '2026-12-25T06:00:00Z',
    label_photos: photos,
  };
}

function drawingGroup({
  id,
  drawing,
  ship = 'H-OPEN',
  pallets = ['P-100'],
  descriptions = ['托描述'],
  names = ['物资甲'],
  quantity = '1.0000',
  registered = false,
  registration = null,
}) {
  const group = {
    group_kind: 'DRAWING',
    ship_no: ship,
    drawing_no: drawing,
    item_name: null,
    pallet_nos: pallets,
    pallet_descriptions: descriptions,
    item_names: names,
    line_count: names.length,
    listed_quantity_total: quantity,
    registered,
    lines: names.map((name, index) => ({
      line_kind: pallets[index] ? 'PALLET_ITEM' : 'POOL_LINE',
      line_id: `line-${id}-${index + 1}`,
      pallet_group_id: pallets[index] ? `pg-${id}-${index + 1}` : null,
      pool_id: null,
      import_id: `import-${id}`,
      source_row_no: index + 1,
      pallet_no: pallets[index] || null,
      pallet_description: descriptions[index % descriptions.length] || null,
      drawing_no: drawing,
      item_name: name,
      unit: '件',
      listed_quantity: index === 0 ? quantity : '1.0000',
      delivery_note_no: 'DN-OPEN',
    })),
  };
  if (registered) group.registration = registration || registrationFor(id);
  return group;
}

function manualGroup({
  id,
  itemName,
  ship = 'H-OPEN',
  pallets = [],
  descriptions = ['手工描述'],
  quantity = '1.0000',
  registered = false,
  registration = null,
}) {
  const group = {
    group_kind: 'MANUAL',
    ship_no: ship,
    drawing_no: null,
    item_name: itemName,
    pallet_nos: pallets,
    pallet_descriptions: descriptions,
    item_names: [itemName],
    line_count: 1,
    listed_quantity_total: quantity,
    registered,
    lines: [{
      line_kind: pallets[0] ? 'PALLET_ITEM' : 'POOL_LINE',
      line_id: `line-${id}-1`,
      pallet_group_id: pallets[0] ? `pg-${id}-1` : null,
      pool_id: pallets[0] ? null : `pool-${id}`,
      import_id: `import-${id}`,
      source_row_no: 1,
      pallet_no: pallets[0] || null,
      pallet_description: descriptions[0] || null,
      drawing_no: null,
      item_name: itemName,
      unit: '件',
      listed_quantity: quantity,
      delivery_note_no: 'DN-OPEN',
    }],
  };
  if (registered) group.registration = registration || registrationFor(id);
  return group;
}

function makeOpenGroups() {
  return [
    drawingGroup({
      id: 'b2',
      drawing: 'DWG-B2',
      pallets: ['P-200', 'P-201'],
      descriptions: ['乙法兰描述', '乙垫片描述'],
      names: ['乙法兰', '乙垫片'],
      quantity: '6.0000',
    }),
    drawingGroup({
      id: 'a1',
      drawing: 'DWG-A1',
      pallets: ['P-100'],
      descriptions: ['甲托描述'],
      names: ['甲法兰'],
      quantity: '4.0000',
    }),
    drawingGroup({
      id: 'a1b',
      drawing: 'DWG-A1',
      ship: 'H-OPEN-SECOND',
      pallets: ['P-101', 'P-102'],
      descriptions: ['甲托二'],
      names: ['甲法兰二'],
      quantity: '2.0000',
    }),
    drawingGroup({
      id: 'lower',
      drawing: 'dwg-b2',
      pallets: ['P-CASE'],
      descriptions: ['小写描述'],
      names: ['大小写区分组'],
      quantity: '1.0000',
    }),
    drawingGroup({
      id: 'reg',
      drawing: 'DWG-C3',
      pallets: ['P-REG'],
      descriptions: ['已登记描述'],
      names: ['已登记物资'],
      quantity: '4.0000',
      registered: true,
      registration: registrationFor('reg', { quantity: '4.0000', location: 'C-03' }),
    }),
    drawingGroup({
      id: 'other',
      drawing: 'DWG-X',
      pallets: ['P-X'],
      descriptions: ['其他描述'],
      names: ['DWG-A1', 'DWG-B2'],
      quantity: '1.0000',
    }),
    manualGroup({
      id: 'man-a',
      itemName: '无图号法兰',
      pallets: ['P-M00'],
      descriptions: ['手工法兰描述'],
      quantity: '3.5000',
    }),
    manualGroup({
      id: 'man-named',
      itemName: 'DWG-A1',
      descriptions: ['名字像图号的手工件'],
      quantity: '0.5000',
    }),
    manualGroup({
      id: 'man-reg',
      itemName: '已登记手工件',
      pallets: ['P-M01'],
      quantity: '2.0000',
      registered: true,
      registration: registrationFor('man-reg', { quantity: '2.0000', location: 'M-01' }),
    }),
  ];
}

function makeNewGroups() {
  return [
    drawingGroup({
      id: 'new-d',
      drawing: 'DWG-NEW',
      ship: 'H-NEW',
      pallets: ['NP-1'],
      descriptions: ['新单图号组'],
      names: ['新单图号物资'],
      quantity: '1.0000',
    }),
    manualGroup({
      id: 'new-m',
      itemName: '新单无图号物资',
      ship: 'H-NEW',
      descriptions: ['新单手工组'],
      quantity: '2.0000',
    }),
  ];
}

function summarize(note, groups) {
  const drawings = groups.filter((group) => group.group_kind === 'DRAWING');
  const manuals = groups.filter((group) => group.group_kind === 'MANUAL');
  const drawingRegistered = drawings.filter((group) => group.registered).length;
  const manualRegistered = manuals.filter((group) => group.registered).length;
  const shipNos = [];
  for (const group of groups) {
    if (group.ship_no && !shipNos.includes(group.ship_no)) shipNos.push(group.ship_no);
  }
  return {
    ...note,
    ship_nos: shipNos,
    drawing_total: drawings.length,
    drawing_registered: drawingRegistered,
    drawing_unregistered: drawings.length - drawingRegistered,
    manual_total: manuals.length,
    manual_registered: manualRegistered,
    manual_unregistered: manuals.length - manualRegistered,
    line_total: groups.reduce((sum, group) => sum + Number(group.line_count || 0), 0),
  };
}

function syncItem(state, item) {
  item.session = summarize(item.session, item.groups);
  const index = state.notes.findIndex((note) => (
    note.delivery_note_no === item.session.delivery_note_no
  ));
  if (index >= 0) state.notes[index] = clone(item.session);
}

function registerGroupDirect(state, sessionId, matcher, registration = {}) {
  const item = state.sessions.get(sessionId);
  const group = item.groups.find(matcher);
  assert.ok(group, 'direct registration fixture exists');
  group.registered = true;
  group.registration = {
    ...registrationFor(`direct-${group.line_id || group.ship_no}`),
    ...registration,
  };
  syncItem(state, item);
  return group;
}

function closeDirect(state, sessionId) {
  const item = state.sessions.get(sessionId);
  item.session.status = 'CLOSED';
  item.session.closed_by = 'closer-a';
  item.session.closed_at = '2026-12-25T09:00:00Z';
  syncItem(state, item);
}

function nextPhotoId(state) {
  state.photoCounter += 1;
  return `10000000-0000-4000-8000-${String(state.photoCounter).padStart(12, '0')}`;
}

function nextRecordId(state) {
  state.recordCounter += 1;
  return `90000000-0000-4000-8000-${String(state.recordCounter).padStart(12, '0')}`;
}

function defaultRecognition() {
  return {
    status: 'OK',
    fields: {
      drawing_no: 'DWG-B2',
      ship_no: 'H-OPEN',
      pallet_no: 'P-200',
      pallet_description: '乙法兰描述',
      label_quantity: '5',
    },
  };
}

function makeDefaultState() {
  const newGroups = makeNewGroups();
  const openGroups = makeOpenGroups();
  const closedGroups = makeOpenGroups();
  const newNote = summarize({
    warehouse_id: 11,
    delivery_note_no: 'DN-NEW',
    session_id: null,
    status: 'NOT_STARTED',
    opened_by: null,
    opened_at: null,
    closed_by: null,
    closed_at: null,
  }, newGroups);
  const openNote = summarize({
    warehouse_id: 11,
    delivery_note_no: 'DN-OPEN',
    session_id: OPEN_ID,
    status: 'OPEN',
    opened_by: 'opener-a',
    opened_at: '2026-12-25T01:00:00Z',
    closed_by: null,
    closed_at: null,
  }, openGroups);
  const closedNote = summarize({
    warehouse_id: 11,
    delivery_note_no: 'DN-CLOSED',
    session_id: CLOSED_ID,
    status: 'CLOSED',
    opened_by: 'opener-a',
    opened_at: '2026-12-24T23:00:00Z',
    closed_by: 'closer-b',
    closed_at: '2026-12-25T03:00:00Z',
  }, closedGroups);
  return {
    notes: [clone(newNote), clone(openNote), clone(closedNote)],
    sessions: new Map([
      [OPEN_ID, { session: clone(openNote), groups: clone(openGroups) }],
      [CLOSED_ID, { session: clone(closedNote), groups: clone(closedGroups) }],
    ]),
    noteGroups: {
      'DN-NEW': clone(newGroups),
      'DN-OPEN': clone(openGroups),
    },
    photos: new Map(),
    photoCounter: 0,
    recordCounter: 0,
    uploadOutcomes: [],
    registrationOutcomes: [],
    closeOutcomes: [],
    failNextSessionGet: null,
  };
}

function makeBackend(state = makeDefaultState()) {
  const handler = async (options) => {
    const url = urlOf(options);
    const method = methodOf(options);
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
        throw requestError(404, 'prewarehouse_drawing_group_not_found', '该送货单不存在');
      }
      const note = state.notes[noteIndex];
      if (note.status === 'CLOSED') {
        throw requestError(409, 'prewarehouse_drawing_count_session_closed', '该送货单清点已结束');
      }
      if (note.status === 'OPEN' && note.session_id && state.sessions.has(note.session_id)) {
        return { ...clone(state.sessions.get(note.session_id)), reason: 'already_open' };
      }
      const created = summarize({
        ...clone(note),
        session_id: NEW_ID,
        status: 'OPEN',
        opened_by: 'tester',
        opened_at: '2026-12-25T05:00:00Z',
        closed_by: null,
        closed_at: null,
      }, state.noteGroups[noteNo] || []);
      const item = { session: created, groups: clone(state.noteGroups[noteNo] || []) };
      state.sessions.set(NEW_ID, item);
      state.notes[noteIndex] = clone(created);
      return { ...clone(item), reason: 'created' };
    }

    let match = url.pathname.match(
      /^\/shipyard\/prewarehouse\/drawing-counting\/sessions\/([^/]+)\/registrations$/,
    );
    if (match && method === 'POST') {
      const sessionId = decodeURIComponent(match[1]);
      const item = state.sessions.get(sessionId);
      if (!item) {
        throw requestError(404, 'prewarehouse_drawing_count_session_not_found', '清点会话不存在');
      }
      if (item.session.status === 'CLOSED') {
        throw requestError(409, 'prewarehouse_drawing_count_session_closed', '该送货单清点已结束');
      }
      if (state.registrationOutcomes.length) {
        const outcome = state.registrationOutcomes.shift();
        if (outcome instanceof Error) throw outcome;
      }
      const payload = options.data || {};
      const identity = payload.group_kind === 'MANUAL' ? payload.item_name : payload.drawing_no;
      const group = item.groups.find((candidate) => (
        candidate.group_kind === payload.group_kind
        && candidate.ship_no === payload.ship_no
        && (candidate.group_kind === 'MANUAL'
          ? candidate.item_name
          : candidate.drawing_no) === identity
      ));
      if (!group) {
        throw requestError(404, 'prewarehouse_drawing_group_not_found', '该图号组不存在');
      }
      if (group.registered) {
        throw requestError(409, 'prewarehouse_drawing_count_already_registered', '该图号组已登记');
      }
      const photoIds = Array.isArray(payload.label_photo_ids) ? payload.label_photo_ids : [];
      for (const photoId of photoIds) {
        const photo = state.photos.get(photoId);
        if (!photo || photo.session_id !== sessionId || photo.record_id) {
          const code = photo?.record_id ? 'LABEL_PHOTO_ALREADY_BOUND' : 'LABEL_PHOTO_NOT_USABLE';
          throw requestError(
            422,
            'prewarehouse_drawing_count_registration_invalid',
            '照片不可用',
            { diagnostics: [{ code, field: 'label_photo_ids', photo_id: photoId }] },
          );
        }
      }
      const recordId = nextRecordId(state);
      for (const photoId of photoIds) {
        const photo = state.photos.get(photoId);
        photo.record_id = recordId;
      }
      group.registered = true;
      group.registration = {
        record_id: recordId,
        actual_quantity: String(payload.actual_quantity),
        actual_storage_location: String(payload.actual_storage_location),
        recorded_by: 'tester',
        recorded_at: '2026-12-25T06:00:00Z',
        label_photos: photoIds.map((photoId) => {
          const photo = state.photos.get(photoId);
          return {
            photo_id: photoId,
            file_name: photo.file_name,
            content_type: photo.content_type,
            file_size: photo.file_size,
            created_at: photo.created_at,
          };
        }),
      };
      syncItem(state, item);
      return {
        ...clone(item),
        registration: clone(group.registration),
        reason: 'registered',
      };
    }
    match = url.pathname.match(
      /^\/shipyard\/prewarehouse\/drawing-counting\/sessions\/([^/]+)\/close$/,
    );
    if (match && method === 'POST') {
      const sessionId = decodeURIComponent(match[1]);
      const item = state.sessions.get(sessionId);
      if (!item) {
        throw requestError(404, 'prewarehouse_drawing_count_session_not_found', '清点会话不存在');
      }
      if (state.closeOutcomes.length) {
        const outcome = state.closeOutcomes.shift();
        if (outcome instanceof Error) throw outcome;
      }
      if (item.session.status === 'CLOSED') {
        return { ...clone(item), reason: 'already_closed' };
      }
      item.session.status = 'CLOSED';
      item.session.closed_by = 'tester';
      item.session.closed_at = '2026-12-25T07:00:00Z';
      syncItem(state, item);
      return { ...clone(item), reason: 'closed' };
    }
    match = url.pathname.match(
      /^\/shipyard\/prewarehouse\/drawing-counting\/sessions\/([^/]+)$/,
    );
    if (match && method === 'GET') {
      const sessionId = decodeURIComponent(match[1]);
      if (state.failNextSessionGet) {
        const error = state.failNextSessionGet;
        state.failNextSessionGet = null;
        throw error;
      }
      const item = state.sessions.get(sessionId);
      if (!item) {
        throw requestError(404, 'prewarehouse_drawing_count_session_not_found', '清点会话不存在');
      }
      return clone(item);
    }
    throw new Error(`unexpected request ${method} ${options.path}`);
  };

  handler.handleUpload = async (options) => {
    const url = urlOf(options);
    const match = url.pathname.match(
      /^\/shipyard\/prewarehouse\/drawing-counting\/sessions\/([^/]+)\/label-photos$/,
    );
    if (!match) throw new Error(`unexpected upload ${options.path}`);
    const sessionId = decodeURIComponent(match[1]);
    const item = state.sessions.get(sessionId);
    if (!item) {
      throw requestError(404, 'prewarehouse_drawing_count_session_not_found', '清点会话不存在');
    }
    if (item.session.status === 'CLOSED') {
      throw requestError(409, 'prewarehouse_drawing_count_session_closed', '该送货单清点已结束');
    }
    const outcome = state.uploadOutcomes.length ? state.uploadOutcomes.shift() : {};
    if (outcome.error) throw outcome.error;
    const photoId = outcome.photo_id || nextPhotoId(state);
    const recognition = outcome.recognition !== undefined
      ? outcome.recognition
      : defaultRecognition();
    const photo = {
      photo_id: photoId,
      session_id: sessionId,
      record_id: null,
      file_name: `吊牌-${photoId.slice(-4)}.jpg`,
      content_type: 'image/jpeg',
      file_size: 123456,
      created_at: '2026-12-25T05:30:00Z',
    };
    state.photos.set(photoId, photo);
    return {
      photo: clone(photo),
      recognition: clone(recognition),
    };
  };
  return handler;
}

function setupPage(handler, { session = ACCESS, chooseMedia } = {}) {
  const calls = [];
  const uploads = [];
  const chooseCalls = [];
  const savedSessions = [];
  const navigations = [];
  const modalCalls = [];
  const toasts = [];
  let currentSession = session;
  let activeHandler = handler;
  let activeChooseMedia = chooseMedia || (async () => ({
    tempFiles: [{ tempFilePath: '/tmp/label-1.jpg' }],
  }));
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
    upload: async (options) => {
      uploads.push(options);
      return activeHandler.handleUpload(options);
    },
  });
  global.wx = {
    navigateTo: (options) => navigations.push(options),
    reLaunch: (options) => navigations.push(options),
    showToast: (options) => toasts.push(options),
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
    chooseMedia: async (options) => {
      chooseCalls.push(options);
      return activeChooseMedia(options);
    },
    nextTick: (callback) => callback(),
  };
  const page = instantiate(loadPage('pages/prewarehouse-count/index.js'));
  const onLoadResult = page.onLoad();
  return {
    page,
    calls,
    uploads,
    chooseCalls,
    savedSessions,
    navigations,
    modalCalls,
    toasts,
    onLoadResult,
    setSession: (next) => {
      currentSession = next;
    },
    setHandler: (next) => {
      activeHandler = next;
    },
    setChooseMedia: (next) => {
      activeChooseMedia = next;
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

function isRegistrationCall(options) {
  return methodOf(options) === 'POST'
    && /\/drawing-counting\/sessions\/[^/]+\/registrations$/.test(urlOf(options).pathname);
}

function isCloseCall(options) {
  return methodOf(options) === 'POST'
    && /\/drawing-counting\/sessions\/[^/]+\/close$/.test(urlOf(options).pathname);
}

function isSessionGet(options) {
  return methodOf(options) === 'GET'
    && /\/drawing-counting\/sessions\/[^/]+$/.test(urlOf(options).pathname);
}

function isListGet(options) {
  return methodOf(options) === 'GET' && urlOf(options).pathname === NOTES_PATH;
}

function isUpload(options) {
  return /\/drawing-counting\/sessions\/[^/]+\/label-photos$/.test(urlOf(options).pathname);
}

async function takePhoto(context, filePath = '/tmp/label-camera.jpg') {
  context.setChooseMedia(async () => ({ tempFiles: [{ tempFilePath: filePath }] }));
  await context.page.onTakeLabelPhoto();
}

async function openEditableB2(context, { prefill = true } = {}) {
  await openNote(context, 'DN-OPEN');
  if (prefill) {
    context.setChooseMedia(async () => ({ tempFiles: [{ tempFilePath: '/tmp/b2-label.jpg' }] }));
    await context.page.onTakeLabelPhoto();
    assert.equal(context.page.data.selectedGroup?.group_kind, 'DRAWING');
    assert.equal(context.page.data.selectedGroup?.drawing_no_text, 'DWG-B2');
  }
}

function fillDraft(context, { quantity = '3.5000', location = ' A-01 ' } = {}) {
  context.page.onFormQuantityInput(eventFor({}, { value: quantity }));
  context.page.onFormLocationInput(eventFor({}, { value: location }));
}

// Pure helper coverage.

test('count access requires warehouse, user, eligible write role and confirmed inbound page grant', () => {
  for (const role of ['ADMIN', 'SHIPYARD_MANAGER', 'RECEIVER']) {
    assert.equal(hasPrewarehouseCountAccess({
      warehouseId: 11,
      user: { role, allowed_pages: ['inbound'] },
    }), true, role);
  }
  for (const role of ['USER', 'OUTBOUND', 'VIEWER', '']) {
    assert.equal(hasPrewarehouseCountAccess({
      warehouseId: 11,
      user: { role, allowed_pages: ['inbound'] },
    }), false, role);
  }
  assert.equal(hasPrewarehouseCountAccess({
    warehouseId: 0,
    user: { role: 'RECEIVER', allowed_pages: ['inbound'] },
  }), false);
  assert.equal(hasPrewarehouseCountAccess({
    warehouseId: 11,
    user: { role: 'RECEIVER', allowed_pages: ['dashboard'] },
  }), false);
  assert.equal(needsPrewarehouseCountPermission({
    warehouseId: 11,
    user: { role: 'RECEIVER' },
  }), true);
  assert.equal(needsPrewarehouseCountPermission({
    warehouseId: null,
    user: { role: 'RECEIVER' },
  }), false);
  assert.equal(prewarehouseCountAccessError({ warehouseId: null }), '请先选择仓库');
  assert.equal(prewarehouseCountAccessError({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ['inbound'] },
  }), '当前账号没有该作业权限');
  assert.equal(prewarehouseCountAccessError({
    warehouseId: 11,
    user: { role: 'RECEIVER', allowed_pages: ['inbound'] },
  }), '');
});

test('all count paths are scoped to drawing-counting and encode session ids', () => {
  assert.equal(
    buildDeliveryNotesPath(' 11 '),
    '/shipyard/prewarehouse/drawing-counting/delivery-notes?warehouse_id=11',
  );
  assert.equal(
    buildDeliveryNotesPath('仓/12'),
    '/shipyard/prewarehouse/drawing-counting/delivery-notes?warehouse_id=%E4%BB%93%2F12',
  );
  assert.equal(buildCreateSessionPath(), '/shipyard/prewarehouse/drawing-counting/sessions');
  assert.equal(buildSessionPath(' id/a '), '/shipyard/prewarehouse/drawing-counting/sessions/id%2Fa');
  assert.equal(
    buildLabelPhotoPath('id/a'),
    '/shipyard/prewarehouse/drawing-counting/sessions/id%2Fa/label-photos',
  );
  assert.equal(
    buildRegistrationPath('id/a'),
    '/shipyard/prewarehouse/drawing-counting/sessions/id%2Fa/registrations',
  );
  assert.equal(
    buildCloseSessionPath('id/a'),
    '/shipyard/prewarehouse/drawing-counting/sessions/id%2Fa/close',
  );
  for (const value of [
    buildDeliveryNotesPath(11),
    buildCreateSessionPath(),
    buildSessionPath('id/a'),
    buildLabelPhotoPath('id/a'),
    buildRegistrationPath('id/a'),
    buildCloseSessionPath('id/a'),
  ]) {
    assert.ok(value.startsWith('/shipyard/prewarehouse/drawing-counting'));
    assert.equal(value.includes('/prewarehouse/counting/'), false);
  }
});

test('delivery notes and sessions show drawing/manual group progress and closed metadata', () => {
  const note = decorateDeliveryNote({
    warehouse_id: 11,
    delivery_note_no: 'DN-1',
    session_id: null,
    status: 'NOT_STARTED',
    ship_nos: ['H-1', 'H-2'],
    drawing_total: '5',
    drawing_registered: 2,
    drawing_unregistered: '3',
    manual_total: 4,
    manual_registered: 1,
    manual_unregistered: 3,
    line_total: 12,
    closed_by: null,
    closed_at: null,
  });
  assert.equal(note.status, 'NOT_STARTED');
  assert.equal(note.status_label, '未开始');
  assert.equal(note.status_class, 'status-not-started');
  assert.equal(note.ship_nos_text, 'H-1、H-2');
  assert.equal(note.drawing_total, 5);
  assert.equal(note.drawing_unregistered, 3);
  assert.equal(note.manual_registered, 1);
  assert.equal(note.manual_unregistered, 3);
  assert.equal(note.line_total, 12);
  assert.equal(note.closed_by_text, '—');
  assert.equal(note.closed_at_text, '—');

  const closed = decorateSessionPayload({
    session: {
      ...note,
      status: 'CLOSED',
      closed_by: 'closer',
      closed_at: '2026-12-25T03:00:00Z',
    },
    groups: [],
  }).session;
  assert.equal(closed.status_label, '已清点完毕');
  assert.equal(closed.is_open, false);
  assert.equal(closed.is_closed, true);
  assert.equal(closed.closed_by_text, 'closer');
  assert.notEqual(closed.closed_at_text, '—');
  assert.equal(decorateSessionPayload({ session: { ...note, status: 'OPEN' } }).session.is_open, true);
});

test('group decoration keeps one group-level total, pallet labels and readonly registration identity', () => {
  const raw = drawingGroup({
    id: 'decor',
    drawing: 'DWG-B2',
    pallets: ['P-200', 'P-201'],
    descriptions: ['乙法兰描述', '乙垫片描述'],
    names: ['乙法兰', '乙垫片'],
    quantity: '6.0000',
    registered: true,
    registration: registrationFor('decor', { quantity: '4.5000', location: 'C-03' }),
  });
  const group = decorateGroup(raw);
  assert.equal(group.group_kind, 'DRAWING');
  assert.equal(group.group_kind_label, '图号组');
  assert.equal(group.drawing_no_text, 'DWG-B2');
  assert.equal(group.pallet_nos_text, 'P-200、P-201');
  assert.equal(group.pallet_descriptions_text, '乙法兰描述、乙垫片描述');
  assert.equal(group.item_names_text, '乙法兰、乙垫片');
  assert.equal(group.listed_quantity_total_text, '6');
  assert.equal(group.line_count, 2);
  assert.equal(group.registered, true);
  assert.equal(group.registration.actual_quantity_text, '4.5');
  assert.equal(group.registration.actual_storage_location_text, 'C-03');
  assert.equal(group.registration.photo_count, 1);
  assert.equal(group.registration.label_photos[0].file_name, '已绑定吊牌.jpg');
  for (const line of group.lines) {
    assert.equal(Object.hasOwn(line, 'actual_quantity'), false);
    assert.ok(line.listed_quantity_text);
  }

  const manual = decorateGroup(manualGroup({
    id: 'manual-decor',
    itemName: '无图号法兰',
    pallets: [],
    quantity: '3.5000',
  }));
  assert.equal(manual.group_kind_label, '无图号物资');
  assert.equal(manual.title_text, '无图号法兰');
  assert.equal(manual.drawing_no_text, '—');
  assert.equal(manual.pallet_nos_text, '无托盘号');
  assert.equal(manual.listed_quantity_total_text, '3.5');
  assert.equal(manual.registered, false);
  assert.equal(manual.registration, null);
  assert.notEqual(group.key, manual.key);

  const payload = decorateSessionPayload({
    session: { status: 'OPEN', delivery_note_no: 'DN-OPEN' },
    groups: [raw, manualGroup({ id: 'm1', itemName: '手工1' }), { group_kind: 'UNKNOWN' }],
  });
  assert.equal(payload.groups.length, 2);
  assert.equal(payload.manualGroups.length, 1);
  assert.equal(payload.manualGroups[0].item_name_text, '手工1');
});

test('label upload decoration reads only the five candidates and keeps usable photos on failed OCR', () => {
  const good = decorateLabelPhotoUpload({
    photo: { photo_id: 'photo-ok', file_name: '标签.jpg', created_at: '2026-12-25T05:30:00Z' },
    recognition: {
      status: 'OK',
      fields: {
        drawing_no: ' DWG-B2 ',
        ship_no: 'H-OPEN',
        pallet_no: 'P-200',
        pallet_description: '描述',
        label_quantity: 0,
        qr_content: 'must-be-ignored',
      },
      extra: 'ignored',
    },
  });
  assert.equal(good.photo_id, 'photo-ok');
  assert.deepEqual(Object.keys(good.fields).sort(), [
    'drawing_no',
    'label_quantity',
    'pallet_description',
    'pallet_no',
    'ship_no',
  ]);
  assert.equal(good.fields.drawing_no, 'DWG-B2');
  assert.equal(good.drawing_no_candidate, 'DWG-B2');
  assert.equal(good.quantity_prefill, '0');
  assert.equal(good.recognition_status, 'OK');
  assert.equal(Object.hasOwn(good.fields, 'qr_content'), false);

  const unreadable = decorateLabelPhotoUpload({
    photo: { photo_id: 'photo-unreadable' },
    recognition: { status: 'UNREADABLE', fields: {} },
  });
  assert.equal(unreadable.photo_id, 'photo-unreadable');
  assert.equal(unreadable.drawing_no_candidate, '');
  assert.equal(unreadable.quantity_prefill, '');
  assert.equal(unreadable.recognition_label, '未识别清楚，可手工输入图号');

  const failed = decorateLabelPhotoUpload({
    photo: { photo_id: 'photo-failed' },
    recognition: { status: 'FAILED', fields: null },
  });
  assert.equal(failed.photo_id, 'photo-failed');
  assert.equal(failed.recognition_label, '识别暂不可用，可手工输入图号');
  assert.equal(failed.drawing_no_candidate, '');

  const unknown = decorateLabelPhotoUpload({
    photo: { photo_id: 'photo-unknown' },
    recognition: {
      status: 'SOMETHING_NEW',
      fields: { drawing_no: { malicious: true }, label_quantity: '5 件', unknown: 'x' },
    },
  });
  assert.equal(unknown.photo_id, 'photo-unknown');
  assert.equal(unknown.drawing_no_candidate, '');
  assert.equal(unknown.quantity_prefill, '');
  assert.equal(unknown.recognition_status, 'SOMETHING_NEW');
  assert.match(unknown.recognition_label, /照片已上传/);

  const noRecognition = decorateLabelPhotoUpload({ photo: { photo_id: 'photo-only' } });
  assert.equal(noRecognition.photo_id, 'photo-only');
  assert.equal(noRecognition.recognition_status, 'UNKNOWN');
});

test('group-level quantity accepts zero and the numeric boundary, and rejects bad values', () => {
  for (const valid of [
    '0', '0.0000', '3.5', '3.5000', '.5', '+4.25', '99999999999999.9999', '０.５',
  ]) {
    assert.equal(isValidActualQuantity(valid), true, valid);
  }
  for (const invalid of [
    '', ' ', '-1', '1.23456', '99999999999999.99999', '100000000000000',
    'abc', '1e2', 'NaN', 'Infinity', '1,000', '.', '+',
  ]) {
    assert.equal(isValidActualQuantity(invalid), false, invalid);
  }
  assert.equal(normalizeQuantity(' +3.5000 '), '3.5000');
  assert.equal(normalizeQuantity('０.５'), '0.5');
  assert.equal(isValidActualQuantity('0'), true);
});

test('registration validation requires group quantity, actual location and at least one photo', () => {
  const empty = validateRegistrationForm({
    actualQuantity: ' ', actualStorageLocation: ' ', labelPhotoIds: [],
  });
  assert.equal(empty.ok, false);
  assert.deepEqual(empty.errors.map((item) => item.field), [
    'actual_quantity', 'actual_storage_location', 'label_photo_ids',
  ]);
  assert.match(empty.errors[2].message, /至少上传一张/);

  for (const actualQuantity of ['-1', '1.23456', '99999999999999.99999', 'abc']) {
    const result = validateRegistrationForm({
      actualQuantity,
      actualStorageLocation: 'A-01',
      labelPhotoIds: ['photo-1'],
    });
    assert.equal(result.ok, false, actualQuantity);
    assert.equal(result.errors[0].field, 'actual_quantity');
  }
  const tooLong = validateRegistrationForm({
    actualQuantity: '0',
    actualStorageLocation: '库'.repeat(256),
    labelPhotoIds: ['photo-1'],
  });
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.errors[0].field, 'actual_storage_location');
  assert.match(tooLong.errors[0].message, /最多 255/);
  for (const actualQuantity of ['0', '0.0000', '.5', '99999999999999.9999']) {
    assert.equal(validateRegistrationForm({
      actualQuantity,
      actualStorageLocation: 'A-01',
      labelPhotoIds: ['photo-1'],
    }).ok, true, actualQuantity);
  }
  assert.equal(validateRegistrationForm({
    actualQuantity: '0',
    actualStorageLocation: '库'.repeat(255),
    labelPhotoIds: ['photo-1'],
  }).ok, true);
});

test('registration payload uses only the current group identity and all uniquely supplied photo ids', () => {
  const drawing = drawingGroup({ id: 'payload-d', drawing: 'DWG-B2', ship: 'H-OPEN' });
  const drawingPayload = buildRegistrationPayload(drawing, {
    actualQuantity: ' +3.5000 ',
    actualStorageLocation: ' A-01 ',
    labelPhotoIds: ['photo-1', 'photo-2', 'photo-1', ' ', null],
  });
  assert.deepEqual(drawingPayload, {
    group_kind: 'DRAWING',
    ship_no: 'H-OPEN',
    drawing_no: 'DWG-B2',
    actual_quantity: '3.5000',
    actual_storage_location: 'A-01',
    label_photo_ids: ['photo-1', 'photo-2'],
  });
  assert.equal(Object.hasOwn(drawingPayload, 'item_name'), false);
  assert.equal(Object.hasOwn(drawingPayload, 'object_type'), false);
  assert.equal(Object.hasOwn(drawingPayload, 'lines'), false);

  const manual = manualGroup({ id: 'payload-m', itemName: '无图号法兰' });
  const manualPayload = buildRegistrationPayload(manual, {
    actualQuantity: '0',
    actualStorageLocation: 'M-01',
    labelPhotoIds: ['photo-m'],
  });
  assert.deepEqual(manualPayload, {
    group_kind: 'MANUAL',
    ship_no: 'H-OPEN',
    item_name: '无图号法兰',
    actual_quantity: '0',
    actual_storage_location: 'M-01',
    label_photo_ids: ['photo-m'],
  });
  assert.equal(Object.hasOwn(manualPayload, 'drawing_no'), false);
});

test('drawing matching is trim-exact, case-sensitive, within current session groups, and never by item name or pallet', () => {
  const groups = makeOpenGroups();
  assert.deepEqual(
    matchDrawingGroups(groups, '  DWG-A1  ').map((group) => group.ship_no),
    ['H-OPEN', 'H-OPEN-SECOND'],
  );
  assert.deepEqual(matchDrawingGroups(groups, 'DWG-B2').map((group) => group.drawing_no), ['DWG-B2']);
  assert.deepEqual(matchDrawingGroups(groups, 'dwg-b2').map((group) => group.drawing_no), ['dwg-b2']);
  assert.deepEqual(matchDrawingGroups(groups, 'DWG-B'), []);
  assert.deepEqual(matchDrawingGroups(groups, 'DWG-A'), []);
  assert.deepEqual(matchDrawingGroups(groups, '无图号法兰'), []);
  assert.deepEqual(matchDrawingGroups(groups, 'P-200'), []);
  assert.deepEqual(matchDrawingGroups(groups, ''), []);
  assert.deepEqual(matchDrawingGroups(groups, '   '), []);
  const onlyCurrent = groups.filter((group) => group.ship_no === 'H-OPEN');
  assert.deepEqual(matchDrawingGroups(onlyCurrent, 'DWG-A1').map((group) => group.ship_no), ['H-OPEN']);
});

test('close confirmation states real-time in-stock, irreversible lock and backend remaining group counts', () => {
  const text = closeConfirmText({
    drawing_unregistered: 3,
    manual_unregistered: 2,
  });
  assert.match(text, /已登记数据已经实时在库/);
  assert.match(text, /标记清点完毕/);
  assert.match(text, /不能重开/);
  assert.match(text, /齐套结算/);
  assert.match(text, /图号组 3 组/);
  assert.match(text, /无图号物资 2 组/);
});

test('drawing-count errors stay local, summarize diagnostics and classify narrow conflicts', () => {
  assert.equal(
    describeCountError(requestError(409, 'prewarehouse_drawing_count_already_registered')),
    '该图号组已登记，不能重复登记或修改',
  );
  assert.equal(
    describeCountError(requestError(409, 'prewarehouse_drawing_count_session_closed')),
    '该送货单已标记清点完毕，只能查看不能继续操作',
  );
  assert.equal(
    describeCountError(requestError(404, 'prewarehouse_drawing_count_session_not_found')),
    '清点会话不存在，请返回清单刷新后重试',
  );
  const invalid = describeCountError(requestError(
    422,
    'prewarehouse_drawing_count_registration_invalid',
    'invalid',
    {
      diagnostics: [
        { code: 'INVALID_ACTUAL_QUANTITY' },
        { code: 'INVALID_ACTUAL_QUANTITY' },
        { code: 'INVALID_ACTUAL_STORAGE_LOCATION' },
        { code: 'LABEL_PHOTO_NOT_USABLE' },
        { code: 'UNKNOWN' },
      ],
    },
  ));
  assert.match(invalid, /登记数据未通过校验/);
  assert.match(invalid, /最多 4 位小数/);
  assert.match(invalid, /实际库位不能为空/);
  assert.match(invalid, /重新拍摄上传/);
  assert.equal(invalid.split('；').length, 3);
  assert.equal(
    describeCountError(requestError(422, 'prewarehouse_drawing_count_registration_invalid')),
    '登记数据未通过校验，请核对实收数量、实际库位和照片后重新提交',
  );
  assert.match(describeCountError(requestError(413, 'file_too_large')), /照片过大/);
  assert.match(describeCountError(requestError(415, 'unsupported_file_type')), /格式不受支持/);
  assert.equal(describeCountError(networkError()), '网络连接失败，请检查网络后重试');
  assert.equal(describeCountError(requestError(403, 'forbidden')), '当前账号没有该仓库的清点权限');
  assert.equal(describeCountError(requestError(500, 'x')), '服务暂时不可用，请稍后重试');
  assert.equal(describeCountError(requestError(409, 'other')), '会话状态已变化，请重新加载当前送货单后重试');

  const already = requestError(409, 'prewarehouse_drawing_count_already_registered');
  const closed = requestError(409, 'prewarehouse_drawing_count_session_closed');
  assert.equal(isAlreadyRegisteredError(already), true);
  assert.equal(isSessionClosedError(closed), true);
  assert.equal(isCountConflictError(already), true);
  assert.equal(isCountConflictError(closed), true);
  assert.equal(isCountConflictError(requestError(409, 'other')), true);
  assert.equal(isCountConflictError(requestError(422, 'x')), false);
  assert.equal(isAlreadyRegisteredError(closed), false);
});

// Permission and list states.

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
    const context = setupPage(backend, { session: { warehouseId: 11, user } });
    assert.equal(context.page.data.canUse, false);
    await context.page.onShow();
    assert.equal(context.page.data.accessError, '当前账号没有该作业权限');
    assert.equal(context.calls.length, 0);
  }
});

test('missing allowed_pages asks /auth/me and sends no drawing read before confirmation', async () => {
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
  assert.equal(context.page.data.deliveryNotes.length, 3);
  assert.equal(context.calls.every((options) => (
    options.path === '/auth/me' || options.path.startsWith('/shipyard/prewarehouse/drawing-counting/')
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

  phase = 'ok';
  await retrying.page.onRetryPermission();
  assert.equal(retrying.page.data.canUse, true);
  assert.equal(retrying.page.data.accessError, '');
  assert.equal(retrying.page.data.permissionLoading, false);
  assert.equal(retrying.page.data.deliveryNotes.length, 3);
  assert.equal(retrying.calls.some(isListGet), true);
});

test('list loading, empty and error states are distinct and the error can retry', async () => {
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

  const failed = setupPage(handler);
  await failed.page.onShow();
  assert.equal(failed.page.data.listLoading, false);
  assert.equal(failed.page.data.deliveryNotes.length, 0);
  assert.equal(failed.page.data.listError, '网络连接失败，请检查网络后重试');
  await failed.page.onRetryList();
  assert.equal(failed.page.data.listError, '');
  assert.equal(failed.page.data.listTotal, 0);
  assert.equal(attempt, 3);
});

test('initial list uses only delivery-notes and shows group progress and closed metadata', async () => {
  const backend = makeBackend();
  const context = await loadList(backend);
  assert.equal(context.calls.length, 1);
  assert.equal(isListGet(context.calls[0]), true);
  assert.equal(context.calls[0].path, `${NOTES_PATH}?warehouse_id=11`);
  assert.equal(context.page.data.listTotal, 3);
  const byNo = new Map(context.page.data.deliveryNotes.map((note) => [note.delivery_note_no, note]));
  assert.equal(byNo.get('DN-NEW').status_label, '未开始');
  assert.equal(byNo.get('DN-NEW').drawing_total, 1);
  assert.equal(byNo.get('DN-NEW').drawing_unregistered, 1);
  assert.equal(byNo.get('DN-NEW').manual_total, 1);
  assert.equal(byNo.get('DN-OPEN').status_label, '登记中');
  assert.equal(byNo.get('DN-OPEN').drawing_total, 6);
  assert.equal(byNo.get('DN-OPEN').drawing_registered, 1);
  assert.equal(byNo.get('DN-OPEN').drawing_unregistered, 5);
  assert.equal(byNo.get('DN-OPEN').manual_total, 3);
  assert.equal(byNo.get('DN-OPEN').manual_registered, 1);
  assert.equal(byNo.get('DN-CLOSED').status_label, '已清点完毕');
  assert.equal(byNo.get('DN-CLOSED').closed_by_text, 'closer-b');
  assert.notEqual(byNo.get('DN-CLOSED').closed_at_text, '—');
  for (const oldField of ['pallet_registered', 'pool_registered', 'line_registered']) {
    assert.equal(Object.hasOwn(byNo.get('DN-OPEN'), oldField), false, oldField);
  }
  assert.equal(context.calls.some((options) => options.path.includes('/prewarehouse/counting/')), false);
});

test('NOT_STARTED opens with POST sessions, locks a duplicate tap, and uses backend groups', async () => {
  const backend = makeBackend();
  const gate = deferred();
  let postCount = 0;
  const handler = (options) => {
    if (options.path === SESSIONS_PATH && methodOf(options) === 'POST') {
      postCount += 1;
      const result = backend(options);
      return gate.promise.then(() => result);
    }
    return backend(options);
  };
  const context = await loadList(handler);
  const first = context.page.onDeliveryNoteTap(eventFor({ note: 'DN-NEW' }));
  assert.equal(context.page.data.opening, true);
  await context.page.onDeliveryNoteTap(eventFor({ note: 'DN-NEW' }));
  assert.equal(postCount, 1);
  gate.resolve();
  await first;
  assert.equal(context.page.data.opening, false);
  assert.equal(context.page.data.activeSessionId, NEW_ID);
  assert.equal(context.page.data.activeDeliveryNoteNo, 'DN-NEW');
  assert.equal(context.page.data.countSession.is_open, true);
  assert.equal(context.page.data.groups.length, 2);
  assert.equal(context.page.data.manualGroups.length, 1);
  const note = context.page.data.deliveryNotes.find((item) => item.delivery_note_no === 'DN-NEW');
  assert.equal(note.status, 'OPEN');
  assert.equal(note.session_id, NEW_ID);
  assert.equal(context.calls.find((options) => options.path === SESSIONS_PATH).data.warehouse_id, 11);
  assert.equal(context.calls.find((options) => options.path === SESSIONS_PATH).data.delivery_note_no, 'DN-NEW');
});

test('OPEN and CLOSED cards load GET session details and CLOSED is readonly', async () => {
  const backend = makeBackend();
  const context = await loadList(backend);
  await openNote(context, 'DN-OPEN');
  assert.equal(context.page.data.activeSessionId, OPEN_ID);
  assert.equal(context.page.data.countSession.is_open, true);
  assert.equal(context.page.data.groups.length, 9);
  assert.equal(context.page.data.manualGroups.length, 3);
  assert.equal(context.calls.some((options) => options.path === SESSIONS_PATH && methodOf(options) === 'POST'), false);
  assert.equal(isSessionGet(context.calls[context.calls.length - 1]), true);

  const closed = await loadList(backend);
  await openNote(closed, 'DN-CLOSED');
  assert.equal(closed.page.data.activeSessionId, CLOSED_ID);
  assert.equal(closed.page.data.countSession.is_closed, true);
  assert.equal(closed.page.data.countSession.status_label, '已清点完毕');
  assert.equal(closed.page.data.countSession.closed_by_text, 'closer-b');
  assert.equal(closed.page.data.selectedGroup, null);
  assert.deepEqual(closed.page.data.draftPhotos, []);
});

test('opening a NOT_STARTED note that became CLOSED returns 409, reloads the list and retry reads readonly detail', async () => {
  const state = makeDefaultState();
  const backend = makeBackend(state);
  let staleOnce = true;
  const handler = (options) => {
    if (
      staleOnce
      && options.path === SESSIONS_PATH
      && methodOf(options) === 'POST'
      && options.data?.delivery_note_no === 'DN-NEW'
    ) {
      staleOnce = false;
      const note = state.notes.find((item) => item.delivery_note_no === 'DN-NEW');
      note.status = 'OPEN';
      note.session_id = STALE_ID;
      note.opened_by = 'someone-else';
      note.opened_at = '2026-12-25T04:00:00Z';
      const groups = state.noteGroups['DN-NEW'];
      state.sessions.set(STALE_ID, {
        session: summarize({ ...clone(note) }, groups),
        groups: clone(groups),
      });
      state.notes[state.notes.findIndex((item) => item.delivery_note_no === 'DN-NEW')] = {
        ...clone(state.sessions.get(STALE_ID).session),
        status: 'CLOSED',
        closed_by: 'other',
        closed_at: '2026-12-25T04:30:00Z',
      };
      state.sessions.get(STALE_ID).session.status = 'CLOSED';
      state.sessions.get(STALE_ID).session.closed_by = 'other';
      state.sessions.get(STALE_ID).session.closed_at = '2026-12-25T04:30:00Z';
      throw requestError(409, 'prewarehouse_drawing_count_session_closed', '已关闭');
    }
    return backend(options);
  };
  const context = await loadList(handler);
  await openNote(context, 'DN-NEW');
  assert.match(context.page.data.openError, /只能查看不能继续操作/);
  assert.equal(context.page.data.activeSessionId, '');
  assert.equal(context.page.data.openRetryNoteNo, 'DN-NEW');
  const corrected = context.page.data.deliveryNotes.find((note) => note.delivery_note_no === 'DN-NEW');
  assert.equal(corrected.status, 'CLOSED');
  assert.equal(corrected.session_id, STALE_ID);
  assert.equal(context.calls.some((options) => (
    isListGet(options) && options.path.includes('warehouse_id=11')
  )), true);

  await context.page.onRetryOpen();
  assert.equal(context.page.data.activeSessionId, STALE_ID);
  assert.equal(context.page.data.countSession.is_closed, true);
  assert.equal(context.page.data.selectedGroup, null);
});

test('open failures show local errors and can retry network and 403 cases', async () => {
  const state = makeDefaultState();
  const backend = makeBackend(state);
  let mode = 'network';
  const handler = async (options) => {
    if (options.path === SESSIONS_PATH && methodOf(options) === 'POST') {
      if (mode === 'network') {
        mode = 'forbidden';
        throw networkError();
      }
      if (mode === 'forbidden') {
        mode = 'ok';
        throw requestError(403, 'forbidden');
      }
    }
    return backend(options);
  };
  const context = await loadList(handler);
  await openNote(context, 'DN-NEW');
  assert.equal(context.page.data.openError, '网络连接失败，请检查网络后重试');
  assert.equal(context.page.data.activeSessionId, '');
  assert.equal(context.page.data.openRetryNoteNo, 'DN-NEW');
  await context.page.onRetryOpen();
  assert.equal(context.page.data.openError, '当前账号没有该仓库的清点权限');
  assert.equal(context.page.data.activeSessionId, '');
  await context.page.onRetryOpen();
  assert.equal(context.page.data.activeSessionId, NEW_ID);
  assert.equal(context.page.data.openError, '');
  assert.equal(context.page.data.countSession.is_open, true);
});

// Automatic label photo entry.

test('photo capture uploads the full original to B154, opens the exact unique drawing group and prefills OCR quantity', async () => {
  const state = makeDefaultState();
  const backend = makeBackend(state);
  const context = await loadList(backend);
  await openNote(context, 'DN-OPEN');
  context.setChooseMedia(async () => ({ tempFiles: [{ tempFilePath: '/tmp/original-label.jpg' }] }));
  await context.page.onTakeLabelPhoto();
  assert.equal(context.chooseCalls.length, 1);
  assert.equal(context.chooseCalls[0].count, 1);
  assert.deepEqual(context.chooseCalls[0].mediaType, ['image']);
  assert.deepEqual(context.chooseCalls[0].sourceType, ['camera']);
  assert.deepEqual(context.chooseCalls[0].sizeType, ['original']);
  assert.equal(context.uploads.length, 1);
  assert.equal(urlOf(context.uploads[0]).pathname, `${SESSIONS_PATH}/${OPEN_ID}/label-photos`);
  assert.equal(context.uploads[0].filePath, '/tmp/original-label.jpg');
  assert.equal(context.calls.some((options) => options.path.includes('label-photos')), false);
  assert.equal(context.page.data.uploading, false);
  assert.equal(context.page.data.uploadError, '');
  assert.equal(context.page.data.draftPhotos.length, 1);
  assert.equal(context.page.data.draftPhotos[0].preview_path, '/tmp/original-label.jpg');
  assert.equal(context.page.data.draftPhotos[0].photo_id, state.photos.keys().next().value);
  assert.equal(context.page.data.selectedGroup.group_kind, 'DRAWING');
  assert.equal(context.page.data.selectedGroup.drawing_no_text, 'DWG-B2');
  assert.equal(context.page.data.selectedGroup.registered, false);
  assert.equal(context.page.data.formQuantity, '5');
  assert.equal(context.page.data.formLocation, '');
  assert.equal(context.page.data.ocrCandidates.length, 0);
  assert.equal(context.page.data.manualDrawingNo, '');
  assert.match(context.page.data.scanMessage, /已打开当前单的图号组 DWG-B2/);
  assert.equal(context.calls.some(isRegistrationCall), false);
});

test('waiting for media or upload locks repeated capture, submit, close and retry', async () => {
  const backend = makeBackend();
  const gate = deferred();
  const originalUpload = backend.handleUpload;
  let uploadCount = 0;
  backend.handleUpload = async (options) => {
    uploadCount += 1;
    const result = await originalUpload(options);
    await gate.promise;
    return result;
  };
  const context = await loadList(backend);
  await openNote(context, 'DN-OPEN');
  const pending = context.page.onTakeLabelPhoto();
  await tick();
  await tick();
  assert.equal(uploadCount, 1);
  assert.equal(context.page.data.uploading, true);
  await context.page.onTakeLabelPhoto();
  await context.page.onRetryUploadPhoto();
  await context.page.onCloseSession();
  await context.page.submitRegistration();
  assert.equal(context.chooseCalls.length, 1);
  assert.equal(uploadCount, 1);
  assert.equal(context.modalCalls.length, 0);
  assert.equal(context.calls.some(isRegistrationCall), false);
  assert.equal(context.calls.some(isCloseCall), false);
  gate.resolve();
  await pending;
  assert.equal(context.page.data.uploading, false);
  assert.equal(context.page.data.selectedGroup.drawing_no_text, 'DWG-B2');
});

test('upload failure keeps earlier photo ids and preview, retry reuses the failed path and appends all photos', async () => {
  const state = makeDefaultState();
  const backend = makeBackend(state);
  const context = await loadList(backend);
  await openNote(context, 'DN-OPEN');
  await takePhoto(context, '/tmp/first-label.jpg');
  assert.equal(context.page.data.draftPhotos.length, 1);
  const firstId = context.page.data.draftPhotos[0].photo_id;
  assert.equal(context.page.data.selectedGroup.drawing_no_text, 'DWG-B2');

  state.uploadOutcomes.push({ error: networkError() });
  await takePhoto(context, '/tmp/second-label.jpg');
  assert.equal(context.page.data.uploading, false);
  assert.equal(context.page.data.uploadError, '网络连接失败，请检查网络后重试');
  assert.equal(context.page.data.pendingPhotoPath, '/tmp/second-label.jpg');
  assert.equal(context.page.data.pendingPhotoPreview, '/tmp/second-label.jpg');
  assert.equal(context.page.data.draftPhotos.length, 1);
  assert.equal(context.page.data.draftPhotos[0].photo_id, firstId);
  assert.equal(context.page.data.draftPhotoPreview, '/tmp/first-label.jpg');
  assert.equal(context.page.data.selectedGroup.drawing_no_text, 'DWG-B2');
  assert.equal(context.page.data.formQuantity, '5');
  const chooseCount = context.chooseCalls.length;
  assert.equal(chooseCount, 2);

  await context.page.onRetryUploadPhoto();
  assert.equal(context.chooseCalls.length, chooseCount);
  assert.equal(context.uploads.length, 3);
  assert.equal(context.uploads[2].filePath, '/tmp/second-label.jpg');
  assert.equal(context.page.data.uploading, false);
  assert.equal(context.page.data.uploadError, '');
  assert.equal(context.page.data.pendingPhotoPath, '');
  assert.equal(context.page.data.draftPhotos.length, 2);
  assert.equal(context.page.data.draftPhotos[0].photo_id, firstId);
  assert.notEqual(context.page.data.draftPhotos[1].photo_id, firstId);
  assert.equal(context.page.data.draftPhotoPreview, '/tmp/second-label.jpg');
  assert.equal(context.page.data.selectedGroup.drawing_no_text, 'DWG-B2');
});

test('OCR failure, UNREADABLE, unknown status and unknown fields do not block or lose the uploaded photo', async () => {
  const outcomes = [
    { recognition: { status: 'FAILED', fields: null } },
    { recognition: { status: 'UNREADABLE', fields: {} } },
    { recognition: { status: 'NEW_STATUS', fields: { drawing_no: { bad: true }, extra: 'ignored' } } },
    { recognition: null },
  ];
  for (const outcome of outcomes) {
    const state = makeDefaultState();
    const backend = makeBackend(state);
    state.uploadOutcomes.push(outcome);
    const context = await loadList(backend);
    await openNote(context, 'DN-OPEN');
    await takePhoto(context, '/tmp/unreadable.jpg');
    assert.equal(context.page.data.uploading, false);
    assert.equal(context.page.data.uploadError, '');
    assert.equal(context.page.data.draftPhotos.length, 1);
    assert.equal(context.page.data.draftPhotos[0].preview_path, '/tmp/unreadable.jpg');
    assert.equal(state.photos.size, 1);
    assert.equal(context.page.data.selectedGroup, null);
    assert.equal(context.page.data.ocrCandidates.length, 0);
    assert.match(context.page.data.scanMessage, /手工输入图号|无图号物资/);
    assert.equal(context.calls.some(isRegistrationCall), false);
  }
});

test('page matching never falls back to case-insensitive, partial, pallet or item-name matching', async () => {
  for (const drawingNo of ['dwg-c3', 'DWG-B', 'P-200', '乙法兰', 'DWG-A']) {
    const state = makeDefaultState();
    const backend = makeBackend(state);
    state.uploadOutcomes.push({
      recognition: {
        status: 'OK',
        fields: {
          drawing_no: drawingNo,
          item_name: 'DWG-B2',
          pallet_no: 'P-200',
          label_quantity: '7',
        },
      },
    });
    const context = await loadList(backend);
    await openNote(context, 'DN-OPEN');
    await takePhoto(context);
    assert.equal(context.page.data.draftPhotos.length, 1, drawingNo);
    assert.equal(context.page.data.selectedGroup, null, drawingNo);
    assert.equal(context.page.data.ocrCandidates.length, 0, drawingNo);
    assert.match(context.page.data.scanMessage, /没找到该图号|未识别到有效图号/, drawingNo);
  }
});

test('multiple exact drawing matches list only same-drawing current groups; tapping a candidate opens its form with quantity', async () => {
  const state = makeDefaultState();
  const backend = makeBackend(state);
  state.uploadOutcomes.push({
    recognition: {
      status: 'OK',
      fields: { drawing_no: '  DWG-A1 ', label_quantity: '7', pallet_no: 'P-100' },
    },
  });
  const context = await loadList(backend);
  await openNote(context, 'DN-OPEN');
  await takePhoto(context);
  assert.equal(context.page.data.selectedGroup, null);
  assert.equal(context.page.data.ocrCandidates.length, 2);
  assert.deepEqual(
    context.page.data.ocrCandidates.map((group) => group.ship_no),
    ['H-OPEN', 'H-OPEN-SECOND'],
  );
  assert.equal(context.page.data.ocrCandidates.every((group) => group.drawing_no === 'DWG-A1'), true);
  assert.equal(context.page.data.draftPhotos.length, 1);
  assert.match(context.page.data.scanMessage, /2 个同图号组/);

  const target = context.page.data.ocrCandidates[1];
  context.page.onCandidateTap(eventFor({ key: target.key }));
  assert.equal(context.page.data.selectedGroupKey, target.key);
  assert.equal(context.page.data.selectedGroup.ship_no, 'H-OPEN-SECOND');
  assert.equal(context.page.data.formQuantity, '7');
  assert.equal(context.page.data.draftPhotos.length, 1);
  assert.equal(context.page.data.ocrCandidates.length, 0);
  assert.equal(context.page.data.candidateDrawingNo, '');
});

test('zero match keeps the photo and manual drawing fallback opens exact unique or multiple current groups', async () => {
  const state2 = makeDefaultState();
  const backend2 = makeBackend(state2);
  state2.uploadOutcomes.push({
    recognition: { status: 'OK', fields: { drawing_no: 'NOT-IN-NOTE', label_quantity: '8' } },
  });
  const second = await loadList(backend2);
  await openNote(second, 'DN-OPEN');
  await takePhoto(second, '/tmp/missing.jpg');
  assert.equal(second.page.data.selectedGroup, null);
  assert.equal(second.page.data.draftPhotos.length, 1);
  assert.match(second.page.data.scanMessage, /本单没找到该图号“NOT-IN-NOTE”/);
  second.page.onManualDrawingInput(eventFor({}, { value: ' NOT-IN-NOTE ' }));
  second.page.onManualDrawingConfirm();
  assert.equal(second.page.data.manualDrawingError, '本单没找到该图号');
  assert.equal(second.page.data.selectedGroup, null);
  assert.equal(second.page.data.draftPhotos.length, 1);

  second.page.onManualDrawingInput(eventFor({}, { value: '  DWG-B2  ' }));
  second.page.onManualDrawingConfirm();
  assert.equal(second.page.data.selectedGroup.drawing_no_text, 'DWG-B2');
  assert.equal(second.page.data.formQuantity, '8');
  assert.equal(second.page.data.draftPhotos.length, 1);
  assert.equal(second.page.data.manualDrawingNo, '');
  assert.equal(second.page.data.manualDrawingError, '');

  const state3 = makeDefaultState();
  const backend3 = makeBackend(state3);
  state3.uploadOutcomes.push({
    recognition: { status: 'UNREADABLE', fields: { label_quantity: '2' } },
  });
  const third = await loadList(backend3);
  await openNote(third, 'DN-OPEN');
  await takePhoto(third, '/tmp/unclear.jpg');
  third.page.onManualDrawingInput(eventFor({}, { value: 'DWG-A1' }));
  third.page.onManualDrawingConfirm();
  assert.equal(third.page.data.selectedGroup, null);
  assert.equal(third.page.data.ocrCandidates.length, 2);
  assert.equal(third.page.data.ocrCandidates.every((group) => group.drawing_no === 'DWG-A1'), true);
  assert.equal(third.page.data.draftPhotos.length, 1);
  assert.match(third.page.data.scanMessage, /2 个同图号组/);
});

test('uploading while an editable group is open stays on that group, appends photos and only prefills blank quantity', async () => {
  const state = makeDefaultState();
  const backend = makeBackend(state);
  const context = await loadList(backend);
  await openEditableB2(context);
  assert.equal(context.page.data.formQuantity, '5');
  context.page.onFormQuantityInput(eventFor({}, { value: '9' }));
  state.uploadOutcomes.push({
    recognition: { status: 'OK', fields: { drawing_no: 'DWG-A1', label_quantity: '3' } },
  });
  await takePhoto(context, '/tmp/extra-for-current.jpg');
  assert.equal(context.page.data.selectedGroup.drawing_no_text, 'DWG-B2');
  assert.equal(context.page.data.formQuantity, '9');
  assert.equal(context.page.data.draftPhotos.length, 2);
  assert.equal(context.page.data.draftPhotos[1].preview_path, '/tmp/extra-for-current.jpg');
  assert.match(context.page.data.scanMessage, /照片已加入当前登记/);
  assert.equal(context.page.data.ocrCandidates.length, 0);

  context.page.onFormQuantityInput(eventFor({}, { value: '' }));
  state.uploadOutcomes.push({
    recognition: { status: 'OK', fields: { drawing_no: 'DWG-A1', label_quantity: '4.25' } },
  });
  await takePhoto(context, '/tmp/extra-blank.jpg');
  assert.equal(context.page.data.selectedGroup.drawing_no_text, 'DWG-B2');
  assert.equal(context.page.data.formQuantity, '4.25');
  assert.equal(context.page.data.draftPhotos.length, 3);
});

// Registration and conflict handling.

test('missing or invalid group form fields are marked locally and send no POST', async () => {
  const backend = makeBackend();
  const context = await loadList(backend);
  await openNote(context, 'DN-OPEN');
  const manual = context.page.data.manualGroups.find((group) => !group.registered);
  context.page.onManualGroupTap(eventFor({ key: manual.key }));
  assert.equal(context.page.data.selectedGroup.group_kind, 'MANUAL');
  context.page.onFormQuantityInput(eventFor({}, { value: '' }));
  context.page.onFormLocationInput(eventFor({}, { value: '   ' }));
  await context.page.submitRegistration();
  assert.equal(context.page.data.quantityError, '请填写实收数量');
  assert.equal(context.page.data.locationError, '请填写实际库位');
  assert.equal(context.page.data.photoError, '请至少上传一张本组整张吊牌照片');
  assert.match(context.page.data.formError, /请修正/);
  assert.equal(context.calls.some(isRegistrationCall), false);

  const drawing = context.page.data.groups.find((group) => group.drawing_no === 'DWG-B2');
  context.page.onCancelSelection();
  context.page.onManualGroupTap(eventFor({ key: manual.key }));
  await context.page.submitRegistration();
  assert.equal(context.page.data.photoError, '请至少上传一张本组整张吊牌照片');
  assert.equal(context.calls.some(isRegistrationCall), false);

  await openNote(context, 'DN-OPEN');
  await openEditableB2(context);
  context.page.onFormLocationInput(eventFor({}, { value: 'A-01' }));
  for (const invalid of ['-1', '1.23456', '99999999999999.99999', 'abc']) {
    context.page.onFormQuantityInput(eventFor({}, { value: invalid }));
    await context.page.submitRegistration();
    assert.match(context.page.data.quantityError, /实收数量须为不超过/, invalid);
  }
  assert.equal(context.calls.some(isRegistrationCall), false);
  assert.equal(context.page.data.draftPhotos.length, 1);
  assert.equal(drawing.registered, false);
});

test('DRAWING submit sends one group total and all photo ids, locks duplicate submits and resets to scan', async () => {
  const state = makeDefaultState();
  const backendBase = makeBackend(state);
  const gate = deferred();
  let regCount = 0;
  const handler = async (options) => {
    if (isRegistrationCall(options)) {
      regCount += 1;
      const result = backendBase(options);
      await gate.promise;
      return result;
    }
    return backendBase(options);
  };
  handler.handleUpload = backendBase.handleUpload;
  const context = await loadList(handler);
  await openEditableB2(context);
  state.uploadOutcomes.push({
    recognition: { status: 'OK', fields: { drawing_no: 'DWG-B2', label_quantity: '99' } },
  });
  await takePhoto(context, '/tmp/b2-second.jpg');
  assert.equal(context.page.data.draftPhotos.length, 2);
  const photoIds = context.page.data.draftPhotos.map((photo) => photo.photo_id);
  fillDraft(context, { quantity: ' 3.5000 ', location: ' A-01 ' });
  const pending = context.page.submitRegistration();
  assert.equal(context.page.data.submitting, true);
  await context.page.submitRegistration();
  await context.page.onCloseSession();
  await context.page.onTakeLabelPhoto();
  assert.equal(regCount, 1);
  assert.equal(context.modalCalls.length, 0);
  gate.resolve();
  await pending;
  assert.equal(context.page.data.submitting, false);
  const regCall = context.calls.find(isRegistrationCall);
  assert.equal(urlOf(regCall).pathname, `${SESSIONS_PATH}/${OPEN_ID}/registrations`);
  assert.deepEqual(regCall.data, {
    group_kind: 'DRAWING',
    ship_no: 'H-OPEN',
    drawing_no: 'DWG-B2',
    actual_quantity: '3.5000',
    actual_storage_location: 'A-01',
    label_photo_ids: photoIds,
  });
  assert.equal(context.page.data.selectedGroup, null);
  assert.equal(context.page.data.formQuantity, '');
  assert.equal(context.page.data.formLocation, '');
  assert.deepEqual(context.page.data.draftPhotos, []);
  assert.equal(context.page.data.ocrCandidates.length, 0);
  assert.match(context.page.data.registrationSuccess, /已实时计入在库/);
  assert.equal(context.page.data.countSession.drawing_registered, 2);
  assert.equal(context.page.data.groups.find((group) => group.drawing_no === 'DWG-B2').registered, true);
  const updatedNote = context.page.data.deliveryNotes.find((note) => note.delivery_note_no === 'DN-OPEN');
  assert.equal(updatedNote.drawing_registered, 2);
  const photos = [...state.photos.values()];
  assert.equal(photos.every((photo) => Boolean(photo.record_id)), true);
  assert.equal(photos.length, 2);
});

test('MANUAL submit uses item_name only, accepts zero, keeps a selected editable group during photo upload and shows readonly afterwards', async () => {
  const state = makeDefaultState();
  const backend = makeBackend(state);
  const context = await loadList(backend);
  await openNote(context, 'DN-OPEN');
  const manual = context.page.data.manualGroups.find((group) => group.item_name === '无图号法兰');
  context.page.onManualGroupTap(eventFor({ key: manual.key }));
  assert.equal(context.page.data.selectedGroup.group_kind, 'MANUAL');
  context.page.onFormQuantityInput(eventFor({}, { value: '0' }));
  context.page.onFormLocationInput(eventFor({}, { value: ' MAN-01 ' }));
  await context.page.submitRegistration();
  assert.equal(context.page.data.photoError, '请至少上传一张本组整张吊牌照片');
  assert.equal(context.calls.some(isRegistrationCall), false);

  await takePhoto(context, '/tmp/manual-label.jpg');
  assert.equal(context.page.data.selectedGroup.group_kind, 'MANUAL');
  assert.equal(context.page.data.selectedGroup.item_name_text, '无图号法兰');
  assert.equal(context.page.data.formQuantity, '0');
  assert.equal(context.page.data.draftPhotos.length, 1);
  const photoId = context.page.data.draftPhotos[0].photo_id;
  await context.page.submitRegistration();
  const regCall = context.calls.find(isRegistrationCall);
  assert.deepEqual(regCall.data, {
    group_kind: 'MANUAL',
    ship_no: 'H-OPEN',
    item_name: '无图号法兰',
    actual_quantity: '0',
    actual_storage_location: 'MAN-01',
    label_photo_ids: [photoId],
  });
  assert.equal(Object.hasOwn(regCall.data, 'drawing_no'), false);
  assert.equal(context.page.data.selectedGroup, null);
  assert.equal(context.page.data.draftPhotos.length, 0);
  assert.equal(context.page.data.registrationSuccess, '登记成功。本次实收已实时计入在库。');
  const registeredManual = context.page.data.manualGroups.find((group) => group.item_name === '无图号法兰');
  assert.equal(registeredManual.registered, true);
  assert.equal(registeredManual.registration.actual_quantity_text, '0');
  assert.equal(registeredManual.registration.actual_storage_location_text, 'MAN-01');
  const registeredDrawing = context.page.data.groups.find((group) => group.drawing_no === 'DWG-C3');
  context.page.onManualGroupTap(eventFor({ key: registeredDrawing.key }));
  assert.equal(context.page.data.selectedGroup, null);
  context.page.onManualGroupTap(eventFor({ key: registeredManual.key }));
  assert.equal(context.page.data.selectedGroup.registered, true);
  assert.equal(context.page.data.selectedGroup.registration.photo_count, 1);
  assert.equal(context.page.data.selectedGroup.registration.actual_quantity_text, '0');
  const before = context.calls.filter(isRegistrationCall).length;
  await context.page.submitRegistration();
  assert.equal(context.calls.filter(isRegistrationCall).length, before);
});

test('422 validation failure keeps the selected draft and every uploaded photo without resync', async () => {
  const state = makeDefaultState();
  const backend = makeBackend(state);
  const context = await loadList(backend);
  await openEditableB2(context);
  state.uploadOutcomes.push({
    recognition: { status: 'OK', fields: { drawing_no: 'DWG-B2', label_quantity: '5' } },
  });
  await takePhoto(context, '/tmp/b2-keep-2.jpg');
  const ids = context.page.data.draftPhotos.map((photo) => photo.photo_id);
  fillDraft(context, { quantity: '2.5', location: ' A-02 ' });
  state.registrationOutcomes.push(requestError(
    422,
    'prewarehouse_drawing_count_registration_invalid',
    'invalid',
    { diagnostics: [{ code: 'INVALID_ACTUAL_STORAGE_LOCATION' }] },
  ));
  const sessionGetsBefore = context.calls.filter(isSessionGet).length;
  await context.page.submitRegistration();
  assert.match(context.page.data.submitError, /实际库位不能为空/);
  assert.equal(context.page.data.submitting, false);
  assert.equal(context.page.data.sessionStale, false);
  assert.equal(context.page.data.selectedGroup.drawing_no_text, 'DWG-B2');
  assert.equal(context.page.data.formQuantity, '2.5');
  assert.equal(context.page.data.formLocation, ' A-02 ');
  assert.deepEqual(context.page.data.draftPhotos.map((photo) => photo.photo_id), ids);
  assert.equal(context.calls.filter(isSessionGet).length, sessionGetsBefore);
});

test('network failure on registration preserves input and photos, then retry succeeds once', async () => {
  const state = makeDefaultState();
  const backend = makeBackend(state);
  const context = await loadList(backend);
  await openEditableB2(context);
  const ids = context.page.data.draftPhotos.map((photo) => photo.photo_id);
  fillDraft(context, { quantity: '6', location: ' A-03 ' });
  state.registrationOutcomes.push(networkError());
  await context.page.submitRegistration();
  assert.equal(context.page.data.submitError, '网络连接失败，请检查网络后重试');
  assert.equal(context.page.data.submitting, false);
  assert.equal(context.page.data.selectedGroup.drawing_no_text, 'DWG-B2');
  assert.equal(context.page.data.formQuantity, '6');
  assert.equal(context.page.data.formLocation, ' A-03 ');
  assert.deepEqual(context.page.data.draftPhotos.map((photo) => photo.photo_id), ids);
  assert.equal(context.page.data.sessionStale, false);
  await context.page.submitRegistration();
  assert.equal(context.page.data.submitError, '');
  assert.equal(context.page.data.selectedGroup, null);
  assert.equal(context.page.data.countSession.drawing_registered, 2);
  assert.equal(context.page.data.registrationSuccess, '登记成功。本次实收已实时计入在库。');
  assert.equal(context.calls.filter(isRegistrationCall).length, 2);
});

test('409 already registered resyncs to readonly registration and blocks blind resubmit', async () => {
  const state = makeDefaultState();
  const backend = makeBackend(state);
  const context = await loadList(backend);
  await openEditableB2(context);
  fillDraft(context, { quantity: '6', location: 'A-04' });
  registerGroupDirect(state, OPEN_ID, (group) => (
    group.group_kind === 'DRAWING' && group.drawing_no === 'DWG-B2'
  ), { actual_quantity: '4.2500', actual_storage_location: 'C-04' });
  await context.page.submitRegistration();
  assert.equal(context.page.data.sessionStale, false);
  assert.equal(context.page.data.selectedGroup.registered, true);
  assert.equal(context.page.data.selectedGroup.registration.actual_quantity_text, '4.25');
  assert.equal(context.page.data.selectedGroup.registration.actual_storage_location_text, 'C-04');
  assert.equal(context.page.data.formQuantity, '');
  assert.equal(context.page.data.formLocation, '');
  assert.deepEqual(context.page.data.draftPhotos, []);
  assert.equal(context.page.data.submitError, '');
  assert.equal(context.calls.filter(isRegistrationCall).length, 1);
  const gets = context.calls.filter(isSessionGet).length;
  await context.page.submitRegistration();
  await context.page.submitRegistration();
  assert.equal(context.calls.filter(isRegistrationCall).length, 1);
  assert.equal(context.calls.filter(isSessionGet).length, gets);
  assert.equal(context.page.data.selectedGroup.registered, true);
});

test('409 session closed with failed resync keeps stale draft blocked, then explicit reload turns it readonly', async () => {
  const state = makeDefaultState();
  const backend = makeBackend(state);
  const context = await loadList(backend);
  await openEditableB2(context);
  const ids = context.page.data.draftPhotos.map((photo) => photo.photo_id);
  fillDraft(context, { quantity: '5', location: 'A-05' });
  closeDirect(state, OPEN_ID);
  state.failNextSessionGet = networkError();
  await context.page.submitRegistration();
  assert.equal(context.page.data.submitting, false);
  assert.equal(context.page.data.sessionStale, true);
  assert.equal(context.page.data.sessionError, '网络连接失败，请检查网络后重试');
  assert.equal(context.page.data.selectedGroup.registered, false);
  assert.equal(context.page.data.formQuantity, '5');
  assert.equal(context.page.data.formLocation, 'A-05');
  assert.deepEqual(context.page.data.draftPhotos.map((photo) => photo.photo_id), ids);
  assert.match(context.page.data.submitError, /清点完毕/);
  const regCalls = context.calls.filter(isRegistrationCall).length;
  await context.page.submitRegistration();
  await context.page.onTakeLabelPhoto();
  await context.page.onCloseSession();
  assert.equal(context.calls.filter(isRegistrationCall).length, regCalls);
  assert.equal(context.uploads.length, 1);
  assert.equal(context.modalCalls.length, 0);

  await context.page.onRetrySession();
  assert.equal(context.page.data.sessionStale, false);
  assert.equal(context.page.data.sessionError, '');
  assert.equal(context.page.data.countSession.is_closed, true);
  assert.equal(context.page.data.selectedGroup.registered, false);
  assert.equal(context.page.data.formQuantity, '');
  assert.equal(context.page.data.formLocation, '');
  assert.deepEqual(context.page.data.draftPhotos, []);
  assert.equal(context.page.data.selectedGroup.drawing_no_text, 'DWG-B2');
});

test('409 session closed with successful resync returns readonly immediately and disables further operations', async () => {
  const state = makeDefaultState();
  const backend = makeBackend(state);
  const context = await loadList(backend);
  await openEditableB2(context);
  fillDraft(context, { quantity: '5', location: 'A-06' });
  closeDirect(state, OPEN_ID);
  await context.page.submitRegistration();
  assert.equal(context.page.data.sessionStale, false);
  assert.equal(context.page.data.countSession.is_closed, true);
  assert.equal(context.page.data.countSession.closed_by_text, 'closer-a');
  assert.equal(context.page.data.selectedGroup.registered, false);
  assert.equal(context.page.data.formQuantity, '');
  assert.equal(context.page.data.formLocation, '');
  assert.deepEqual(context.page.data.draftPhotos, []);
  assert.equal(context.page.data.submitError, '');
  const before = context.calls.filter(isRegistrationCall).length;
  await context.page.submitRegistration();
  await context.page.onCloseSession();
  assert.equal(context.calls.filter(isRegistrationCall).length, before);
  assert.equal(context.modalCalls.length, 0);
});

// Refresh, close and race isolation.

test('pull-down refresh preserves an editable draft, then reflects external registration and external close as readonly', async () => {
  const state = makeDefaultState();
  const backend = makeBackend(state);
  const context = await loadList(backend);
  await openEditableB2(context);
  fillDraft(context, { quantity: '8', location: ' LOC-8 ' });
  const ids = context.page.data.draftPhotos.map((photo) => photo.photo_id);
  await context.page.onPullDownRefresh();
  assert.equal(context.stopPullDownCount(), 1);
  assert.equal(context.page.data.sessionRefreshing, false);
  assert.equal(context.page.data.formQuantity, '8');
  assert.equal(context.page.data.formLocation, ' LOC-8 ');
  assert.deepEqual(context.page.data.draftPhotos.map((photo) => photo.photo_id), ids);
  assert.equal(context.page.data.selectedGroup.drawing_no_text, 'DWG-B2');

  registerGroupDirect(state, OPEN_ID, (group) => (
    group.group_kind === 'DRAWING' && group.drawing_no === 'DWG-B2'
  ), { actual_quantity: '8.0000', actual_storage_location: 'LOC-8' });
  await context.page.onPullDownRefresh();
  assert.equal(context.stopPullDownCount(), 2);
  assert.equal(context.page.data.sessionStale, false);
  assert.equal(context.page.data.selectedGroup.registered, true);
  assert.equal(context.page.data.selectedGroup.registration.actual_quantity_text, '8');
  assert.equal(context.page.data.formQuantity, '');
  assert.deepEqual(context.page.data.draftPhotos, []);

  context.page.onCancelSelection();
  closeDirect(state, OPEN_ID);
  await context.page.onPullDownRefresh();
  assert.equal(context.page.data.countSession.is_closed, true);
  assert.equal(context.page.data.selectedGroup, null);
  assert.equal(context.page.data.manualGroups.length, 3);
});

test('close confirmation carries live-in-stock and lock wording; cancel sends no POST, confirm closes readonly once', async () => {
  const state = makeDefaultState();
  const backend = makeBackend(state);
  const context = await loadList(backend);
  await openNote(context, 'DN-OPEN');
  context.setModalResponder({ confirm: false, cancel: true });
  await context.page.onCloseSession();
  assert.equal(context.modalCalls.length, 1);
  assert.equal(context.modalCalls[0].title, '标记清点完毕');
  assert.match(context.modalCalls[0].content, /已登记数据已经实时在库/);
  assert.match(context.modalCalls[0].content, /不能重开/);
  assert.match(context.modalCalls[0].content, /齐套结算/);
  assert.match(context.modalCalls[0].content, /未登记图号组 5 组/);
  assert.match(context.modalCalls[0].content, /无图号物资 2 组/);
  assert.equal(context.page.data.closePromptOpen, false);
  assert.equal(context.calls.some(isCloseCall), false);
  assert.equal(context.page.data.countSession.is_open, true);

  context.setModalResponder({ confirm: true });
  await context.page.onCloseSession();
  assert.equal(context.calls.filter(isCloseCall).length, 1);
  assert.equal(context.page.data.closing, false);
  assert.equal(context.page.data.countSession.is_closed, true);
  assert.equal(context.page.data.countSession.closed_by_text, 'tester');
  assert.notEqual(context.page.data.countSession.closed_at_text, '—');
  assert.equal(context.page.data.selectedGroup, null);
  assert.deepEqual(context.page.data.draftPhotos, []);
  assert.equal(context.page.data.ocrCandidates.length, 0);
  const updated = context.page.data.deliveryNotes.find((note) => note.delivery_note_no === 'DN-OPEN');
  assert.equal(updated.status, 'CLOSED');
  const closeRequests = context.calls.filter(isCloseCall).length;
  await context.page.onCloseSession();
  assert.equal(context.calls.filter(isCloseCall).length, closeRequests);
});

test('already_closed close response is applied idempotently without reopening', async () => {
  const state = makeDefaultState();
  const backend = makeBackend(state);
  const context = await loadList(backend);
  await openNote(context, 'DN-OPEN');
  closeDirect(state, OPEN_ID);
  await context.page.onCloseSession();
  assert.equal(context.page.data.countSession.is_closed, true);
  assert.equal(context.page.data.countSession.closed_by_text, 'closer-a');
  assert.equal(context.page.data.activeSessionId, OPEN_ID);
  assert.equal(context.page.data.selectedGroup, null);
  assert.equal(context.page.data.submitError, '');
  assert.equal(context.page.data.registrationSuccess, '');
});

test('close network failure keeps OPEN and retry closes; close 409 resyncs after failed refresh stays stale', async () => {
  const state = makeDefaultState();
  const backend = makeBackend(state);
  const context = await loadList(backend);
  await openNote(context, 'DN-OPEN');
  state.closeOutcomes.push(networkError());
  await context.page.onCloseSession();
  assert.equal(context.page.data.closing, false);
  assert.equal(context.page.data.closeError, '网络连接失败，请检查网络后重试');
  assert.equal(context.page.data.countSession.is_open, true);
  assert.equal(context.page.data.sessionStale, false);

  state.registrationOutcomes.length = 0;
  state.closeOutcomes.length = 0;
  state.failNextSessionGet = networkError();
  state.sessions.get(OPEN_ID).session.status = 'CLOSED';
  // The page still believes the session is OPEN, so its confirm POST reaches
  // the backend and receives a 409 if the backend reports the changed state.
  const originalHandler = backend;
  const conflictBackend = async (options) => {
    if (isCloseCall(options)) {
      throw requestError(409, 'prewarehouse_drawing_count_session_closed', '已关闭');
    }
    return originalHandler(options);
  };
  conflictBackend.handleUpload = backend.handleUpload;
  context.setHandler(conflictBackend);
  await context.page.onCloseSession();
  assert.equal(context.page.data.closing, false);
  assert.equal(context.page.data.sessionStale, true);
  assert.equal(context.page.data.sessionError, '网络连接失败，请检查网络后重试');
  assert.equal(context.page.data.countSession.is_open, true);
  await context.page.onCloseSession();
  assert.equal(context.calls.filter(isCloseCall).length, 2);
  await context.page.onRetrySession();
  assert.equal(context.page.data.sessionStale, false);
  assert.equal(context.page.data.countSession.is_closed, true);
  assert.equal(context.page.data.selectedGroup, null);
});

test('late list and late session GET responses cannot overwrite a newly selected warehouse', async () => {
  const warehouse11 = deferred();
  const state = makeDefaultState();
  const backend = makeBackend(state);
  let call11 = 0;
  let call12 = 0;
  const handler = async (options) => {
    if (isListGet(options)) {
      const warehouseId = Number(urlOf(options).searchParams.get('warehouse_id'));
      if (warehouseId === 11) {
        call11 += 1;
        if (call11 === 1) return warehouse11.promise;
      } else {
        call12 += 1;
        return {
          warehouse_id: 12,
          delivery_notes: [{
            warehouse_id: 12,
            delivery_note_no: 'DN-W12',
            session_id: null,
            status: 'NOT_STARTED',
            ship_nos: ['H-W12'],
            drawing_total: 0,
            drawing_registered: 0,
            drawing_unregistered: 0,
            manual_total: 0,
            manual_registered: 0,
            manual_unregistered: 0,
            line_total: 0,
          }],
          total: 1,
        };
      }
    }
    return backend(options);
  };
  const context = setupPage(handler);
  const staleLoad = context.page.onShow();
  assert.equal(context.page.data.listLoading, true);
  context.setSession({ ...ACCESS, warehouseId: 12 });
  await context.page.onShow();
  assert.equal(context.page.data.warehouseId, '12');
  assert.equal(context.page.data.deliveryNotes.length, 1);
  assert.equal(context.page.data.deliveryNotes[0].delivery_note_no, 'DN-W12');
  warehouse11.resolve({ warehouse_id: 11, delivery_notes: state.notes, total: 3 });
  await staleLoad;
  assert.equal(context.page.data.warehouseId, '12');
  assert.equal(context.page.data.deliveryNotes.length, 1);
  assert.equal(context.page.data.deliveryNotes[0].delivery_note_no, 'DN-W12');
  assert.equal(call12, 1);

  const context2 = await loadList(backend);
  await openNote(context2, 'DN-OPEN');
  const staleRefresh = deferred();
  context2.setHandler((options) => {
    if (isSessionGet(options)) return staleRefresh.promise;
    return backend(options);
  });
  const pendingRefresh = context2.page.onPullDownRefresh();
  assert.equal(context2.page.data.sessionRefreshing, true);
  context2.setSession({ ...ACCESS, warehouseId: 12 });
  await context2.page.onShow();
  assert.equal(context2.page.data.warehouseId, '12');
  assert.equal(context2.page.data.activeSessionId, '');
  assert.equal(context2.page.data.groups.length, 0);
  staleRefresh.resolve({ session: state.sessions.get(OPEN_ID).session, groups: state.sessions.get(OPEN_ID).groups });
  await pendingRefresh;
  assert.equal(context2.page.data.warehouseId, '12');
  assert.equal(context2.page.data.activeSessionId, '');
  assert.equal(context2.page.data.groups.length, 0);
});

test('late chooseMedia, upload/OCR and retry results after a warehouse change are ignored', async () => {
  const state = makeDefaultState();
  const backend = makeBackend(state);
  const context = await loadList(backend);
  await openNote(context, 'DN-OPEN');

  const chooseGate = deferred();
  context.setChooseMedia(() => chooseGate.promise);
  const pendingChoose = context.page.onTakeLabelPhoto();
  assert.equal(context.page.data.uploading, true);
  context.setSession({ ...ACCESS, warehouseId: 12 });
  await context.page.onShow();
  assert.equal(context.page.data.warehouseId, '12');
  assert.equal(context.page.data.activeSessionId, '');
  chooseGate.resolve({ tempFiles: [{ tempFilePath: '/tmp/late-choose.jpg' }] });
  await pendingChoose;
  assert.equal(context.uploads.length, 0);
  assert.equal(context.page.data.uploading, false);
  assert.equal(context.page.data.draftPhotos.length, 0);
  assert.equal(context.page.data.groups.length, 0);

  state.uploadOutcomes.length = 0;
  const uploadGate = deferred();
  const originalUpload = backend.handleUpload;
  let gated = false;
  backend.handleUpload = async (options) => {
    const result = await originalUpload(options);
    if (!gated) {
      gated = true;
      await uploadGate.promise;
    }
    return result;
  };
  context.setSession(ACCESS);
  await context.page.onShow();
  await openNote(context, 'DN-OPEN');
  context.setChooseMedia(async () => ({ tempFiles: [{ tempFilePath: '/tmp/late-upload.jpg' }] }));
  const pendingUpload = context.page.onTakeLabelPhoto();
  await tick();
  await tick();
  assert.equal(context.page.data.uploading, true);
  context.setSession({ ...ACCESS, warehouseId: 13 });
  await context.page.onShow();
  assert.equal(context.page.data.warehouseId, '13');
  assert.equal(context.page.data.activeSessionId, '');
  uploadGate.resolve();
  await pendingUpload;
  assert.equal(context.page.data.warehouseId, '13');
  assert.equal(context.page.data.activeSessionId, '');
  assert.equal(context.page.data.draftPhotos.length, 0);
  assert.equal(context.page.data.selectedGroup, null);
  assert.equal(context.page.data.groups.length, 0);
  assert.equal(context.page.data.uploading, false);
});

test('late registration and close responses cannot overwrite a newer warehouse list', async () => {
  const state = makeDefaultState();
  const backend = makeBackend(state);

  const regGate = deferred();
  let mutateResult;
  let gateArmed = false;
  const original = backend.handleUpload;
  const handler = async (options) => {
    if (isRegistrationCall(options) && !gateArmed) {
      gateArmed = true;
      mutateResult = backend(options);
      await regGate.promise;
      return mutateResult;
    }
    return backend(options);
  };
  handler.handleUpload = original;
  const context = await loadList(handler);
  await openEditableB2(context);
  fillDraft(context, { quantity: '3', location: 'LOC-3' });
  const pendingReg = context.page.submitRegistration();
  await tick();
  await tick();
  assert.equal(gateArmed, true);
  assert.equal(context.page.data.submitting, true);
  context.setSession({ ...ACCESS, warehouseId: 12 });
  await context.page.onShow();
  assert.equal(context.page.data.warehouseId, '12');
  assert.equal(context.page.data.activeSessionId, '');
  regGate.resolve();
  await pendingReg;
  assert.equal(context.page.data.warehouseId, '12');
  assert.equal(context.page.data.activeSessionId, '');
  assert.equal(context.page.data.groups.length, 0);
  assert.equal(context.page.data.draftPhotos.length, 0);
  assert.equal(context.page.data.registrationSuccess, '');

  const closeGate = deferred();
  let closeArmed = false;
  const closeState = makeDefaultState();
  const closeBackend = makeBackend(closeState);
  const closeHandler = async (options) => {
    if (isCloseCall(options) && !closeArmed) {
      closeArmed = true;
      const result = await closeBackend(options);
      await closeGate.promise;
      return result;
    }
    return closeBackend(options);
  };
  closeHandler.handleUpload = closeBackend.handleUpload;
  const closeRace = await loadList(closeHandler);
  await openNote(closeRace, 'DN-OPEN');
  const pendingClose = closeRace.page.onCloseSession();
  await tick();
  await tick();
  assert.equal(closeArmed, true);
  assert.equal(closeRace.page.data.closing, true);
  closeRace.setSession({ ...ACCESS, warehouseId: 12 });
  await closeRace.page.onShow();
  assert.equal(closeRace.page.data.warehouseId, '12');
  assert.equal(closeRace.page.data.activeSessionId, '');
  closeGate.resolve();
  await pendingClose;
  assert.equal(closeRace.page.data.warehouseId, '12');
  assert.equal(closeRace.page.data.activeSessionId, '');
  assert.equal(closeRace.page.data.groups.length, 0);
  assert.equal(closeRace.page.data.countSession, null);
});

test('onUnload makes an in-flight list response invisible and onShow refreshes an active session', async () => {
  const state = makeDefaultState();
  const backend = makeBackend(state);
  const listGate = deferred();
  let first = true;
  const handler = (options) => {
    if (isListGet(options) && first) {
      first = false;
      return listGate.promise;
    }
    return backend(options);
  };
  const context = setupPage(handler);
  const pending = context.page.onShow();
  assert.equal(context.page.data.listLoading, true);
  context.page.onUnload();
  listGate.resolve({ warehouse_id: 11, delivery_notes: state.notes, total: 3 });
  await pending;
  assert.equal(context.page.data.deliveryNotes.length, 0);

  const live = await loadList(backend);
  await openNote(live, 'DN-OPEN');
  registerGroupDirect(state, OPEN_ID, (group) => (
    group.group_kind === 'DRAWING' && group.drawing_no === 'DWG-X'
  ));
  await live.page.onShow();
  assert.equal(live.calls.filter(isSessionGet).length, 2);
  assert.equal(live.page.data.groups.find((group) => group.drawing_no === 'DWG-X').registered, true);
});

test('page config and source expose the new drawing-group workbench only', () => {
  const root = path.resolve(__dirname, '..');
  const template = fs.readFileSync(path.join(root, 'pages/prewarehouse-count/index.wxml'), 'utf8');
  const source = fs.readFileSync(path.join(root, 'pages/prewarehouse-count/index.js'), 'utf8');
  const helper = fs.readFileSync(path.join(root, 'utils/prewarehouse-count.js'), 'utf8');
  const config = JSON.parse(fs.readFileSync(path.join(root, 'pages/prewarehouse-count/index.json'), 'utf8'));
  assert.equal(config.navigationBarTitleText, '前置仓现场清点');
  assert.equal(config.enablePullDownRefresh, true);

  const visible = `${template}\n${source}\n${helper}`;
  assert.ok(template.includes('拍照识图号/扫吊牌'));
  assert.ok(template.includes('标记清点完毕'));
  assert.ok(template.includes('无图号物资（手工登记）'));
  assert.ok(template.includes('手工输入图号'));
  assert.ok(template.includes('已登记详情（只读）'));
  assert.ok(template.includes('整张吊牌照片'));
  assert.ok(template.includes('实收数量（组级必填，可填 0）'));
  assert.ok(template.includes('当前单有多个同图号组'));
  assert.ok(template.includes('本次已上传照片'));
  assert.ok(template.includes('重试上传这张照片'));
  assert.ok(template.includes('wx:if="{{countSession.is_open}}"'));
  assert.ok(template.includes('关闭人 {{countSession.closed_by_text}}'));
  assert.ok(source.includes('wx.chooseMedia'));
  assert.ok(source.includes('sizeType: [\'original\']'));
  assert.ok(source.includes('upload({'));
  assert.equal(visible.includes('wx.scanCode'), false);
  assert.equal(visible.includes('二维码'), false);
  assert.equal(visible.includes('/prewarehouse/counting'), false);
  assert.equal(visible.includes('object_type'), false);
  assert.equal(visible.includes('exactPalletMatches'), false);
  assert.equal(visible.includes('filterObjectsByKeyword'), false);
  assert.equal(visible.includes('visibleObjectsForTab'), false);
  assert.equal(visible.includes('托盘号直达'), false);
  assert.equal(visible.includes('当前单搜索'), false);
  for (const forbidden of [
    'pallet-registered', 'pool-registered', 'line-registered', 'prewarehouse_count_already_registered',
  ]) {
    assert.equal(visible.includes(forbidden), false, forbidden);
  }
  assert.equal(template.includes('<input\n                wx:for="{{selectedGroup.lines}}"'), false);
  assert.equal(template.includes('bindinput="onLineQuantityInput"'), false);
  assert.equal(template.includes('bindinput="onKeywordInput"'), false);
  assert.equal(template.includes('search-card'), false);
});

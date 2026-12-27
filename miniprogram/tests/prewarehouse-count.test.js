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
  buildSelectionScope,
  buildSessionPath,
  closeConfirmText,
  decorateDeliveryNote,
  decorateLabelPhotoUpload,
  decorateRegistration,
  decorateSessionPayload,
  describeCountError,
  hasPrewarehouseCountAccess,
  isAlreadyRegisteredError,
  isCountConflictError,
  isFullListedQuantity,
  isSessionClosedError,
  isValidActualQuantity,
  needsPrewarehouseCountPermission,
  normalizeQuantity,
  prewarehouseCountAccessError,
  quantityToUnits,
  resolutionHint,
  resolveDrawingLookup,
  resolvePalletLookup,
  resolveTargetCandidates,
  unregisteredListedTotalText,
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
const OPEN_ID = '00000000-0000-4000-8000-000000000165';
const CLOSED_ID = '00000000-0000-4000-8000-000000000166';
const NEW_ID = '00000000-0000-4000-8000-000000000167';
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

function rawBucket(spec, listed, {
  items = [spec || '无规格物资'],
  drawings = [],
  registered = false,
  receiptId = '',
  registeredQuantity = null,
} = {}) {
  const bucket = {
    material_spec: spec,
    listed_quantity: String(listed),
    item_names: items,
    drawing_nos: drawings,
    registered,
  };
  if (registered) {
    bucket.receipt_id = receiptId || `R-REG-${spec || 'EMPTY'}`;
    bucket.registered_quantity = String(
      registeredQuantity === null ? listed : registeredQuantity,
    );
  }
  return bucket;
}

function rawTarget(kind, identity, { ship = 'H-A', buckets = [] } = {}) {
  return {
    target_kind: kind,
    ship_no: ship,
    pallet_no: kind === 'PALLET' ? identity : null,
    drawing_no: kind === 'DRAWING' ? identity : null,
    item_name: kind === 'MANUAL' ? identity : null,
    full_quantity: String(
      buckets.reduce((sum, bucket) => sum + Number(bucket.listed_quantity || 0), 0),
    ),
    buckets,
  };
}

function makeOpenTargets() {
  return [
    rawTarget('PALLET', 'P-A1', {
      buckets: [
        rawBucket('已登记规格', '9', {
          drawings: ['D-A'],
          items: ['已登记甲'],
          registered: true,
          receiptId: 'R-OLD-1',
          registeredQuantity: '8.5',
        }),
        rawBucket('规格甲', '2', { drawings: ['D-A'], items: ['甲法兰'] }),
        rawBucket('规格乙', '3', { drawings: ['D-B'], items: ['乙垫片'] }),
        rawBucket(null, '1', { drawings: ['D-B'], items: ['无规格件'] }),
      ],
    }),
    rawTarget('PALLET', 'P-A2', {
      buckets: [
        rawBucket('规格甲', '4', { drawings: ['D-A'], items: ['甲法兰二'] }),
        rawBucket('规格丙', '5', { drawings: ['D-C'], items: ['丙件'] }),
        rawBucket('规格丁', '8', {
          drawings: ['D-A'],
          items: ['已登记丁'],
          registered: true,
          receiptId: 'R-OLD-2',
          registeredQuantity: '7',
        }),
      ],
    }),
    rawTarget('PALLET', 'P-B1', {
      ship: 'H-B',
      buckets: [
        rawBucket('规格甲', '6', { drawings: ['D-A'], items: ['乙船甲物资'] }),
        rawBucket('规格乙', '7', { drawings: ['D-B'], items: ['乙船乙物资'] }),
      ],
    }),
    rawTarget('PALLET', 'P-COMMON', {
      ship: 'H-A',
      buckets: [rawBucket('统配', '1', { drawings: ['D-COMMON'], items: ['统配甲'] })],
    }),
    rawTarget('PALLET', 'P-COMMON', {
      ship: 'H-B',
      buckets: [rawBucket('统配乙', '2', { drawings: ['D-COMMON'], items: ['统配乙'] })],
    }),
    rawTarget('DRAWING', 'D-NOPAL', {
      buckets: [rawBucket('规格N', '4', { drawings: ['D-NOPAL'], items: ['无托盘图号物资甲'] })],
    }),
    rawTarget('DRAWING', 'D-NOPAL', {
      ship: 'H-B',
      buckets: [rawBucket('规格N乙', '4', { drawings: ['D-NOPAL'], items: ['无托盘图号物资乙'] })],
    }),
    rawTarget('DRAWING', 'D-SOLO', {
      buckets: [rawBucket('规格S', '4', { drawings: ['D-SOLO'], items: ['独立图物资'] })],
    }),
    rawTarget('MANUAL', '无图号法兰', {
      buckets: [
        rawBucket(null, '2', { items: ['无图号法兰'] }),
        rawBucket('规格M', '1.5', { items: ['无图号法兰'] }),
      ],
    }),
    rawTarget('MANUAL', '已登记手工物资', {
      buckets: [
        rawBucket('规格M', '3', {
          items: ['已登记手工物资'],
          registered: true,
          receiptId: 'R-OLD-3',
          registeredQuantity: '3',
        }),
      ],
    }),
    rawTarget('MANUAL', '乙船手工物资', {
      ship: 'H-B',
      buckets: [rawBucket('规格MB', '2', { items: ['乙船手工物资'] })],
    }),
  ];
}

function makeNewTargets() {
  return [
    rawTarget('PALLET', 'P-NEW', {
      ship: 'H-N',
      buckets: [rawBucket('规格新', '4', { drawings: ['D-NEW'], items: ['新单物资'] })],
    }),
    rawTarget('MANUAL', '新单手工物资', {
      ship: 'H-N',
      buckets: [rawBucket(null, '2', { items: ['新单手工物资'] })],
    }),
  ];
}

function initialRegistrations() {
  return [
    {
      event_id: 'EVT-OLD-1',
      entry_mode: 'DRAWING',
      reported_quantity: '15.5000',
      ship_no: 'H-A',
      pallet_no: null,
      drawing_no: 'D-A',
      item_name: null,
      recorded_by: 'receiver-old',
      recorded_at: '2026-12-26T01:00:00Z',
      allocations: [
        {
          receipt_id: 'R-OLD-1',
          target_kind: 'PALLET',
          pallet_no: 'P-A1',
          drawing_no: null,
          item_name: null,
          material_spec: '已登记规格',
          actual_quantity: '8.5000',
          actual_storage_location: '旧库位一号',
        },
        {
          receipt_id: 'R-OLD-2',
          target_kind: 'PALLET',
          pallet_no: 'P-A2',
          drawing_no: null,
          item_name: null,
          material_spec: '规格丁',
          actual_quantity: '7.0000',
          actual_storage_location: '旧库位二号',
        },
      ],
      label_photos: [
        { photo_id: 'old-photo-1', file_name: '旧照片A.jpg' },
        { photo_id: 'old-photo-2', file_name: '旧照片B.jpg' },
      ],
    },
    {
      event_id: 'EVT-OLD-2',
      entry_mode: 'MANUAL',
      reported_quantity: '3.0000',
      ship_no: 'H-A',
      pallet_no: null,
      drawing_no: null,
      item_name: '已登记手工物资',
      recorded_by: 'receiver-old',
      recorded_at: '2026-12-26T02:00:00Z',
      allocations: [
        {
          receipt_id: 'R-OLD-3',
          target_kind: 'MANUAL',
          pallet_no: null,
          drawing_no: null,
          item_name: '已登记手工物资',
          material_spec: '规格M',
          actual_quantity: '3.0000',
          actual_storage_location: '人工库位',
        },
      ],
      label_photos: [{ photo_id: 'old-photo-3', file_name: '旧照片C.jpg' }],
    },
  ];
}

function targetsSummary(targets) {
  const buckets = targets.flatMap((target) => target.buckets || []);
  const ships = [];
  for (const target of targets) {
    if (target.ship_no && !ships.includes(target.ship_no)) ships.push(target.ship_no);
  }
  const registered = buckets.filter((bucket) => bucket.registered).length;
  return {
    ship_nos: ships,
    bucket_total: buckets.length,
    bucket_registered: registered,
    bucket_unregistered: buckets.length - registered,
  };
}

function makeSession({
  noteNo,
  id = null,
  status = 'NOT_STARTED',
  targets,
  lineTotal = 0,
}) {
  const stats = targetsSummary(targets);
  return {
    session_id: id,
    warehouse_id: 11,
    delivery_note_no: noteNo,
    status,
    ...stats,
    line_total: lineTotal,
    opened_by: status === 'NOT_STARTED' ? null : 'opener',
    opened_at: status === 'NOT_STARTED' ? null : '2026-12-26T00:00:00Z',
    closed_by: status === 'CLOSED' ? 'closer' : null,
    closed_at: status === 'CLOSED' ? '2026-12-26T03:00:00Z' : null,
  };
}

function makeInitialState() {
  const openTargets = makeOpenTargets();
  const closedTargets = makeOpenTargets();
  const newTargets = makeNewTargets();
  const openSession = {
    session: makeSession({
      noteNo: 'DN-OPEN',
      id: OPEN_ID,
      status: 'OPEN',
      targets: openTargets,
      lineTotal: 19,
    }),
    targets: openTargets,
    registrations: initialRegistrations(),
  };
  const closedSession = {
    session: makeSession({
      noteNo: 'DN-CLOSED',
      id: CLOSED_ID,
      status: 'CLOSED',
      targets: closedTargets,
      lineTotal: 19,
    }),
    targets: closedTargets,
    registrations: initialRegistrations(),
  };
  const newNote = makeSession({
    noteNo: 'DN-NEW',
    status: 'NOT_STARTED',
    targets: newTargets,
    lineTotal: 5,
  });
  return {
    notes: [clone(newNote), clone(openSession.session), clone(closedSession.session)],
    sessions: new Map([
      [OPEN_ID, openSession],
      [CLOSED_ID, closedSession],
    ]),
    noteTargets: {
      'DN-NEW': clone(newTargets),
      'DN-OPEN': clone(openTargets),
      'DN-CLOSED': clone(closedTargets),
    },
    photos: new Map(),
    photoCounter: 0,
    eventCounter: 0,
    receiptCounter: 0,
    uploadOutcomes: [],
    registrationOutcomes: [],
    closeOutcomes: [],
    failNextSessionGet: null,
  };
}

function syncItem(state, item) {
  const stats = targetsSummary(item.targets);
  item.session.bucket_total = stats.bucket_total;
  item.session.bucket_registered = stats.bucket_registered;
  item.session.bucket_unregistered = stats.bucket_unregistered;
  item.session.ship_nos = stats.ship_nos;
  const index = state.notes.findIndex(
    (note) => note.delivery_note_no === item.session.delivery_note_no,
  );
  if (index >= 0) state.notes[index] = clone(item.session);
}

function nextPhotoId(state) {
  state.photoCounter += 1;
  return `10000000-0000-4000-8000-${String(state.photoCounter).padStart(12, '0')}`;
}

function nextEventId(state) {
  state.eventCounter += 1;
  return `EVT-${state.eventCounter}`;
}

function nextReceiptId(state) {
  state.receiptCounter += 1;
  return `R-NEW-${state.receiptCounter}`;
}

function findTarget(item, kind, ship, key) {
  return item.targets.find((target) => {
    if (target.target_kind !== kind || target.ship_no !== ship) return false;
    if (kind === 'PALLET') return target.pallet_no === key;
    if (kind === 'DRAWING') return target.drawing_no === key;
    return target.item_name === key;
  });
}

function registerOnState(state, sessionId, payload) {
  const item = state.sessions.get(sessionId);
  if (!item) {
    throw requestError(404, 'prewarehouse_drawing_count_session_not_found', '会话不存在');
  }
  if (item.session.status === 'CLOSED') {
    throw requestError(409, 'prewarehouse_drawing_count_session_closed', '已关闭');
  }
  const allocations = Array.isArray(payload?.allocations) ? payload.allocations : [];
  if (!allocations.length) {
    throw requestError(422, 'prewarehouse_drawing_count_registration_invalid', '无分配');
  }
  const resolved = [];
  for (const allocation of allocations) {
    let target = null;
    if (payload.entry_mode === 'PALLET') {
      if (allocation.target_kind !== 'PALLET') {
        throw requestError(422, 'prewarehouse_drawing_count_registration_invalid', '类型不匹配');
      }
      if (allocation.pallet_no !== undefined && allocation.pallet_no !== payload.pallet_no) {
        throw requestError(422, 'prewarehouse_drawing_count_registration_invalid', '跨托');
      }
      target = findTarget(item, 'PALLET', payload.ship_no, payload.pallet_no);
    } else if (payload.entry_mode === 'DRAWING') {
      if (allocation.target_kind === 'PALLET') {
        const candidate = item.targets.some((candidateTarget) => (
          candidateTarget.target_kind === 'PALLET'
          && candidateTarget.ship_no === payload.ship_no
          && candidateTarget.pallet_no === allocation.pallet_no
          && candidateTarget.buckets.some((bucket) => (
            bucket.drawing_nos.includes(payload.drawing_no)
          ))
        ));
        if (!candidate) {
          throw requestError(422, 'prewarehouse_drawing_count_registration_invalid', '非候选托盘');
        }
        target = findTarget(item, 'PALLET', payload.ship_no, allocation.pallet_no);
      } else if (allocation.target_kind === 'DRAWING') {
        target = findTarget(item, 'DRAWING', payload.ship_no, payload.drawing_no);
      }
    } else if (payload.entry_mode === 'MANUAL') {
      if (allocation.target_kind !== 'MANUAL') {
        throw requestError(422, 'prewarehouse_drawing_count_registration_invalid', '类型不匹配');
      }
      target = findTarget(item, 'MANUAL', payload.ship_no, payload.item_name);
    }
    if (!target) {
      throw requestError(422, 'prewarehouse_drawing_count_registration_invalid', '对象不存在');
    }
    const bucket = target.buckets.find(
      (candidateBucket) => candidateBucket.material_spec === allocation.material_spec,
    );
    if (!bucket) {
      throw requestError(422, 'prewarehouse_drawing_count_registration_invalid', '规格不存在');
    }
    if (bucket.registered) {
      throw requestError(409, 'prewarehouse_drawing_count_already_registered', '规格桶已登记');
    }
    resolved.push({ allocation, target, bucket });
  }

  const eventId = nextEventId(state);
  const eventAllocations = resolved.map(({ allocation, target, bucket }) => {
    const receiptId = nextReceiptId(state);
    bucket.registered = true;
    bucket.receipt_id = receiptId;
    bucket.registered_quantity = String(allocation.actual_quantity);
    return {
      receipt_id: receiptId,
      target_kind: allocation.target_kind,
      pallet_no: allocation.target_kind === 'PALLET'
        ? (allocation.pallet_no || (payload.entry_mode === 'PALLET' ? payload.pallet_no : null))
        : null,
      drawing_no: allocation.target_kind === 'DRAWING' ? payload.drawing_no : null,
      item_name: allocation.target_kind === 'MANUAL' ? payload.item_name : null,
      material_spec: allocation.material_spec,
      actual_quantity: String(allocation.actual_quantity),
      actual_storage_location: String(allocation.actual_storage_location),
    };
  });
  const photoIds = Array.isArray(payload.label_photo_ids) ? payload.label_photo_ids : [];
  for (const photoId of photoIds) {
    const photo = state.photos.get(photoId);
    if (!photo || photo.event_id) {
      throw requestError(422, 'prewarehouse_drawing_count_registration_invalid', '照片不可用', {
        diagnostics: [{ code: 'LABEL_PHOTO_NOT_USABLE', field: 'label_photo_ids' }],
      });
    }
  }
  for (const photoId of photoIds) {
    state.photos.get(photoId).event_id = eventId;
  }
  const event = {
    event_id: eventId,
    entry_mode: payload.entry_mode,
    reported_quantity: String(payload.reported_quantity),
    ship_no: payload.ship_no,
    pallet_no: payload.entry_mode === 'PALLET' ? payload.pallet_no : null,
    drawing_no: payload.entry_mode === 'DRAWING' ? payload.drawing_no : null,
    item_name: payload.entry_mode === 'MANUAL' ? payload.item_name : null,
    recorded_by: 'tester',
    recorded_at: '2026-12-27T06:00:00Z',
    allocations: eventAllocations,
    label_photos: photoIds.map((photoId) => {
      const photo = state.photos.get(photoId);
      return {
        photo_id: photoId,
        file_name: photo.file_name,
        content_type: photo.content_type,
        created_at: photo.created_at,
      };
    }),
  };
  item.registrations.push(event);
  syncItem(state, item);
  return {
    session: clone(item.session),
    targets: clone(item.targets),
    registrations: clone(item.registrations),
    registration: clone(event),
  };
}

function makeBackend(state) {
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
        throw requestError(409, 'prewarehouse_drawing_count_session_closed', '已关闭');
      }
      if (note.status === 'OPEN' && note.session_id && state.sessions.has(note.session_id)) {
        return { ...clone(state.sessions.get(note.session_id)), reason: 'already_open' };
      }
      const created = {
        session: {
          ...clone(note),
          session_id: NEW_ID,
          status: 'OPEN',
          opened_by: 'tester',
          opened_at: '2026-12-27T05:00:00Z',
          closed_by: null,
          closed_at: null,
        },
        targets: clone(state.noteTargets[noteNo] || []),
        registrations: [],
      };
      state.sessions.set(NEW_ID, created);
      syncItem(state, created);
      return { ...clone(created), reason: 'created' };
    }

    let match = url.pathname.match(
      /^\/shipyard\/prewarehouse\/drawing-counting\/sessions\/([^/]+)\/registrations$/,
    );
    if (match && method === 'POST') {
      const sessionId = decodeURIComponent(match[1]);
      if (state.registrationOutcomes.length) {
        const outcome = state.registrationOutcomes.shift();
        if (outcome instanceof Error) throw outcome;
      }
      return registerOnState(state, sessionId, options.data || {});
    }
    match = url.pathname.match(
      /^\/shipyard\/prewarehouse\/drawing-counting\/sessions\/([^/]+)\/close$/,
    );
    if (match && method === 'POST') {
      const sessionId = decodeURIComponent(match[1]);
      const item = state.sessions.get(sessionId);
      if (!item) {
        throw requestError(404, 'prewarehouse_drawing_count_session_not_found', '会话不存在');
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
      item.session.closed_at = '2026-12-27T07:00:00Z';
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
        throw requestError(404, 'prewarehouse_drawing_count_session_not_found', '会话不存在');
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
      throw requestError(404, 'prewarehouse_drawing_count_session_not_found', '会话不存在');
    }
    if (item.session.status === 'CLOSED') {
      throw requestError(409, 'prewarehouse_drawing_count_session_closed', '已关闭');
    }
    const outcome = state.uploadOutcomes.length ? state.uploadOutcomes.shift() : {};
    if (outcome.error) throw outcome.error;
    const photoId = outcome.photo_id || nextPhotoId(state);
    const recognition = outcome.recognition || recognitionFields();
    const photo = {
      photo_id: photoId,
      session_id: sessionId,
      file_name: `吊牌-${photoId.slice(-4)}.jpg`,
      content_type: 'image/jpeg',
      created_at: '2026-12-27T05:30:00Z',
    };
    state.photos.set(photoId, photo);
    return {
      photo: clone(photo),
      recognition: clone(recognition),
    };
  };
  handler.registerDirect = (sessionId, payload) => registerOnState(state, sessionId, payload);
  return handler;
}

function recognitionFields(overrides = {}) {
  return {
    status: 'OK',
    fields: {
      drawing_no: '',
      ship_no: '',
      pallet_no: '',
      pallet_description: '',
      label_quantity: '',
      ...overrides,
    },
  };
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

function eventFor(dataset = {}, detail = {}) {
  return { currentTarget: { dataset }, detail };
}

async function openNote(context, noteNo = 'DN-OPEN') {
  await context.page.onDeliveryNoteTap(eventFor({ note: noteNo }));
}

async function takePhoto(context, fields = {}, {
  filePath = '/tmp/label-camera.jpg',
  status = 'OK',
} = {}) {
  const base = recognitionFields();
  context.state.uploadOutcomes.push({
    recognition: { status, fields: { ...base.fields, ...fields } },
  });
  context.setChooseMedia(async () => ({ tempFiles: [{ tempFilePath: filePath }] }));
  await context.page.onTakeLabelPhoto();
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

function registrationPosts(context) {
  return context.calls.filter(isRegistrationCall);
}

function selectedRows(context) {
  return context.page.data.bucketRows.filter((row) => row.selected);
}

function editableRows(context) {
  return context.page.data.bucketRows.filter((row) => !row.registered);
}

function rowBySpec(context, spec, palletNo = '') {
  const row = context.page.data.bucketRows.find((candidate) => (
    candidate.material_spec === spec && (!palletNo || candidate.pallet_no === palletNo)
  ));
  assert.ok(row, `bucket row exists for ${spec}`);
  return row;
}

function setReported(context, value) {
  context.page.onReportedQuantityInput(eventFor({}, { value }));
}

function toggleBucket(context, key) {
  context.page.onBucketToggle(eventFor({ key }));
}

function setBucketQuantity(context, key, value) {
  context.page.onBucketQuantityInput(eventFor({ key }, { value }));
}

function setBucketLocation(context, key, value) {
  context.page.onBucketLocationInput(eventFor({ key }, { value }));
}

function fillSelectedLocations(context, location = ' A-01 ') {
  for (const row of selectedRows(context)) {
    setBucketLocation(context, row.key, location);
  }
}

async function openFromPhoto(handler, state, fields, options = {}) {
  const context = await loadList(handler);
  context.state = state;
  context.handler = handler;
  await openNote(context);
  await takePhoto(context, fields, options);
  return context;
}

// Pure helper coverage.

test('count access, paths and error classification stay scoped to drawing-counting', () => {
  for (const role of ['ADMIN', 'SHIPYARD_MANAGER', 'RECEIVER']) {
    assert.equal(hasPrewarehouseCountAccess({
      warehouseId: 11,
      user: { role, allowed_pages: ['inbound'] },
    }), true);
  }
  for (const session of [
    { warehouseId: 0, user: { role: 'ADMIN', allowed_pages: ['inbound'] } },
    { warehouseId: 11, user: { role: 'VIEWER', allowed_pages: ['inbound'] } },
    { warehouseId: 11, user: { role: 'RECEIVER', allowed_pages: ['dashboard'] } },
  ]) {
    assert.equal(hasPrewarehouseCountAccess(session), false);
  }
  const needs = { warehouseId: 11, user: { role: 'RECEIVER' } };
  assert.equal(needsPrewarehouseCountPermission(needs), true);
  assert.equal(prewarehouseCountAccessError(needs), '当前账号没有该作业权限');
  assert.equal(buildDeliveryNotesPath('仓 11'), `${NOTES_PATH}?warehouse_id=%E4%BB%93%2011`);
  assert.equal(buildCreateSessionPath(), SESSIONS_PATH);
  assert.equal(buildSessionPath('a/b'), `${SESSIONS_PATH}/a%2Fb`);
  assert.equal(buildLabelPhotoPath('a/b'), `${SESSIONS_PATH}/a%2Fb/label-photos`);
  assert.equal(buildRegistrationPath('a/b'), `${SESSIONS_PATH}/a%2Fb/registrations`);
  assert.equal(buildCloseSessionPath('a/b'), `${SESSIONS_PATH}/a%2Fb/close`);
  const already = requestError(409, 'prewarehouse_drawing_count_already_registered');
  const closed = requestError(409, 'prewarehouse_drawing_count_session_closed');
  assert.equal(isAlreadyRegisteredError(already), true);
  assert.equal(isSessionClosedError(closed), true);
  assert.equal(isCountConflictError(already), true);
  assert.equal(isCountConflictError(requestError(422, 'prewarehouse_drawing_count_registration_invalid')), false);
});

test('delivery notes use object-spec bucket counts and close confirmation uses bucket_unregistered', () => {
  const note = decorateDeliveryNote({
    delivery_note_no: 'DN',
    status: 'OPEN',
    ship_nos: ['H-A', 'H-B'],
    bucket_total: '7',
    bucket_registered: '2',
    bucket_unregistered: '5',
    line_total: '13',
  });
  assert.equal(note.bucket_total, 7);
  assert.equal(note.bucket_registered, 2);
  assert.equal(note.bucket_unregistered, 5);
  assert.equal(note.line_total, 13);
  assert.equal(note.ship_nos_text, 'H-A、H-B');
  assert.match(closeConfirmText({ ...note, bucket_unregistered: '4' }), /未登记对象规格桶 4 个/);
  assert.match(closeConfirmText(note), /实时在库/);
  assert.match(closeConfirmText(note), /不能重开/);
  assert.doesNotMatch(closeConfirmText(note), /图号组|无图号物资 \d+ 组/);
});

test('session payload decorates targets, excludes registered buckets from editable scope and keeps event registrations', () => {
  const rawTargets = makeOpenTargets();
  const payload = decorateSessionPayload({
    session: makeSession({ noteNo: 'DN-OPEN', id: OPEN_ID, status: 'OPEN', targets: rawTargets }),
    targets: rawTargets,
    registrations: initialRegistrations(),
  });
  assert.equal(payload.groups, undefined);
  assert.equal(payload.manualGroups, undefined);
  assert.equal(payload.targets.length, rawTargets.length);
  assert.equal(payload.manualTargets.length, 3);
  assert.ok(payload.targets.every((target) => target.group_kind === undefined));
  const pallet = payload.targets.find((target) => target.pallet_no === 'P-A1');
  assert.equal(pallet.bucket_total, 4);
  assert.equal(pallet.bucket_registered, 1);
  assert.equal(pallet.bucket_unregistered, 3);
  assert.equal(pallet.buckets.find((bucket) => bucket.material_spec === null).material_spec_text, '未填规格');
  assert.equal(pallet.buckets.find((bucket) => bucket.registered).registered_quantity_text, '8.5');
  assert.equal(payload.registrations.length, 2);
  const event = payload.registrations[0];
  assert.equal(event.record_id, undefined);
  assert.equal(event.event_id, 'EVT-OLD-1');
  assert.equal(event.entry_mode_label, '图号登记');
  assert.equal(event.selection_text, '图号 D-A');
  assert.equal(event.reported_quantity_text, '15.5');
  assert.equal(event.allocations.length, 2);
  assert.equal(event.allocations[0].object_text, '托盘 P-A1');
  assert.equal(event.allocations[0].actual_quantity_text, '8.5');
  assert.equal(event.allocations[0].actual_storage_location_text, '旧库位一号');
  assert.equal(event.label_photos.length, 2);
  assert.equal(event.photo_summary_text, '2 张');
  const manualEvent = payload.registrations[1];
  assert.equal(manualEvent.entry_mode_label, '无图号/无托盘物资');
  assert.equal(manualEvent.selection_text, '物资名称 已登记手工物资');
  assert.equal(manualEvent.allocations[0].object_text, '物资 已登记手工物资');
});

test('registration decoration covers DRAWING fallback, empty spec and multiple allocations/photos', () => {
  const event = decorateRegistration({
    event_id: 'E1',
    entry_mode: 'DRAWING',
    reported_quantity: '2.5',
    ship_no: 'H-A',
    drawing_no: 'D-NOPAL',
    recorded_by: 'u1',
    recorded_at: '2026-12-27T01:00:00Z',
    allocations: [
      { receipt_id: 'R1', target_kind: 'DRAWING', drawing_no: 'D-NOPAL', material_spec: null, actual_quantity: '0', actual_storage_location: 'A-01' },
      { receipt_id: 'R2', target_kind: 'DRAWING', drawing_no: 'D-NOPAL', material_spec: '规格N', actual_quantity: '2.5', actual_storage_location: 'A-02' },
    ],
    label_photos: [{ photo_id: 'p1', file_name: 'a.jpg' }, { photo_id: 'p2', file_name: 'b.jpg' }],
  });
  assert.equal(event.allocation_count, 2);
  assert.equal(event.allocations[0].target_kind_label, '无候选托盘图号');
  assert.equal(event.allocations[0].object_text, '无托盘图号 D-NOPAL');
  assert.equal(event.allocations[0].material_spec_text, '未填规格');
  assert.equal(event.allocations[0].actual_quantity_text, '0');
  assert.equal(event.label_photos.length, 2);
  assert.equal(event.photo_count, 2);
  assert.equal(event.record_id, undefined);
  assert.equal(event.group_kind, undefined);
});

test('label photo decoration keeps pallet and drawing candidates separate and only accepts valid quantity prefill', () => {
  const uploaded = decorateLabelPhotoUpload({
    photo: { photo_id: 'p1', file_name: 'label.jpg' },
    recognition: {
      status: 'OK',
      fields: { pallet_no: ' P-A1 ', drawing_no: ' D-A ', label_quantity: ' +6.5000 ', ship_no: 'H-A' },
    },
  });
  assert.equal(uploaded.fields.pallet_no, 'P-A1');
  assert.equal(uploaded.fields.drawing_no, 'D-A');
  assert.equal(uploaded.quantity_prefill, '6.5000');
  assert.equal(uploaded.recognition_label, '已识别候选，请核对');
  const bad = decorateLabelPhotoUpload({
    photo: { photo_id: 'p2' },
    recognition: { status: 'UNREADABLE', fields: { label_quantity: '-1', pallet_no: 'P-A1' } },
  });
  assert.equal(bad.quantity_prefill, '');
  assert.match(bad.recognition_label, /可手工输入托盘号或图号/);
  assert.match(decorateLabelPhotoUpload({}).recognition_label, /照片已上传/);
});

test('pallet lookup is trim-exact and pallet-first; drawing lookup only uses bucket drawing candidates before DRAWING fallback', () => {
  const payload = decorateSessionPayload({
    session: makeSession({ noteNo: 'DN-OPEN', id: OPEN_ID, status: 'OPEN', targets: makeOpenTargets() }),
    targets: makeOpenTargets(),
    registrations: [],
  });
  const targets = payload.targets;
  assert.deepEqual(resolvePalletLookup(targets, ' P-A1 ').candidates.map((t) => t.pallet_no), ['P-A1']);
  assert.deepEqual(resolvePalletLookup(targets, 'p-a1').candidates, []);
  assert.deepEqual(resolvePalletLookup(targets, 'P-A').candidates, []);
  assert.deepEqual(resolvePalletLookup(targets, 'D-A').candidates, []);
  assert.deepEqual(resolvePalletLookup(targets, '/').candidates, []);
  assert.deepEqual(resolvePalletLookup(targets, '／').candidates, []);

  const byDrawing = resolveDrawingLookup(targets, 'D-A');
  assert.equal(byDrawing.kind, 'PALLET_BY_DRAWING');
  assert.deepEqual(
    byDrawing.candidates.map((t) => `${t.ship_no}/${t.pallet_no}`).sort(),
    ['H-A/P-A1', 'H-A/P-A2', 'H-B/P-B1'],
  );
  assert.equal(byDrawing.candidates.some((t) => t.target_kind !== 'PALLET'), false);
  assert.deepEqual(resolveDrawingLookup(targets, 'd-a').candidates, []);
  assert.deepEqual(resolveDrawingLookup(targets, 'D-').candidates, []);
  assert.deepEqual(resolveDrawingLookup(targets, '无图号法兰').candidates, []);
  assert.deepEqual(resolveDrawingLookup(targets, 'P-A1').candidates, []);

  const fallback = resolveDrawingLookup(targets, 'D-NOPAL');
  assert.equal(fallback.kind, 'DRAWING_TARGET');
  assert.deepEqual(fallback.candidates.map((t) => `${t.target_kind}/${t.ship_no}`), ['DRAWING/H-A', 'DRAWING/H-B']);
  const solo = resolveDrawingLookup(targets, 'D-SOLO');
  assert.equal(solo.kind, 'DRAWING_TARGET');
  assert.equal(solo.candidates.length, 1);

  const manual = resolveTargetCandidates(targets, 'P-COMMON');
  assert.equal(manual.kind, 'PALLET_DIRECT');
  assert.equal(manual.candidates.length, 2);
  assert.equal(resolveTargetCandidates(targets, 'D-A').kind, 'PALLET_BY_DRAWING');
  assert.equal(resolveTargetCandidates(targets, 'D-SOLO').candidates[0].target_kind, 'DRAWING');
  assert.equal(resolveTargetCandidates(targets, '无图号法兰').candidates.length, 0);
  assert.match(resolutionHint(byDrawing), /命中 3 个候选托盘/);
});

test('selection scopes group candidate pallets by ship and never add unrelated pallets or other-ship rows', () => {
  const targets = decorateSessionPayload({
    session: makeSession({ noteNo: 'DN-OPEN', id: OPEN_ID, status: 'OPEN', targets: makeOpenTargets() }),
    targets: makeOpenTargets(),
    registrations: [],
  }).targets;
  const direct = buildSelectionScope(targets, {
    entry_mode: 'PALLET', target_kind: 'PALLET', ship_no: 'H-A', selection_key: 'P-A1',
  });
  assert.equal(direct.scope.entry_mode, 'PALLET');
  assert.equal(direct.scope.target_kind, 'PALLET');
  assert.equal(direct.scope.bucket_total, 4);
  assert.equal(direct.editableBucketCount, 3);
  assert.equal(direct.unregisteredTotalText, '6');
  assert.ok(direct.bucketRows.every((row) => row.pallet_no === 'P-A1'));

  const candidate = buildSelectionScope(targets, {
    entry_mode: 'DRAWING', target_kind: 'PALLET', ship_no: 'H-A', selection_key: 'D-A',
  });
  assert.deepEqual(candidate.scope.pallet_nos, ['P-A1', 'P-A2']);
  assert.equal(candidate.scope.bucket_total, 7);
  assert.equal(candidate.scope.bucket_registered, 2);
  assert.equal(candidate.editableBucketCount, 5);
  assert.equal(candidate.unregisteredTotalText, '15');
  assert.deepEqual(
    Array.from(new Set(editableRowsFrom(candidate).map((row) => row.pallet_no))).sort(),
    ['P-A1', 'P-A2'],
  );
  assert.equal(editableRowsFrom(candidate).some((row) => row.pallet_no === 'P-B1'), false);
  assert.equal(editableRowsFrom(candidate).some((row) => row.pallet_no === 'P-COMMON'), false);
  assert.equal(editableRowsFrom(candidate).some((row) => row.material_spec === '规格丙'), true);

  const otherShipCandidate = buildSelectionScope(targets, {
    entry_mode: 'DRAWING', target_kind: 'PALLET', ship_no: 'H-B', selection_key: 'D-A',
  });
  assert.deepEqual(otherShipCandidate.scope.pallet_nos, ['P-B1']);
  assert.deepEqual(otherShipCandidate.bucketRows.map((row) => row.material_spec), ['规格甲', '规格乙']);

  const fallback = buildSelectionScope(targets, {
    entry_mode: 'DRAWING', target_kind: 'DRAWING', ship_no: 'H-A', selection_key: 'D-SOLO',
  });
  assert.equal(fallback.scope.target_kind, 'DRAWING');
  assert.equal(fallback.bucketRows.length, 1);

  const manual = buildSelectionScope(targets, {
    entry_mode: 'MANUAL', target_kind: 'MANUAL', ship_no: 'H-B', selection_key: '乙船手工物资',
  });
  assert.equal(manual.scope.target_kind, 'MANUAL');
  assert.deepEqual(manual.bucketRows.map((row) => row.material_spec), ['规格MB']);
  assert.equal(buildSelectionScope(targets, {
    entry_mode: 'DRAWING', target_kind: 'PALLET', ship_no: 'H-A', selection_key: 'D-SOLO',
  }), null);
});

function editableRowsFrom(view) {
  return view.bucketRows.filter((row) => !row.registered);
}

test('quantity parsing and full-quantity comparison are exact at 14+4 digits and exclude registered buckets', () => {
  for (const value of ['0', '0.0000', '.5', '+3.5', '99999999999999.9999']) {
    assert.equal(isValidActualQuantity(value), true, value);
  }
  for (const value of ['', ' ', '-1', '1.23456', '99999999999999.99995', '100000000000000', 'abc', 'Infinity', 'NaN']) {
    assert.equal(isValidActualQuantity(value), false, value);
  }
  assert.equal(quantityToUnits('99999999999999.9999'), '999999999999999999');
  assert.equal(quantityToUnits('0.0001'), '1');
  const huge = [
    { listed_quantity: '99999999999999.9999', registered: false },
    { listed_quantity: '9', registered: true },
  ];
  assert.equal(isFullListedQuantity('99999999999999.9999', huge), true);
  assert.equal(isFullListedQuantity('99999999999999.9998', huge), false);
  assert.equal(isFullListedQuantity('0.0001', [{ listed_quantity: '0.0000', registered: false }]), false);
  assert.equal(isFullListedQuantity('0', [{ listed_quantity: '0', registered: false }]), true);
  assert.equal(isFullListedQuantity('0', [{ listed_quantity: '0', registered: true }]), false);
  assert.equal(unregisteredListedTotalText([
    { listed_quantity: '2.0000', registered: false },
    { listed_quantity: '3', registered: false },
    { listed_quantity: '1', registered: false },
    { listed_quantity: '9', registered: true },
  ]), '6');
  assert.equal(normalizeQuantity(' +3.5000 '), '3.5000');
});

test('registration validation covers totals, per-bucket quantity/location, registered readonly, and photo requirement', () => {
  const baseRows = [
    { key: 'a', material_spec: 'A', registered: false, selected: true, actualQuantity: '2', actualLocation: 'L1' },
    { key: 'b', material_spec: 'B', registered: false, selected: true, actualQuantity: '3', actualLocation: 'L2' },
  ];
  const base = { reportedQuantity: '5', labelPhotoIds: ['p1'] };
  assert.equal(validateRegistrationForm({ ...base, buckets: baseRows }).ok, true);
  assert.equal(validateRegistrationForm({ ...base, buckets: baseRows }).errors.length, 0);

  const noN = validateRegistrationForm({ ...base, reportedQuantity: ' ', buckets: baseRows });
  assert.ok(noN.errors.some((e) => e.field === 'reported_quantity'));
  const badN = validateRegistrationForm({ ...base, reportedQuantity: '-1', buckets: baseRows });
  assert.ok(badN.errors.some((e) => e.field === 'reported_quantity'));
  const noBuckets = validateRegistrationForm({ ...base, buckets: [] });
  assert.ok(noBuckets.errors.some((e) => e.field === 'allocations'));
  const noneSelected = validateRegistrationForm({
    ...base, buckets: baseRows.map((row) => ({ ...row, selected: false })),
  });
  assert.ok(noneSelected.errors.some((e) => e.field === 'allocations'));
  const registered = validateRegistrationForm({
    ...base, buckets: [{ ...baseRows[0], registered: true }],
  });
  assert.ok(registered.errors.some((e) => e.field === 'allocations' && /只读/.test(e.message)));

  for (const actualQuantity of ['', '-1', '1.23456', '99999999999999.99995', 'abc']) {
    const result = validateRegistrationForm({
      ...base,
      buckets: [{ ...baseRows[0], actualQuantity }, baseRows[1]],
    });
    assert.equal(result.ok, false, actualQuantity);
    assert.ok(result.errors.some((e) => e.field === 'bucket_quantity' && e.key === 'a'), actualQuantity);
  }
  const missingLocation = validateRegistrationForm({
    ...base,
    buckets: [{ ...baseRows[0], actualLocation: ' ' }, baseRows[1]],
  });
  assert.ok(missingLocation.errors.some((e) => e.field === 'bucket_location' && e.key === 'a'));
  const longLocation = validateRegistrationForm({
    ...base,
    buckets: [{ ...baseRows[0], actualLocation: '库'.repeat(256) }, baseRows[1]],
  });
  assert.ok(longLocation.errors.some((e) => e.key === 'a' && /255/.test(e.message)));
  const mismatch = validateRegistrationForm({ ...base, reportedQuantity: '4.9999', buckets: baseRows });
  assert.ok(mismatch.errors.some((e) => e.field === 'reported_quantity' && /合计/.test(e.message)));
  const noPhoto = validateRegistrationForm({ ...base, buckets: baseRows, labelPhotoIds: [] });
  assert.ok(noPhoto.errors.some((e) => e.field === 'label_photo_ids'));

  const zero = validateRegistrationForm({
    reportedQuantity: '0',
    labelPhotoIds: ['p1'],
    buckets: [{ ...baseRows[0], actualQuantity: '0.0000' }],
  });
  assert.equal(zero.ok, true);
  const overListed = validateRegistrationForm({
    ...base,
    reportedQuantity: '100',
    buckets: [
      { ...baseRows[0], actualQuantity: '99.9999', actualLocation: ' A-01 ' },
      { ...baseRows[1], actualQuantity: '0.0001', actualLocation: 'B-02' },
    ],
  });
  assert.equal(overListed.ok, true, 'no listed-quantity ceiling');
});

test('payload builder emits only B163 fields, makes PALLET allocations carry real pallets only in DRAWING mode, and binds every photo', () => {
  const rows = [
    {
      key: 'a', target_kind: 'PALLET', pallet_no: 'P-A1', material_spec: '规格甲',
      registered: false, selected: true, actualQuantity: ' +2.5000 ', actualLocation: ' A-01 ',
    },
    {
      key: 'b', target_kind: 'PALLET', pallet_no: 'P-A2', material_spec: null,
      registered: false, selected: true, actualQuantity: '0', actualLocation: ' A-02 ',
    },
    {
      key: 'c', target_kind: 'PALLET', pallet_no: 'P-A2', material_spec: '未选规格',
      registered: false, selected: false, actualQuantity: '9', actualLocation: 'A-03',
    },
    {
      key: 'd', target_kind: 'PALLET', pallet_no: 'P-A2', material_spec: '旧桶',
      registered: true, selected: true, actualQuantity: '9', actualLocation: 'A-04',
    },
  ];
  const form = {
    reportedQuantity: ' +2.5000 ',
    buckets: rows,
    labelPhotoIds: ['p1', 'p2', 'p1', ' ', 'p3'],
  };
  const pallet = buildRegistrationPayload({
    entry_mode: 'PALLET', ship_no: 'H-A', selection_key: 'P-A1',
  }, form);
  assert.deepEqual(Object.keys(pallet).sort(), [
    'allocations', 'entry_mode', 'label_photo_ids', 'pallet_no', 'reported_quantity', 'ship_no',
  ]);
  assert.equal(pallet.entry_mode, 'PALLET');
  assert.equal(pallet.pallet_no, 'P-A1');
  assert.equal(pallet.reported_quantity, '2.5000');
  assert.deepEqual(pallet.label_photo_ids, ['p1', 'p2', 'p3']);
  assert.deepEqual(pallet.allocations, [
    { target_kind: 'PALLET', material_spec: '规格甲', actual_quantity: '2.5000', actual_storage_location: 'A-01' },
    { target_kind: 'PALLET', material_spec: null, actual_quantity: '0', actual_storage_location: 'A-02' },
  ]);
  assert.equal(pallet.allocations.some((a) => a.pallet_no !== undefined), false, 'PALLET entry may omit pallet_no');
  assert.equal(pallet.group_kind, undefined);
  assert.equal(pallet.actual_quantity, undefined);
  assert.equal(pallet.record_id, undefined);

  const drawing = buildRegistrationPayload({
    entry_mode: 'DRAWING', ship_no: 'H-A', selection_key: 'D-A',
  }, form);
  assert.equal(drawing.drawing_no, 'D-A');
  assert.equal(drawing.pallet_no, undefined);
  assert.equal(drawing.allocations[0].pallet_no, 'P-A1');
  assert.equal(drawing.allocations[1].pallet_no, 'P-A2');
  assert.equal(drawing.allocations[1].material_spec, null);

  const fallback = buildRegistrationPayload({
    entry_mode: 'DRAWING', ship_no: 'H-A', selection_key: 'D-SOLO',
  }, {
    reportedQuantity: '4',
    buckets: [{ target_kind: 'DRAWING', pallet_no: '', material_spec: '规格S', registered: false, selected: true, actualQuantity: '4', actualLocation: 'S-01' }],
    labelPhotoIds: ['p1'],
  });
  assert.equal(fallback.allocations[0].target_kind, 'DRAWING');
  assert.equal(fallback.allocations[0].pallet_no, undefined);

  const manual = buildRegistrationPayload({
    entry_mode: 'MANUAL', ship_no: 'H-A', selection_key: '无图号法兰',
  }, {
    reportedQuantity: '0',
    buckets: [{ target_kind: 'MANUAL', pallet_no: '', material_spec: null, registered: false, selected: true, actualQuantity: '0', actualLocation: 'M-01' }],
    labelPhotoIds: ['p1'],
  });
  assert.equal(manual.item_name, '无图号法兰');
  assert.equal(manual.allocations[0].target_kind, 'MANUAL');
  assert.equal(manual.allocations[0].material_spec, null);
});

test('drawing-count diagnostics describe new bucket conflicts and validation details', () => {
  assert.equal(
    describeCountError(requestError(409, 'prewarehouse_drawing_count_already_registered')),
    '该对象规格桶已登记，不能重复登记或修改',
  );
  assert.match(describeCountError(requestError(409, 'prewarehouse_drawing_count_session_closed')), /只能查看/);
  const invalid = requestError(422, 'prewarehouse_drawing_count_registration_invalid', '', {
    diagnostics: [
      { code: 'REPORTED_QUANTITY_MISMATCH' },
      { code: 'INVALID_ACTUAL_STORAGE_LOCATION' },
      { code: 'LABEL_PHOTO_ALREADY_BOUND' },
    ],
  });
  const text = describeCountError(invalid);
  assert.match(text, /各桶实收数量合计必须等于本次实收总数 N/);
  assert.match(text, /实际库位不能为空/);
  assert.match(text, /已经绑定/);
  assert.match(describeCountError(requestError(404, 'prewarehouse_drawing_group_not_found')), /候选范围/);
  assert.match(describeCountError(networkError()), /网络连接失败/);
});

// Page coverage.

async function makeContext() {
  const state = makeInitialState();
  const handler = makeBackend(state);
  const context = await loadList(handler);
  context.state = state;
  context.handler = handler;
  return context;
}

test('no warehouse or denied page access sends no business read; permission confirm still gates on inbound', async () => {
  const noWarehouseState = makeInitialState();
  const noWarehouse = await loadList(makeBackend(noWarehouseState), {
    session: { warehouseId: '', user: { role: 'RECEIVER', allowed_pages: ['inbound'] } },
  });
  await noWarehouse.page.onShow();
  assert.equal(noWarehouse.calls.some(isListGet), false);
  assert.match(noWarehouse.page.data.accessError, /请先选择仓库/);

  const deniedState = makeInitialState();
  const denied = await loadList(makeBackend(deniedState), {
    session: { warehouseId: 11, user: { role: 'VIEWER', allowed_pages: ['dashboard'] } },
  });
  assert.equal(denied.calls.some(isListGet), false);
  assert.match(denied.page.data.accessError, /没有该作业权限/);

  const confirmState = makeInitialState();
  const confirmHandler = makeBackend(confirmState);
  const confirmBackend = async (options) => {
    if (options.path === '/auth/me') {
      return { allowed_pages: ['dashboard', 'inbound'] };
    }
    return confirmHandler(options);
  };
  confirmBackend.handleUpload = confirmHandler.handleUpload;
  const confirm = await loadList(confirmBackend, {
    session: { warehouseId: 11, user: { role: 'RECEIVER' } },
  });
  await confirm.onLoadResult;
  assert.equal(confirm.calls[0].path, '/auth/me');
  assert.equal(confirm.calls.filter(isListGet).length, 1);
  assert.equal(confirm.page.data.canUse, true);
});

test('initial list shows new bucket counts and status metadata without old drawing/manual group fields', async () => {
  const context = await makeContext();
  assert.equal(context.page.data.deliveryNotes.length, 3);
  const byNo = new Map(context.page.data.deliveryNotes.map((note) => [note.delivery_note_no, note]));
  assert.equal(byNo.get('DN-OPEN').bucket_total, 18);
  assert.equal(byNo.get('DN-OPEN').bucket_registered, 3);
  assert.equal(byNo.get('DN-OPEN').bucket_unregistered, 15);
  assert.equal(byNo.get('DN-OPEN').line_total, 19);
  assert.equal(byNo.get('DN-OPEN').drawing_total, undefined);
  assert.equal(byNo.get('DN-OPEN').manual_total, undefined);
  assert.equal(byNo.get('DN-NEW').bucket_registered, 0);
  assert.equal(byNo.get('DN-CLOSED').status_label, '已清点完毕');
  assert.equal(context.calls.filter(isListGet).length, 1);
});

test('NOT_STARTED opens with POST sessions; OPEN and CLOSED use GET detail; closed sessions have no editable entry', async () => {
  const context = await makeContext();
  await openNote(context, 'DN-NEW');
  assert.equal(context.calls.some((call) => methodOf(call) === 'POST' && urlOf(call).pathname === SESSIONS_PATH), true);
  assert.equal(context.page.data.countSession.status, 'OPEN');
  assert.equal(context.page.data.targets.length, 2);
  assert.equal(context.page.data.manualTargets.length, 1);
  assert.equal(context.page.data.groups, undefined);
  assert.equal(context.page.data.editableBucketCount, 0);

  await context.page.onBackToList();
  await openNote(context, 'DN-CLOSED');
  assert.equal(context.page.data.countSession.status, 'CLOSED');
  assert.equal(context.page.data.countSession.is_closed, true);
  assert.equal(context.page.data.targets.length, 11);
  assert.equal(context.page.data.manualTargets.length, 3);
  assert.equal(context.page.data.selectedScope, null);
  assert.equal(context.page.data.bucketRows.length, 0);
  assert.equal(context.page.data.registrations.length, 2);
  const before = context.calls.length;
  setReported(context, '1');
  context.page.onManualLookupConfirm();
  await context.page.submitRegistration();
  assert.equal(context.calls.length, before);
  assert.equal(context.page.data.selectedScope, null);
});

test('photo OCR prefers valid pallet_no over drawing_no, opens only that pallet, keeps registered buckets readonly, and default-selects full listed buckets', async () => {
  const state = makeInitialState();
  const handler = makeBackend(state);
  const context = await openFromPhoto(handler, state, {
    pallet_no: 'P-A1', drawing_no: 'D-C', label_quantity: '6',
  });
  assert.equal(context.uploads.length, 1);
  assert.equal(context.uploads[0].path, buildLabelPhotoPath(OPEN_ID));
  assert.equal(context.uploads[0].filePath, '/tmp/label-camera.jpg');
  assert.equal(context.chooseCalls[0].sourceType[0], 'camera');
  assert.equal(context.chooseCalls[0].sizeType[0], 'original');
  assert.equal(context.page.data.selectedScope.entry_mode, 'PALLET');
  assert.equal(context.page.data.selectedScope.target_kind, 'PALLET');
  assert.equal(context.page.data.selectedScope.selection_key, 'P-A1');
  assert.equal(context.page.data.targets.find((t) => t.pallet_no === 'P-A2')?.registered, undefined);
  assert.equal(context.page.data.bucketRows.length, 4);
  assert.equal(context.page.data.editableBucketCount, 3);
  assert.equal(context.page.data.reportedQuantity, '6');
  const registered = context.page.data.bucketRows.filter((row) => row.registered);
  assert.equal(registered.length, 1);
  assert.equal(registered[0].material_spec, '已登记规格');
  assert.equal(registered[0].selected, false);
  assert.equal(registered[0].actualQuantity, '');
  const selected = selectedRows(context);
  assert.equal(selected.length, 3);
  assert.deepEqual(
    selected.map((row) => `${row.material_spec === null ? '<null>' : row.material_spec}:${row.actualQuantity}`).sort(),
    ['<null>:1', '规格乙:3', '规格甲:2'].sort(),
  );
});

test('OCR pallet miss falls through to drawing candidates only, never auto-opens a pallet; tapping opens the same-ship candidate set with all candidate-pallet specs', async () => {
  const state = makeInitialState();
  const handler = makeBackend(state);
  const context = await openFromPhoto(handler, state, {
    pallet_no: 'P-NOPE', drawing_no: 'D-A', label_quantity: '14',
  });
  assert.equal(context.page.data.selectedScope, null);
  assert.equal(context.page.data.candidateKind, 'PALLET_BY_DRAWING');
  assert.equal(context.page.data.candidateDrawingNo, 'D-A');
  assert.deepEqual(
    context.page.data.ocrCandidates.map((candidate) => `${candidate.ship_no}/${candidate.pallet_no}`).sort(),
    ['H-A/P-A1', 'H-A/P-A2', 'H-B/P-B1'],
  );
  assert.match(context.page.data.scanMessage, /命中 3 个候选托盘/);
  assert.equal(context.page.data.bucketRows.length, 0);

  const chosen = context.page.data.ocrCandidates.find((candidate) => (
    candidate.ship_no === 'H-A' && candidate.pallet_no === 'P-A2'
  ));
  context.page.onCandidateTap(eventFor({ key: chosen.key }));
  const scope = context.page.data.selectedScope;
  assert.equal(scope.entry_mode, 'DRAWING');
  assert.equal(scope.target_kind, 'PALLET');
  assert.equal(scope.ship_no, 'H-A');
  assert.equal(scope.selection_key, 'D-A');
  assert.deepEqual(scope.pallet_nos, ['P-A1', 'P-A2']);
  assert.equal(context.page.data.bucketRows.length, 7);
  assert.equal(context.page.data.editableBucketCount, 5);
  assert.equal(context.page.data.unregisteredTotalText, '15');
  const editable = editableRows(context);
  assert.equal(editable.some((row) => row.pallet_no === 'P-B1'), false);
  assert.equal(editable.some((row) => row.material_spec === '规格丙'), true, 'whole candidate pallet includes other-drawing spec');
  assert.equal(context.page.data.reportedQuantity, '14');
  assert.equal(selectedRows(context).length, 0, 'N differs from all editable listed total: no automatic allocation');
  assert.equal(context.page.data.bucketRows.some((row) => row.registered && row.selected), false);
});

test('drawing with no candidate pallet opens a single DRAWING target; multiple DRAWING targets are offered as candidates', async () => {
  const state = makeInitialState();
  const handler = makeBackend(state);
  const solo = await openFromPhoto(handler, state, { drawing_no: 'D-SOLO', label_quantity: '4' });
  assert.equal(solo.page.data.selectedScope.entry_mode, 'DRAWING');
  assert.equal(solo.page.data.selectedScope.target_kind, 'DRAWING');
  assert.equal(solo.page.data.selectedScope.selection_key, 'D-SOLO');
  assert.equal(solo.page.data.bucketRows.length, 1);
  assert.equal(selectedRows(solo)[0].selected, true);
  assert.equal(selectedRows(solo)[0].actualQuantity, '4');

  const state2 = makeInitialState();
  const context = await openFromPhoto(makeBackend(state2), state2, { drawing_no: 'D-NOPAL', label_quantity: '4' });
  assert.equal(context.page.data.selectedScope, null);
  assert.equal(context.page.data.candidateKind, 'DRAWING_TARGET');
  assert.equal(context.page.data.ocrCandidates.length, 2);
  assert.ok(context.page.data.ocrCandidates.every((target) => target.target_kind === 'DRAWING'));
  const hA = context.page.data.ocrCandidates.find((target) => target.ship_no === 'H-A');
  context.page.onCandidateTap(eventFor({ key: hA.key }));
  assert.equal(context.page.data.selectedScope.target_kind, 'DRAWING');
  assert.equal(context.page.data.selectedScope.ship_no, 'H-A');
  assert.equal(context.page.data.bucketRows.length, 1);
});

test('manual input accepts pallet or drawing with exact rules, lists multiple candidates, and never guesses by item name or shows the whole pallet catalogue', async () => {
  const context = await makeContext();
  await openNote(context);
  const enter = (value) => {
    context.page.onManualLookupInput(eventFor({}, { value }));
    context.page.onManualLookupConfirm();
  };
  enter(' P-A1 ');
  assert.equal(context.page.data.selectedScope.selection_key, 'P-A1');
  assert.equal(context.page.data.selectedScope.entry_mode, 'PALLET');
  context.page.onCancelSelection();

  enter('D-A');
  assert.equal(context.page.data.selectedScope, null);
  assert.equal(context.page.data.candidateKind, 'PALLET_BY_DRAWING');
  assert.equal(context.page.data.ocrCandidates.length, 3);
  assert.equal(context.page.data.bucketRows.length, 0);
  context.page.onCancelSelection();

  enter('D-SOLO');
  assert.equal(context.page.data.selectedScope.target_kind, 'DRAWING');
  assert.equal(context.page.data.selectedScope.selection_key, 'D-SOLO');
  context.page.onCancelSelection();

  enter('P-COMMON');
  assert.equal(context.page.data.selectedScope, null);
  assert.equal(context.page.data.ocrCandidates.length, 2);
  assert.deepEqual(context.page.data.ocrCandidates.map((t) => t.ship_no).sort(), ['H-A', 'H-B']);
  context.page.onCancelSelection();

  enter('D-A');
  context.page.onCancelSelection();
  enter('p-a1');
  assert.equal(context.page.data.selectedScope, null);
  assert.match(context.page.data.manualLookupError, /未找到托盘号或图号/);
  enter('无图号法兰');
  assert.equal(context.page.data.selectedScope, null);
  assert.equal(context.page.data.ocrCandidates.length, 0);
  assert.match(context.page.data.manualLookupError, /未找到托盘号或图号/);
  context.page.onCancelSelection();
  assert.equal(context.page.data.bucketRows.length, 0);
  assert.equal(context.page.data.ocrCandidates.length, 0);
});

test('same pallet number on two ships yields explicit candidates for OCR; choosing H-B opens only that PALLET target', async () => {
  const state = makeInitialState();
  const context = await openFromPhoto(makeBackend(state), state, {
    pallet_no: 'P-COMMON', drawing_no: 'D-NOPE', label_quantity: '1',
  });
  assert.equal(context.page.data.selectedScope, null);
  assert.equal(context.page.data.candidateKind, 'PALLET_DIRECT');
  assert.equal(context.page.data.ocrCandidates.length, 2);
  assert.deepEqual(context.page.data.ocrCandidates.map((t) => t.ship_no).sort(), ['H-A', 'H-B']);
  const hB = context.page.data.ocrCandidates.find((target) => target.ship_no === 'H-B');
  context.page.onCandidateTap(eventFor({ key: hB.key }));
  assert.equal(context.page.data.selectedScope.entry_mode, 'PALLET');
  assert.equal(context.page.data.selectedScope.target_kind, 'PALLET');
  assert.equal(context.page.data.selectedScope.ship_no, 'H-B');
  assert.equal(context.page.data.selectedScope.selection_key, 'P-COMMON');
  assert.equal(context.page.data.bucketRows.length, 1);
  assert.equal(context.page.data.bucketRows[0].material_spec, '统配乙');
  assert.equal(context.page.data.bucketRows[0].selected, false);
});

test('MANUAL area contains only MANUAL targets, opens item-name buckets with null spec label, and submits MANUAL entry', async () => {
  const context = await makeContext();
  await openNote(context);
  assert.ok(context.page.data.manualTargets.length > 0);
  assert.ok(context.page.data.manualTargets.every((target) => target.target_kind === 'MANUAL'));
  assert.equal(context.page.data.manualTargets.some((target) => target.pallet_no || target.drawing_no), false);
  const manual = context.page.data.manualTargets.find((target) => target.item_name === '无图号法兰');
  context.page.onManualTargetTap(eventFor({ key: manual.key }));
  assert.equal(context.page.data.selectedScope.entry_mode, 'MANUAL');
  assert.equal(context.page.data.selectedScope.target_kind, 'MANUAL');
  assert.equal(context.page.data.selectedScope.selection_key, '无图号法兰');
  assert.equal(context.page.data.bucketRows.length, 2);
  assert.equal(context.page.data.bucketRows.some((row) => row.material_spec_text === '未填规格'), true);
  assert.equal(context.page.data.bucketRows.some((row) => row.material_spec === null), true);
  assert.equal(context.page.data.reportedQuantity, '', 'no prefill means no automatic full selection');

  await takePhoto(context, { label_quantity: '' }, { filePath: '/tmp/manual.jpg' });
  const nullRow = rowBySpec(context, null);
  toggleBucket(context, nullRow.key);
  setBucketQuantity(context, nullRow.key, '0');
  setBucketLocation(context, nullRow.key, ' M-01 ');
  setReported(context, '0');
  const row = rowBySpec(context, null);
  assert.equal(row.selected, true);
  assert.equal(row.actualQuantity, '0');
  await context.page.submitRegistration();
  const post = registrationPosts(context).at(-1);
  assert.deepEqual(post.data, {
    entry_mode: 'MANUAL',
    ship_no: 'H-A',
    item_name: '无图号法兰',
    reported_quantity: '0',
    allocations: [{
      target_kind: 'MANUAL',
      material_spec: null,
      actual_quantity: '0',
      actual_storage_location: 'M-01',
    }],
    label_photo_ids: ['10000000-0000-4000-8000-000000000001'],
  });
  assert.equal(context.page.data.selectedScope, null);
  assert.equal(context.page.data.draftPhotos.length, 0);
  assert.equal(context.page.data.registrationSuccess.includes('登记成功'), true);
});

test('N equal to all editable listed total auto-selects and pre-fills; changing N before manual edits does not auto-split; manual edits survive N changes until explicit full reset', async () => {
  const state = makeInitialState();
  const context = await openFromPhoto(makeBackend(state), state, {
    pallet_no: 'P-A1', label_quantity: '6',
  });
  assert.equal(selectedRows(context).length, 3);
  assert.deepEqual(
    selectedRows(context).map((row) => `${row.material_spec === null ? '<null>' : row.material_spec}:${row.actualQuantity}`).sort(),
    ['<null>:1', '规格乙:3', '规格甲:2'].sort(),
  );
  assert.equal(context.page.data.fullResetAvailable, true);

  setReported(context, '5');
  assert.equal(context.page.data.allocationTouched, false);
  assert.equal(selectedRows(context).length, 0, 'N differs: no proportional/order-based auto allocation');
  assert.equal(context.page.data.fullResetAvailable, false);
  setReported(context, '6');
  assert.equal(selectedRows(context).length, 3, 'default full returns when N equals listed total before manual edits');
  setReported(context, '5');
  assert.equal(selectedRows(context).length, 0);

  const first = rowBySpec(context, '规格甲');
  toggleBucket(context, first.key);
  assert.equal(context.page.data.allocationTouched, true);
  setBucketQuantity(context, first.key, '5');
  setBucketLocation(context, first.key, ' A-01 ');
  setReported(context, '4');
  assert.equal(rowBySpec(context, '规格甲').selected, true);
  assert.equal(rowBySpec(context, '规格甲').actualQuantity, '5');
  assert.equal(rowBySpec(context, '规格甲').actualLocation, ' A-01 ');
  assert.equal(selectedRows(context).length, 1, 'manual allocation is not overwritten');
  setReported(context, '6');
  assert.equal(selectedRows(context).length, 1, 'returning to full N does not silently overwrite manual allocation');
  assert.equal(rowBySpec(context, '规格甲').actualQuantity, '5');
  assert.equal(context.page.data.fullResetAvailable, true);
  context.page.onResetFullAllocation();
  assert.equal(selectedRows(context).length, 3);
  assert.equal(rowBySpec(context, '规格甲').actualQuantity, '2');
  assert.equal(rowBySpec(context, '规格乙').actualQuantity, '3');
  assert.equal(rowBySpec(context, null).actualQuantity, '1');
  assert.equal(rowBySpec(context, '规格甲').actualLocation, ' A-01 ', 'reset fills listed quantities only, preserves location');
  assert.equal(context.page.data.allocationTouched, false);
  assert.equal(registrationPosts(context).length, 0, 'reset never submits');
});

test('explicit zero is allowed for a manually selected bucket and stays selected when N changes', async () => {
  const state = makeInitialState();
  const context = await openFromPhoto(makeBackend(state), state, { pallet_no: 'P-A1' });
  assert.equal(context.page.data.reportedQuantity, '');
  const row = rowBySpec(context, '规格乙');
  toggleBucket(context, row.key);
  setBucketQuantity(context, row.key, '0');
  setBucketLocation(context, row.key, 'B-02');
  setReported(context, '0');
  assert.equal(rowBySpec(context, '规格乙').selected, true);
  assert.equal(rowBySpec(context, '规格乙').actualQuantity, '0');
  assert.equal(context.page.data.reportedQuantity, '0');
  await takePhoto(context, {});
  await context.page.submitRegistration();
  assert.equal(registrationPosts(context).length, 1);
  const allocation = registrationPosts(context)[0].data.allocations[0];
  assert.equal(allocation.material_spec, '规格乙');
  assert.equal(allocation.actual_quantity, '0');
  assert.equal(allocation.actual_storage_location, 'B-02');
});

test('page validation blocks missing/invalid N, missing bucket quantity/location, decimal/lower/upper violations, sum mismatch and missing photo without any POST', async () => {
  const state = makeInitialState();
  const context = await openFromPhoto(makeBackend(state), state, {
    pallet_no: 'P-A1', label_quantity: '6',
  });
  const row = rowBySpec(context, '规格甲');
  // Delete one location to trigger per-bucket error; other selected buckets are also missing.
  const withoutPhoto = context.page.data.draftPhotos;
  context.page.data.draftPhotos = [];
  context.page.setData({ draftPhotos: [] });
  await context.page.submitRegistration();
  assert.equal(registrationPosts(context).length, 0);
  assert.ok(context.page.data.photoError);
  assert.ok(rowBySpec(context, '规格甲').locationError, 'missing location attached to row');
  assert.ok(context.page.data.formError);

  context.page.setData({ draftPhotos: withoutPhoto });
  fillSelectedLocations(context);
  setReported(context, '0');
  await context.page.submitRegistration();
  assert.equal(registrationPosts(context).length, 0);
  assert.match(context.page.data.reportedQuantityError, /合计必须等于/);

  for (const bad of ['-1', '1.23456', '100000000000000', 'abc']) {
    setReported(context, '6');
    // Manual edits make the selected rows stable while we exercise the per-bucket numeric check.
    setBucketQuantity(context, rowBySpec(context, '规格甲').key, bad);
    await context.page.submitRegistration();
    assert.equal(registrationPosts(context).length, 0, bad);
    assert.ok(rowBySpec(context, '规格甲').quantityError, bad);
  }
  setReported(context, '6');
  setBucketQuantity(context, row.key, '2');
  setBucketLocation(context, row.key, '');
  await context.page.submitRegistration();
  assert.equal(registrationPosts(context).length, 0);
  assert.match(rowBySpec(context, '规格甲').locationError, /实际库位/);
});

test('PALLET submit sends all photos and cross-spec/same-pallet allocations, then clears draft, refreshes counts and shows the new event read-only', async () => {
  const state = makeInitialState();
  const context = await openFromPhoto(makeBackend(state), state, {
    pallet_no: 'P-A1', label_quantity: '6',
  });
  await takePhoto(context, { label_quantity: '' }, { filePath: '/tmp/second-label.jpg' });
  assert.equal(context.page.data.draftPhotos.length, 2);
  for (const row of selectedRows(context)) {
    setBucketLocation(context, row.key, ` ${row.material_spec || '无规格'}-库位 `);
  }
  const photoIds = context.page.data.draftPhotos.map((photo) => photo.photo_id);
  await context.page.submitRegistration();
  const posts = registrationPosts(context);
  assert.equal(posts.length, 1);
  const payload = posts[0].data;
  assert.deepEqual(Object.keys(payload).sort(), [
    'allocations', 'entry_mode', 'label_photo_ids', 'pallet_no', 'reported_quantity', 'ship_no',
  ]);
  assert.equal(payload.entry_mode, 'PALLET');
  assert.equal(payload.pallet_no, 'P-A1');
  assert.equal(payload.ship_no, 'H-A');
  assert.equal(payload.reported_quantity, '6');
  assert.deepEqual(payload.label_photo_ids, photoIds);
  assert.equal(payload.allocations.length, 3);
  assert.ok(payload.allocations.every((a) => a.target_kind === 'PALLET'));
  assert.equal(payload.allocations.some((a) => Object.hasOwn(a, 'pallet_no')), false);
  assert.deepEqual(payload.allocations.map((a) => a.material_spec).sort(), ['规格乙', '规格甲', null].sort());
  assert.equal(payload.allocations.reduce((sum, a) => sum + Number(a.actual_quantity), 0), 6);
  assert.ok(payload.allocations.every((a) => a.actual_storage_location.endsWith('-库位')));

  assert.equal(context.page.data.selectedScope, null);
  assert.equal(context.page.data.bucketRows.length, 0);
  assert.equal(context.page.data.draftPhotos.length, 0);
  assert.equal(context.page.data.registrations.length, 3);
  const event = context.page.data.registrations.at(-1);
  assert.equal(event.entry_mode, 'PALLET');
  assert.equal(event.selection_text, '托盘号 P-A1');
  assert.equal(event.reported_quantity_text, '6');
  assert.equal(event.allocations.length, 3);
  assert.equal(event.label_photos.length, 2);
  assert.equal(event.recorded_by_text, 'tester');
  assert.equal(context.page.data.countSession.bucket_registered, 6);
  assert.equal(context.page.data.countSession.bucket_unregistered, 12);
  const updatedNote = context.page.data.deliveryNotes.find((note) => note.delivery_note_no === 'DN-OPEN');
  assert.equal(updatedNote.bucket_registered, 6);
  const pallet = context.page.data.targets.find((target) => target.pallet_no === 'P-A1' && target.ship_no === 'H-A');
  assert.equal(pallet.bucket_unregistered, 0);
  assert.equal(pallet.buckets.filter((bucket) => bucket.registered).length, 4);
});

test('DRAWING candidate submission spans multiple pallets and specs, each PALLET allocation carries its real pallet_no', async () => {
  const state = makeInitialState();
  const context = await openFromPhoto(makeBackend(state), state, {
    drawing_no: 'D-A', label_quantity: '14',
  });
  // OCR only offers candidates. Choose either H-A pallet to open the same H-A candidate set (5 editable buckets, total 15).
  const hA = context.page.data.ocrCandidates.find((candidate) => candidate.ship_no === 'H-A');
  context.page.onCandidateTap(eventFor({ key: hA.key }));
  assert.equal(selectedRows(context).length, 0);
  // Set N to the all-unregistered candidate bucket total (15), including P-A1's other specs.
  setReported(context, '15');
  assert.equal(selectedRows(context).length, 5);
  for (const row of selectedRows(context)) {
    setBucketLocation(context, row.key, `${row.pallet_no}-${row.material_spec || '无规格'}-LOC`);
  }
  await context.page.submitRegistration();
  const payload = registrationPosts(context)[0].data;
  assert.equal(payload.entry_mode, 'DRAWING');
  assert.equal(payload.drawing_no, 'D-A');
  assert.equal(Object.hasOwn(payload, 'pallet_no'), false);
  assert.equal(payload.reported_quantity, '15');
  assert.equal(payload.allocations.length, 5);
  assert.ok(payload.allocations.every((allocation) => allocation.target_kind === 'PALLET'));
  assert.deepEqual(
    Array.from(new Set(payload.allocations.map((allocation) => allocation.pallet_no))).sort(),
    ['P-A1', 'P-A2'],
  );
  for (const allocation of payload.allocations) {
    assert.ok(allocation.pallet_no, 'DRAWING candidate allocations carry real pallet_no');
    assert.equal(allocation.actual_storage_location.includes(allocation.pallet_no), true);
  }
  assert.deepEqual(
    payload.allocations.map((allocation) => `${allocation.pallet_no}:${allocation.material_spec}`).sort(),
    [
      'P-A1:规格乙', 'P-A1:规格甲', 'P-A1:null', 'P-A2:规格丙', 'P-A2:规格甲',
    ].sort(),
  );
  const event = context.page.data.registrations.at(-1);
  assert.equal(event.entry_mode, 'DRAWING');
  assert.equal(event.selection_text, '图号 D-A');
  assert.equal(event.allocations.length, 5);
  assert.deepEqual(
    Array.from(new Set(event.allocations.map((a) => a.object_text))).sort(),
    ['托盘 P-A1', '托盘 P-A2'],
  );
  assert.equal(event.recorded_at_text, '12-27 14:00');
});

test('422 validation keeps selected buckets, quantities, locations and photos; the next retry succeeds once', async () => {
  const state = makeInitialState();
  const context = await openFromPhoto(makeBackend(state), state, {
    pallet_no: 'P-A1', label_quantity: '6',
  });
  fillSelectedLocations(context);
  const beforeScope = context.page.data.selectedScope.key;
  const beforeRows = clone(context.page.data.bucketRows);
  state.registrationOutcomes.push(requestError(
    422,
    'prewarehouse_drawing_count_registration_invalid',
    '校验失败',
    { diagnostics: [{ code: 'REPORTED_QUANTITY_MISMATCH' }] },
  ));
  await context.page.submitRegistration();
  assert.equal(context.page.data.selectedScope.key, beforeScope);
  assert.deepEqual(context.page.data.bucketRows, beforeRows);
  assert.equal(context.page.data.draftPhotos.length, 1);
  assert.match(context.page.data.submitError, /各桶实收数量合计必须等于本次实收总数 N/);
  assert.equal(context.page.data.sessionStale, false);
  assert.equal(context.page.data.submitting, false);
  await context.page.submitRegistration();
  assert.equal(registrationPosts(context).length, 2);
  assert.equal(context.page.data.selectedScope, null);
  assert.equal(context.page.data.registrationSuccess.includes('登记成功'), true);
});

test('network failure keeps the draft and photos for retry, and a locked duplicate submit sends only one POST', async () => {
  const state = makeInitialState();
  const context = await openFromPhoto(makeBackend(state), state, {
    pallet_no: 'P-A1', label_quantity: '6',
  });
  fillSelectedLocations(context);
  const beforeRows = clone(context.page.data.bucketRows);
  state.registrationOutcomes.push(networkError());
  await context.page.submitRegistration();
  assert.equal(context.page.data.selectedScope.key?.includes('PALLET'), true);
  assert.deepEqual(context.page.data.bucketRows, beforeRows);
  assert.equal(context.page.data.draftPhotos.length, 1);
  assert.match(context.page.data.submitError, /网络连接失败/);
  assert.equal(context.page.data.sessionStale, false);

  const gate = deferred();
  let gated = 0;
  const original = context.page.data;
  context.setHandler(async (options) => {
    if (isRegistrationCall(options)) {
      gated += 1;
      await gate.promise;
    }
    return context.handler(options);
  });
  const first = context.page.submitRegistration();
  await tick();
  assert.equal(context.page.data.submitting, true);
  const duplicate = context.page.submitRegistration();
  await tick();
  assert.equal(gated, 1);
  gate.resolve();
  await Promise.all([first, duplicate]);
  assert.equal(context.page.data.submitting, false);
  assert.equal(context.page.data.selectedScope, null);
  assert.equal(context.page.data.registrationSuccess.includes('登记成功'), true);
  assert.ok(original.bucketRows.length > 0);
});

test('409 already-registered re-fetches the session, drops the newly registered bucket from editable draft, and blocks blind resubmit', async () => {
  const state = makeInitialState();
  const context = await openFromPhoto(makeBackend(state), state, {
    pallet_no: 'P-A1', label_quantity: '6',
  });
  fillSelectedLocations(context);
  // Another operator registers one selected bucket after this page loaded.
  context.handler.registerDirect(OPEN_ID, {
    entry_mode: 'PALLET',
    ship_no: 'H-A',
    pallet_no: 'P-A1',
    reported_quantity: '2',
    allocations: [{
      target_kind: 'PALLET', material_spec: '规格甲', actual_quantity: '2', actual_storage_location: '别处',
    }],
    label_photo_ids: [],
  });
  await context.page.submitRegistration();
  const sessionGets = context.calls.filter(isSessionGet).length;
  assert.equal(sessionGets, 2, 'open + conflict resync');
  assert.equal(context.page.data.sessionStale, false);
  assert.equal(context.page.data.submitting, false);
  assert.match(context.page.data.submitError, /已登记，不能重复登记或修改/);
  assert.equal(rowBySpec(context, '规格甲').registered, true);
  assert.equal(rowBySpec(context, '规格甲').selected, false);
  assert.equal(rowBySpec(context, '规格甲').actualQuantity, '');
  assert.equal(rowBySpec(context, '规格乙').selected, true);
  assert.equal(rowBySpec(context, '规格乙').actualQuantity, '3');
  assert.equal(rowBySpec(context, '规格乙').actualLocation, ' A-01 ');
  assert.equal(context.page.data.reportedQuantity, '6');
  assert.equal(registrationPosts(context).length, 1, 'only the conflicted POST; no blind resubmit');
  // Revise N to the remaining listed total; only the two remaining buckets are sent.
  setReported(context, '4');
  assert.equal(selectedRows(context).length, 2);
  assert.equal(selectedRows(context).some((row) => row.material_spec === '规格甲'), false);
  for (const row of selectedRows(context)) setBucketLocation(context, row.key, 'A-02');
  await context.page.submitRegistration();
  assert.equal(registrationPosts(context).length, 2);
  const retry = registrationPosts(context).at(-1).data;
  assert.equal(retry.reported_quantity, '4');
  assert.deepEqual(retry.allocations.map((a) => a.material_spec).sort(), ['规格乙', null].sort());
  assert.equal(retry.allocations.some((a) => a.material_spec === '规格甲'), false);
  assert.equal(context.page.data.selectedScope, null);
  assert.equal(context.page.data.registrations.length, 4);
});

test('409 closed resync turns the workbench fully readonly; failed resync keeps stale draft blocked until explicit reload succeeds', async () => {
  const state = makeInitialState();
  const context = await openFromPhoto(makeBackend(state), state, {
    pallet_no: 'P-A1', label_quantity: '6',
  });
  fillSelectedLocations(context);
  const item = state.sessions.get(OPEN_ID);
  item.session.status = 'CLOSED';
  syncItem(state, item);
  await context.page.submitRegistration();
  assert.equal(context.page.data.countSession.status, 'CLOSED');
  assert.equal(context.page.data.selectedScope, null);
  assert.equal(context.page.data.bucketRows.length, 0);
  assert.equal(context.page.data.draftPhotos.length, 0);
  assert.equal(context.page.data.sessionStale, false);
  const before = context.calls.length;
  await context.page.submitRegistration();
  assert.equal(context.calls.length, before);

  const state2 = makeInitialState();
  const second = await openFromPhoto(makeBackend(state2), state2, {
    pallet_no: 'P-A1', label_quantity: '6',
  });
  fillSelectedLocations(second);
  const item2 = state2.sessions.get(OPEN_ID);
  item2.session.status = 'CLOSED';
  syncItem(state2, item2);
  state2.failNextSessionGet = networkError();
  await second.page.submitRegistration();
  assert.equal(second.page.data.sessionStale, true);
  assert.equal(second.page.data.countSession.status, 'OPEN');
  assert.equal(selectedRows(second).length, 3, 'stale draft kept but blocked');
  assert.match(second.page.data.submitError, /已标记清点完毕/);
  setReported(second, '1');
  await second.page.submitRegistration();
  assert.equal(registrationPosts(second).length, 1, 'stale session blocks further POST');
  await second.page.onRetrySession();
  assert.equal(second.page.data.countSession.status, 'CLOSED');
  assert.equal(second.page.data.sessionStale, false);
  assert.equal(second.page.data.selectedScope, null);
});

test('close confirmation uses bucket_unregistered, cancel does not POST, confirm closes once and already-closed is idempotent readonly', async () => {
  const context = await makeContext();
  await openNote(context);
  context.setModalResponder({ confirm: false });
  await context.page.onCloseSession();
  assert.equal(context.modalCalls.length, 1);
  assert.match(context.modalCalls[0].content, /未登记对象规格桶 15 个/);
  assert.doesNotMatch(context.modalCalls[0].content, /图号组|无图号物资 \d+ 组/);
  assert.equal(context.calls.some(isCloseCall), false);
  assert.equal(context.page.data.countSession.status, 'OPEN');

  context.setModalResponder({ confirm: true });
  await context.page.onCloseSession();
  assert.equal(context.calls.filter(isCloseCall).length, 1);
  assert.equal(context.page.data.countSession.status, 'CLOSED');
  assert.equal(context.page.data.selectedScope, null);
  assert.equal(context.page.data.bucketRows.length, 0);
  assert.equal(context.page.data.registrations.length, 2);
  assert.equal(context.page.data.countSession.bucket_unregistered, 15);

  const before = context.calls.length;
  await context.page.onCloseSession();
  assert.equal(context.calls.length, before, 'closed has no close entry');
});

test('pull-down refresh preserves an editable draft, then reflects an external registration as readonly; warehouse switch resets all state', async () => {
  const state = makeInitialState();
  const context = await openFromPhoto(makeBackend(state), state, {
    pallet_no: 'P-A1', label_quantity: '6',
  });
  const one = rowBySpec(context, '规格甲');
  setBucketLocation(context, one.key, 'A-X');
  await context.page.onPullDownRefresh();
  assert.equal(rowBySpec(context, '规格甲').actualLocation, 'A-X');
  assert.equal(rowBySpec(context, '规格甲').selected, true);
  assert.equal(context.page.data.draftPhotos.length, 1);
  assert.equal(context.stopPullDownCount(), 1);

  const external = state.sessions.get(OPEN_ID);
  for (const bucket of external.targets.find((t) => t.target_kind === 'PALLET' && t.pallet_no === 'P-A1').buckets) {
    if (!bucket.registered) {
      bucket.registered = true;
      bucket.receipt_id = `EXT-${bucket.material_spec}`;
      bucket.registered_quantity = bucket.listed_quantity;
    }
  }
  syncItem(state, external);
  await context.page.onPullDownRefresh();
  assert.equal(context.page.data.selectedScope.all_registered, true);
  assert.equal(context.page.data.editableBucketCount, 0);
  assert.equal(context.page.data.bucketRows.every((row) => row.registered), true);
  assert.equal(context.page.data.draftPhotos.length, 0);
  assert.equal(context.page.data.reportedQuantity, '');

  context.setSession({
    warehouseId: 22,
    user: { role: 'RECEIVER', allowed_pages: ['dashboard', 'inbound'] },
  });
  state.notes.push({
    ...clone(state.notes[0]),
    warehouse_id: 22,
    delivery_note_no: 'DN-W22',
  });
  await context.page.onShow();
  assert.equal(context.page.data.warehouseId, '22');
  assert.equal(context.page.data.activeSessionId, '');
  assert.equal(context.page.data.targets.length, 0);
  assert.equal(context.page.data.selectedScope, null);
  assert.equal(context.page.data.draftPhotos.length, 0);
  assert.equal(context.page.data.deliveryNotes.some((note) => note.delivery_note_no === 'DN-W22'), true);
});

test('late list/session/registration/upload results after warehouse change or unload cannot overwrite new data', async () => {
  const state = makeInitialState();
  const handler = makeBackend(state);
  const gate = deferred();
  const gatedHandler = async (options) => {
    if (isRegistrationCall(options)) await gate.promise;
    return handler(options);
  };
  gatedHandler.handleUpload = handler.handleUpload;
  const context = setupPage(gatedHandler);
  context.state = state;
  context.handler = handler;
  await context.page.onShow();
  await openNote(context);
  await takePhoto(context, { pallet_no: 'P-A1', label_quantity: '6' });
  fillSelectedLocations(context);
  const pendingSubmit = context.page.submitRegistration();
  await tick();
  assert.equal(context.page.data.submitting, true);
  context.setSession({
    warehouseId: 22,
    user: { role: 'RECEIVER', allowed_pages: ['dashboard', 'inbound'] },
  });
  await context.page.onShow();
  assert.equal(context.page.data.warehouseId, '22');
  assert.equal(context.page.data.selectedScope, null);
  assert.equal(context.page.data.activeSessionId, '');
  gate.resolve();
  await pendingSubmit;
  assert.equal(context.page.data.warehouseId, '22');
  assert.equal(context.page.data.selectedScope, null);
  assert.equal(context.page.data.countSession, null);
  assert.equal(context.page.data.registrationSuccess, '');

  // A late session/list result after onUnload is ignored too.
  const state2 = makeInitialState();
  const handler2 = makeBackend(state2);
  const listGate = deferred();
  let gated = 0;
  const context2 = setupPage(async (options) => {
    if (isListGet(options) && !gated) {
      gated += 1;
      await listGate.promise;
    }
    return handler2(options);
  });
  context2.state = state2;
  context2.handler = handler2;
  const loadPromise = context2.page.onShow();
  await tick();
  context2.page.onUnload();
  listGate.resolve();
  await loadPromise;
  assert.equal(context2.page.data.deliveryNotes.length, 0);
  assert.equal(context2.page.data.listError, '');

  // Late chooseMedia/upload after warehouse switch is ignored.
  const state3 = makeInitialState();
  const handler3 = makeBackend(state3);
  const mediaGate = deferred();
  const context3 = setupPage(handler3);
  context3.state = state3;
  context3.handler = handler3;
  await context3.page.onShow();
  await openNote(context3);
  context3.setChooseMedia(async () => mediaGate.promise);
  const photoPromise = context3.page.onTakeLabelPhoto();
  await tick();
  context3.setSession({
    warehouseId: 22,
    user: { role: 'RECEIVER', allowed_pages: ['dashboard', 'inbound'] },
  });
  await context3.page.onShow();
  mediaGate.resolve({ tempFiles: [{ tempFilePath: '/tmp/late.jpg' }] });
  await photoPromise;
  assert.equal(context3.uploads.length, 0);
  assert.equal(context3.page.data.uploading, false);
  assert.equal(context3.page.data.draftPhotos.length, 0);
});

test('page source exposes object×spec workbench copy and no legacy group fields, scanCode or raw record_id', () => {
  const root = path.join(__dirname, '..');
  const page = fs.readFileSync(path.join(root, 'pages/prewarehouse-count/index.js'), 'utf8');
  const template = fs.readFileSync(path.join(root, 'pages/prewarehouse-count/index.wxml'), 'utf8');
  const helper = fs.readFileSync(path.join(root, 'utils/prewarehouse-count.js'), 'utf8');
  const sources = `${page}\n${template}\n${helper}`;
  for (const expected of [
    'wx.chooseMedia',
    'upload({',
    '拍照识别吊牌（托盘号优先）',
    '本次实收总数 N（必填，可填 0）',
    '按满量重填（只填清单数，不提交）',
    '已登记记录（只读）',
    '标记清点完毕',
  ]) {
    assert.ok(`${page}\n${template}`.includes(expected), expected);
  }
  assert.ok(helper.includes('/shipyard/prewarehouse/drawing-counting'));
  assert.ok(helper.includes('buildSelectionScope'));
  assert.ok(page.includes('validateRegistrationForm'));
  for (const retired of [
    'wx.scanCode',
    'group_kind',
    'selectedGroup',
    'drawing_registered',
    'drawing_unregistered',
    'manual_registered',
    'manual_unregistered',
    'record_id',
    '/prewarehouse/counting',
  ]) {
    assert.equal(sources.includes(retired), false, retired);
  }
  assert.equal(template.includes('改数量'), false);
  assert.equal(template.includes('撤销'), false);
  assert.equal(template.includes('重开按钮'), false);
});

test('permission confirmation retries after missing allowed_pages and then loads the B163 workbench', async () => {
  const state = makeInitialState();
  const base = makeBackend(state);
  let authState = 'missing';
  const handler = async (options) => {
    if (options.path === '/auth/me') {
      if (authState === 'missing') return {};
      if (authState === 'error') throw networkError();
      return { allowed_pages: ['dashboard', 'inbound'] };
    }
    return base(options);
  };
  handler.handleUpload = base.handleUpload;
  const context = setupPage(handler, {
    session: { warehouseId: 11, user: { role: 'RECEIVER' } },
  });
  await context.onLoadResult;
  assert.equal(context.page.data.canUse, false);
  assert.equal(context.page.data.permissionRetryable, true);
  assert.match(context.page.data.accessError, /未能确认当前账号的作业权限/);
  assert.equal(context.calls.some(isListGet), false);

  authState = 'error';
  await context.page.onRetryPermission();
  assert.equal(context.page.data.canUse, false);
  assert.equal(context.page.data.permissionRetryable, true);
  assert.match(context.page.data.accessError, /无法确认/);
  assert.equal(context.calls.some(isListGet), false);

  authState = 'ok';
  await context.page.onRetryPermission();
  assert.equal(context.page.data.canUse, true);
  assert.equal(context.page.data.permissionRetryable, false);
  assert.equal(context.calls.filter(isListGet).length, 1);
  assert.equal(context.savedSessions.at(-1).user.allowed_pages.includes('inbound'), true);
});

test('list loading errors expose retry and a successful reload replaces them; empty list is distinct', async () => {
  const state = makeInitialState();
  const base = makeBackend(state);
  let fail = true;
  const handler = async (options) => {
    if (isListGet(options) && fail) {
      fail = false;
      throw networkError();
    }
    return base(options);
  };
  handler.handleUpload = base.handleUpload;
  const context = setupPage(handler);
  context.state = state;
  context.handler = handler;
  await context.page.onShow();
  assert.match(context.page.data.listError, /网络连接失败/);
  assert.equal(context.page.data.listLoading, false);
  assert.equal(context.page.data.deliveryNotes.length, 0);
  await context.page.onRetryList();
  assert.equal(context.page.data.listError, '');
  assert.equal(context.page.data.deliveryNotes.length, 3);

  const emptyState = makeInitialState();
  emptyState.notes = [];
  const empty = await loadList(makeBackend(emptyState));
  assert.equal(empty.page.data.listError, '');
  assert.equal(empty.page.data.listLoading, false);
  assert.equal(empty.page.data.deliveryNotes.length, 0);
  assert.equal(empty.page.data.listTotal, 0);
});

test('opening a NOT_STARTED note that became CLOSED returns 409, reloads the list and retry reads readonly detail', async () => {
  const state = makeInitialState();
  const base = makeBackend(state);
  let intercept = true;
  const handler = async (options) => {
    if (intercept && methodOf(options) === 'POST'
      && urlOf(options).pathname === SESSIONS_PATH) {
      intercept = false;
      const index = state.notes.findIndex((note) => note.delivery_note_no === 'DN-NEW');
      const note = state.notes[index];
      const closed = {
        session: {
          ...clone(note),
          session_id: NEW_ID,
          status: 'CLOSED',
          closed_by: 'another-user',
          closed_at: '2026-12-27T04:00:00Z',
        },
        targets: clone(state.noteTargets['DN-NEW']),
        registrations: [],
      };
      state.sessions.set(NEW_ID, closed);
      state.notes[index] = clone(closed.session);
      throw requestError(409, 'prewarehouse_drawing_count_session_closed', '已关闭');
    }
    return base(options);
  };
  handler.handleUpload = base.handleUpload;
  const context = await loadList(handler);
  context.state = state;
  context.handler = handler;
  await openNote(context, 'DN-NEW');
  assert.match(context.page.data.openError, /已标记清点完毕/);
  assert.equal(context.page.data.openRetryNoteNo, 'DN-NEW');
  assert.equal(context.page.data.activeSessionId, '');
  const reloaded = context.page.data.deliveryNotes.find((note) => note.delivery_note_no === 'DN-NEW');
  assert.equal(reloaded.status, 'CLOSED');
  assert.equal(reloaded.session_id, NEW_ID);

  await context.page.onRetryOpen();
  assert.equal(context.page.data.countSession.status, 'CLOSED');
  assert.equal(context.page.data.activeSessionId, NEW_ID);
  assert.equal(context.page.data.selectedScope, null);
  assert.equal(context.page.data.registrationSuccess, '');
});

test('upload failure keeps the pending file and prior draft, retry reuses the same path and appends one photo', async () => {
  const state = makeInitialState();
  const handler = makeBackend(state);
  const context = await loadList(handler);
  context.state = state;
  context.handler = handler;
  await openNote(context);
  state.uploadOutcomes.push({ error: networkError() });
  context.setChooseMedia(async () => ({ tempFiles: [{ tempFilePath: '/tmp/retry-label.jpg' }] }));
  await context.page.onTakeLabelPhoto();
  assert.equal(context.uploads.length, 1);
  assert.equal(context.uploads[0].filePath, '/tmp/retry-label.jpg');
  assert.match(context.page.data.uploadError, /照片上传失败|网络连接失败/);
  assert.equal(context.page.data.pendingPhotoPath, '/tmp/retry-label.jpg');
  assert.equal(context.page.data.uploading, false);
  assert.equal(context.page.data.draftPhotos.length, 0);

  state.uploadOutcomes.push({
    recognition: recognitionFields({ pallet_no: 'P-A1', label_quantity: '6' }),
  });
  await context.page.onRetryUploadPhoto();
  assert.equal(context.uploads.length, 2);
  assert.equal(context.uploads[1].filePath, '/tmp/retry-label.jpg');
  assert.equal(context.page.data.pendingPhotoPath, '');
  assert.equal(context.page.data.uploadError, '');
  assert.equal(context.page.data.draftPhotos.length, 1);
  assert.equal(context.page.data.draftPhotos[0].preview_path, '/tmp/retry-label.jpg');
  assert.equal(context.page.data.selectedScope.selection_key, 'P-A1');
  assert.equal(context.page.data.selectedScope.entry_mode, 'PALLET');
});

test('unreadable OCR keeps the full photo, reports no match clearly and still allows manual exact lookup', async () => {
  const state = makeInitialState();
  const context = await openFromPhoto(makeBackend(state), state, {}, { status: 'UNREADABLE' });
  assert.equal(context.page.data.selectedScope, null);
  assert.equal(context.page.data.draftPhotos.length, 1);
  assert.match(context.page.data.draftPhotos[0].recognition_label, /未识别清楚/);
  assert.equal(context.page.data.uploadError, '');
  assert.match(context.page.data.scanMessage, /未识别到有效托盘号或图号/);
  assert.equal(context.page.data.manualLookup, '');

  context.page.onManualLookupInput(eventFor({}, { value: 'P-A1' }));
  context.page.onManualLookupConfirm();
  assert.equal(context.page.data.selectedScope.selection_key, 'P-A1');
  assert.equal(context.page.data.selectedScope.ship_no, 'H-A');
  assert.equal(context.page.data.draftPhotos.length, 1, 'manual lookup after unreadable OCR keeps the photo');
  assert.equal(context.page.data.reportedQuantity, '');
});

test('canceling chooseMedia clears uploading without an upload or error', async () => {
  const context = await makeContext();
  await openNote(context);
  context.setChooseMedia(async () => {
    const error = new Error('chooseMedia:fail cancel');
    error.errMsg = 'chooseMedia:fail cancel';
    throw error;
  });
  await context.page.onTakeLabelPhoto();
  assert.equal(context.uploads.length, 0);
  assert.equal(context.page.data.uploading, false);
  assert.equal(context.page.data.uploadError, '');
  assert.equal(context.page.data.draftPhotos.length, 0);
});

test('upload while an editable selection is open stays on that selection, appends photos, and only fills a blank N once', async () => {
  const context = await makeContext();
  await openNote(context);
  context.page.onManualLookupInput(eventFor({}, { value: 'P-A1' }));
  context.page.onManualLookupConfirm();
  assert.equal(context.page.data.selectedScope.selection_key, 'P-A1');
  assert.equal(context.page.data.reportedQuantity, '');
  assert.equal(context.page.data.bucketRows.some((row) => row.selected), false);

  await takePhoto(context, {
    pallet_no: 'P-A2', drawing_no: 'D-A', label_quantity: '6',
  }, { filePath: '/tmp/stay-1.jpg' });
  assert.equal(context.page.data.selectedScope.entry_mode, 'PALLET');
  assert.equal(context.page.data.selectedScope.selection_key, 'P-A1');
  assert.equal(context.page.data.reportedQuantity, '6');
  assert.equal(selectedRows(context).length, 3);
  assert.equal(context.page.data.draftPhotos.length, 1);
  assert.match(context.page.data.scanMessage, /照片已加入当前登记/);
  const before = selectedRows(context).map((row) => [row.key, row.actualQuantity]);

  await takePhoto(context, {
    pallet_no: 'P-A2', drawing_no: 'D-A', label_quantity: '9',
  }, { filePath: '/tmp/stay-2.jpg' });
  assert.equal(context.page.data.selectedScope.selection_key, 'P-A1');
  assert.equal(context.page.data.reportedQuantity, '6', 'non-blank N is never overwritten by a later photo');
  assert.deepEqual(selectedRows(context).map((row) => [row.key, row.actualQuantity]), before);
  assert.equal(context.page.data.draftPhotos.length, 2);
  assert.equal(context.uploads.length, 2);
});

test('close network failure keeps the session OPEN and retry closes; an already-closed 200 response is applied read-only', async () => {
  const context = await makeContext();
  const state = context.state;
  await openNote(context);
  state.closeOutcomes.push(networkError());
  await context.page.onCloseSession();
  assert.match(context.page.data.closeError, /网络连接失败/);
  assert.equal(context.page.data.countSession.status, 'OPEN');
  assert.equal(context.page.data.closing, false);
  await context.page.onCloseSession();
  assert.equal(context.calls.filter(isCloseCall).length, 2);
  assert.equal(context.page.data.countSession.status, 'CLOSED');
  assert.equal(context.page.data.closeError, '');

  const state2 = makeInitialState();
  const context2 = await loadList(makeBackend(state2));
  await openNote(context2);
  const item = state2.sessions.get(OPEN_ID);
  item.session.status = 'CLOSED';
  item.session.closed_by = 'another-user';
  item.session.closed_at = '2026-12-27T08:00:00Z';
  syncItem(state2, item);
  await context2.page.onCloseSession();
  assert.equal(context2.calls.filter(isCloseCall).length, 1);
  assert.equal(context2.page.data.countSession.status, 'CLOSED');
  assert.equal(context2.page.data.countSession.closed_by_text, 'another-user');
  assert.equal(context2.page.data.selectedScope, null);
  assert.equal(context2.page.data.registrations.length, 2);
});

test('back to list clears the draft and photos and reloads bucket counts', async () => {
  const state = makeInitialState();
  const context = await openFromPhoto(makeBackend(state), state, {
    pallet_no: 'P-A1', label_quantity: '6',
  });
  fillSelectedLocations(context);
  await context.page.onBackToList();
  assert.equal(context.page.data.activeSessionId, '');
  assert.equal(context.page.data.countSession, null);
  assert.equal(context.page.data.targets.length, 0);
  assert.equal(context.page.data.selectedScope, null);
  assert.equal(context.page.data.bucketRows.length, 0);
  assert.equal(context.page.data.draftPhotos.length, 0);
  assert.equal(context.page.data.reportedQuantity, '');
  assert.equal(context.calls.filter(isListGet).length, 2);
  assert.equal(context.page.data.deliveryNotes.length, 3);
});

test('late session refresh after warehouse change is discarded even when it resolves later', async () => {
  const state = makeInitialState();
  const base = makeBackend(state);
  const context = await loadList(base);
  context.state = state;
  context.handler = base;
  await openNote(context);
  const gate = deferred();
  let gateOnce = false;
  context.setHandler(async (options) => {
    if (isSessionGet(options) && !gateOnce) {
      gateOnce = true;
      await gate.promise;
    }
    return base(options);
  });
  const refresh = context.page.onPullDownRefresh();
  await tick();
  assert.equal(context.page.data.sessionRefreshing, true);
  context.setSession({
    warehouseId: 22,
    user: { role: 'RECEIVER', allowed_pages: ['dashboard', 'inbound'] },
  });
  state.notes.push({
    ...clone(state.notes[0]),
    warehouse_id: 22,
    delivery_note_no: 'DN-W22',
  });
  await context.page.onShow();
  assert.equal(context.page.data.warehouseId, '22');
  assert.equal(context.page.data.activeSessionId, '');
  gate.resolve();
  await refresh;
  assert.equal(context.page.data.warehouseId, '22');
  assert.equal(context.page.data.activeSessionId, '');
  assert.equal(context.page.data.countSession, null);
  assert.equal(context.page.data.deliveryNotes.some((note) => note.delivery_note_no === 'DN-W22'), true);
});

test('a fully registered object opens readonly, has no N/bucket editing, and sends no request', async () => {
  const context = await makeContext();
  await openNote(context);
  const target = context.page.data.manualTargets.find((item) => item.item_name === '已登记手工物资');
  context.page.onManualTargetTap(eventFor({ key: target.key }));
  assert.equal(context.page.data.selectedScope.all_registered, true);
  assert.equal(context.page.data.editableBucketCount, 0);
  assert.equal(context.page.data.bucketRows.length, 1);
  assert.equal(context.page.data.bucketRows[0].registered, true);
  assert.equal(context.page.data.bucketRows[0].selected, false);
  assert.equal(context.page.data.bucketRows[0].actualQuantity, '');
  assert.equal(context.page.data.fullResetAvailable, false);
  setReported(context, '5');
  assert.equal(context.page.data.reportedQuantity, '');
  toggleBucket(context, context.page.data.bucketRows[0].key);
  assert.equal(context.page.data.bucketRows[0].selected, false);
  await context.page.submitRegistration();
  context.page.onResetFullAllocation();
  assert.equal(registrationPosts(context).length, 0);
  assert.equal(context.page.data.bucketRows[0].actualQuantity, '');
});

test('page accepts the exact 14+4 decimal upper boundary without float rounding and rejects a value above it', async () => {
  const context = await makeContext();
  await openNote(context);
  context.page.onManualLookupInput(eventFor({}, { value: 'P-A1' }));
  context.page.onManualLookupConfirm();
  await takePhoto(context, {}, { filePath: '/tmp/max-boundary.jpg' });
  const row = rowBySpec(context, '规格甲');
  toggleBucket(context, row.key);
  setBucketQuantity(context, row.key, '99999999999999.9999');
  setBucketLocation(context, row.key, 'MAX-LOC');
  setReported(context, '99999999999999.99995');
  await context.page.submitRegistration();
  assert.equal(registrationPosts(context).length, 0);
  assert.ok(context.page.data.reportedQuantityError);

  setReported(context, '99999999999999.9999');
  await context.page.submitRegistration();
  assert.equal(registrationPosts(context).length, 1);
  const payload = registrationPosts(context)[0].data;
  assert.equal(payload.reported_quantity, '99999999999999.9999');
  assert.equal(payload.allocations.length, 1);
  assert.equal(payload.allocations[0].actual_quantity, '99999999999999.9999');
  assert.equal(payload.allocations[0].actual_storage_location, 'MAX-LOC');
  assert.equal(context.page.data.selectedScope, null);
});

test('a lost success response followed by 409 resync removes newly bound photos, keeps the remaining bucket draft, and a new photo lets retry succeed', async () => {
  const state = makeInitialState();
  const base = makeBackend(state);
  let loseNextResponse = true;
  const wrapped = async (options) => {
    if (isRegistrationCall(options) && loseNextResponse) {
      loseNextResponse = false;
      await base(options);
      throw networkError();
    }
    return base(options);
  };
  wrapped.handleUpload = base.handleUpload;
  const context = await loadList(wrapped);
  context.state = state;
  context.handler = base;
  await openNote(context);
  context.page.onManualLookupInput(eventFor({}, { value: 'P-A1' }));
  context.page.onManualLookupConfirm();
  await takePhoto(context, {}, { filePath: '/tmp/lost-response-first.jpg' });

  const firstBucket = rowBySpec(context, '规格甲');
  toggleBucket(context, firstBucket.key);
  setBucketQuantity(context, firstBucket.key, '2');
  setBucketLocation(context, firstBucket.key, 'FIRST-LOC');
  setReported(context, '2');
  await context.page.submitRegistration();
  assert.match(context.page.data.submitError, /网络连接失败/);
  assert.equal(context.page.data.draftPhotos.length, 1);
  const boundPhotoId = context.page.data.draftPhotos[0].photo_id;
  assert.equal(
    state.sessions.get(OPEN_ID).targets.find((t) => t.target_kind === 'PALLET' && t.pallet_no === 'P-A1')
      .buckets.find((bucket) => bucket.material_spec === '规格甲').registered,
    true,
    'server committed the first POST even though its response was lost',
  );
  assert.equal(state.sessions.get(OPEN_ID).registrations.at(-1).label_photos[0].photo_id, boundPhotoId);

  // Retry gets 409 because the first request actually committed. Resync must
  // remove the now-bound photo but keep the remaining editable selection draft.
  await context.page.submitRegistration();
  assert.equal(context.page.data.sessionStale, false);
  assert.equal(context.page.data.selectedScope.selection_key, 'P-A1');
  assert.equal(context.page.data.editableBucketCount, 2);
  assert.equal(rowBySpec(context, '规格甲').registered, true);
  assert.equal(rowBySpec(context, '规格甲').selected, false);
  assert.equal(context.page.data.draftPhotos.length, 0);
  assert.match(context.page.data.photoError, /绑定.*重新拍摄/);
  assert.match(context.page.data.scanMessage, /已从草稿移除/);
  assert.equal(context.page.data.reportedQuantity, '2');
  assert.equal(rowBySpec(context, '规格乙').selected, false);
  assert.equal(rowBySpec(context, '规格乙').actualLocation, '');

  await takePhoto(context, {}, { filePath: '/tmp/lost-response-second.jpg' });
  assert.equal(context.page.data.selectedScope.selection_key, 'P-A1');
  assert.equal(context.page.data.draftPhotos.length, 1);
  const newPhotoId = context.page.data.draftPhotos[0].photo_id;
  assert.notEqual(newPhotoId, boundPhotoId);
  assert.equal(context.page.data.photoError, '');
  assert.equal(context.page.data.submitError, '');

  setReported(context, '4');
  assert.equal(selectedRows(context).length, 0, 'manual draft remains untouched by N');
  assert.equal(context.page.data.fullResetAvailable, true);
  context.page.onResetFullAllocation();
  assert.deepEqual(
    selectedRows(context).map((row) => `${row.material_spec === null ? '<null>' : row.material_spec}:${row.actualQuantity}`).sort(),
    ['<null>:1', '规格乙:3'].sort(),
  );
  for (const row of selectedRows(context)) setBucketLocation(context, row.key, 'SECOND-LOC');
  await context.page.submitRegistration();
  assert.equal(registrationPosts(context).length, 3);
  const finalPayload = registrationPosts(context).at(-1).data;
  assert.equal(finalPayload.reported_quantity, '4');
  assert.deepEqual(finalPayload.label_photo_ids, [newPhotoId]);
  assert.deepEqual(finalPayload.allocations.map((a) => a.material_spec).sort(), ['规格乙', null].sort());
  assert.equal(finalPayload.allocations.some((a) => a.actual_storage_location === 'FIRST-LOC'), false);
  assert.equal(context.page.data.selectedScope, null);
  assert.equal(context.page.data.registrations.length, 4);
});

test('422 LABEL_PHOTO_ALREADY_BOUND removes only the named bad photo, keeps all bucket inputs, and retry submits the remaining photo', async () => {
  const state = makeInitialState();
  const context = await openFromPhoto(makeBackend(state), state, {
    pallet_no: 'P-A1', label_quantity: '6',
  });
  await takePhoto(context, {}, { filePath: '/tmp/second-usable.jpg' });
  fillSelectedLocations(context);
  const photos = clone(context.page.data.draftPhotos);
  assert.equal(photos.length, 2);
  const badPhotoId = photos[0].photo_id;
  const goodPhotoId = photos[1].photo_id;
  const beforeRows = clone(context.page.data.bucketRows);
  state.registrationOutcomes.push(requestError(
    422,
    'prewarehouse_drawing_count_registration_invalid',
    '照片已绑定',
    {
      diagnostics: [{
        code: 'LABEL_PHOTO_ALREADY_BOUND',
        field: 'label_photo_ids',
        photo_id: badPhotoId,
      }],
    },
  ));
  await context.page.submitRegistration();
  assert.equal(registrationPosts(context).length, 1);
  assert.equal(context.page.data.selectedScope.selection_key, 'P-A1');
  assert.deepEqual(context.page.data.bucketRows, beforeRows);
  assert.equal(context.page.data.reportedQuantity, '6');
  assert.deepEqual(context.page.data.draftPhotos.map((photo) => photo.photo_id), [goodPhotoId]);
  assert.match(context.page.data.submitError, /已经绑定.*重新拍摄/);
  assert.match(context.page.data.photoError, /已从本次草稿移除/);
  assert.equal(context.page.data.sessionStale, false);

  await context.page.submitRegistration();
  assert.equal(registrationPosts(context).length, 2);
  const retryPayload = registrationPosts(context).at(-1).data;
  assert.deepEqual(retryPayload.label_photo_ids, [goodPhotoId]);
  assert.equal(retryPayload.allocations.length, 3);
  assert.equal(context.page.data.selectedScope, null);
  assert.equal(context.page.data.registrationSuccess.includes('登记成功'), true);
});

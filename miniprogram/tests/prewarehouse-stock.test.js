const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  buildImportFacetsPath,
  buildInStockDetailPath,
  buildInStockLocationsPath,
  buildInStockObjectsPath,
  buildUnfilteredLocationsPath,
  decorateStockDetail,
  decorateStockObject,
  fetchImportOptions,
  hasPrewarehouseStockAccess,
  normalizeStockFilters,
} = require('../utils/prewarehouse-stock');
const {
  installMock,
  instantiate,
  loadPage,
} = require('./page-harness');

const OBJECTS_PATH = '/shipyard/prewarehouse/in-stock-objects';
const LOCATIONS_PATH = '/shipyard/prewarehouse/in-stock-locations';
const SESSION = {
  warehouseId: 11,
  user: {
    role: 'VIEWER',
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

function urlOf(options) {
  return new URL(`http://localhost${options.path}`);
}

function isListCall(options) {
  const url = urlOf(options);
  return url.pathname === OBJECTS_PATH && url.searchParams.get('limit') === '50';
}

function isImportCall(options) {
  const url = urlOf(options);
  return url.pathname === OBJECTS_PATH && url.searchParams.get('limit') === '200';
}

function listCalls(calls) {
  return calls.filter(isListCall);
}

function importCalls(calls) {
  return calls.filter(isImportCall);
}

function locationCalls(calls) {
  return calls.filter((options) => urlOf(options).pathname === LOCATIONS_PATH);
}

function filteredLocationCalls(calls) {
  return locationCalls(calls).filter((options) => (
    Array.from(urlOf(options).searchParams.keys()).some((key) => key !== 'warehouse_id')
  ));
}

function detailCalls(calls) {
  return calls.filter((options) => (
    urlOf(options).pathname.startsWith(`${OBJECTS_PATH}/`)
  ));
}

function makeReceipt(objectId, suffix, overrides = {}) {
  return {
    receipt_id: `${objectId}-receipt-${suffix}`,
    event_id: `${objectId}-event-${suffix}`,
    session_id: `${objectId}-session-${suffix}`,
    entry_mode: 'PALLET',
    reported_quantity: '10.5000',
    delivery_note_no: 'DN-01',
    actual_quantity: '7.5000',
    actual_storage_location: 'A-01',
    recorded_by: '收货员甲',
    recorded_at: '2026-12-24T08:30:00+08:00',
    source_snapshot_count: 1,
    label_photos: [{
      photo_id: `${objectId}-photo-${suffix}`,
      file_name: `吊牌-${suffix}.jpg`,
    }],
    ...overrides,
  };
}

function makeObject(id, overrides = {}) {
  const object = {
    object_type: 'PALLET',
    object_id: id,
    has_pallet: true,
    ship_no: 'H-145-甲',
    pallet_no: `P-${id}`,
    pallet_nos: [`P-${id}`],
    drawing_no: null,
    item_name: null,
    actual_storage_location: 'A-01',
    actual_storage_locations: ['A-01'],
    item_count: 2,
    item_names: ['甲法兰', '乙垫片'],
    drawing_nos: ['DWG-A'],
    actual_quantity_total: '10.5000',
    received_at: '2026-12-24T02:00:00+08:00',
    received_by: '收货员甲',
    import_ids: ['imp-1'],
    sources: [{
      import_id: 'imp-1',
      source_file_name: '首份清单.xlsx',
      source_sheet_name: '交货明细',
    }],
    delivery_note_nos: ['DN-01'],
    specifications: [
      {
        material_spec: '规格甲',
        actual_quantity: '7.5000',
        outbound_quantity: '0',
        remaining_quantity: '7.5000',
        receipts: [makeReceipt(id, '1', {
          actual_quantity: '7.5000',
          label_photos: [{
            photo_id: `${id}-photo-1`,
            file_name: '吊牌-甲.jpg',
          }],
        })],
      },
      {
        material_spec: '规格乙',
        actual_quantity: '3.0000',
        outbound_quantity: '0',
        remaining_quantity: '3.0000',
        receipts: [makeReceipt(id, '2', {
          actual_quantity: '3.0000',
          label_photos: [{
            photo_id: `${id}-photo-2`,
            file_name: '吊牌-乙.jpg',
          }],
        })],
      },
    ],
    ...overrides,
  };
  if (!Object.hasOwn(overrides, 'pallet_nos')) {
    object.pallet_nos = object.pallet_no ? [object.pallet_no] : [];
  }
  if (
    Object.hasOwn(overrides, 'actual_storage_locations')
    && !Object.hasOwn(overrides, 'actual_storage_location')
  ) {
    object.actual_storage_location = object.actual_storage_locations.length === 1
      ? object.actual_storage_locations[0]
      : null;
  }
  return object;
}

function defaultObjects() {
  return [
    makeObject('obj-a1'),
    makeObject('obj-a2', {
      pallet_no: 'P-145-B',
      actual_quantity_total: '3.5000',
      item_count: 1,
      item_names: ['丁焊条'],
      delivery_note_nos: ['DN-01', 'DN-02'],
      drawing_nos: ['DWG-A2'],
    }),
    makeObject('obj-b', {
      ship_no: 'H-146-乙',
      pallet_no: 'P-146-B',
      actual_storage_locations: ['B-02'],
      actual_quantity_total: '4.2500',
      item_count: 1,
      item_names: ['丙螺栓'],
      import_ids: ['imp-2'],
      sources: [{
        import_id: 'imp-2',
        source_file_name: '第二份清单.xlsx',
        source_sheet_name: '第二页',
      }],
      delivery_note_nos: ['DN-02'],
      drawing_nos: ['DWG-B'],
    }),
    makeObject('obj-null', {
      ship_no: 'H-147-丙',
      pallet_no: 'P-147-C',
      actual_storage_locations: [],
      actual_quantity_total: '2.0000',
      item_count: 1,
      item_names: ['戊螺母'],
      import_ids: ['imp-3'],
      sources: [{
        import_id: 'imp-3',
        source_file_name: null,
        source_sheet_name: null,
      }],
      delivery_note_nos: [],
      drawing_nos: ['DWG-C'],
    }),
  ];
}

function filterObjects(objects, params, { includeLocation = true } = {}) {
  const locations = params.getAll('actual_storage_location');
  const locationMissing = params.get('location_missing') === 'true';
  const hasPallet = params.get('has_pallet');
  const query = (params.get('q') || '').trim().toLowerCase();
  const deliveryNotes = params.getAll('delivery_note_no');
  const importIds = params.getAll('import_id');
  return objects.filter((object) => {
    if (hasPallet === 'true' && object.has_pallet !== true) return false;
    if (hasPallet === 'false' && object.has_pallet !== false) return false;
    if (includeLocation && (locations.length || locationMissing)) {
      const objectLocations = Array.isArray(object.actual_storage_locations)
        ? object.actual_storage_locations
        : [];
      const matchesNamed = locations.some((location) => objectLocations.includes(location));
      const matchesMissing = locationMissing && objectLocations.length === 0;
      if (!matchesNamed && !matchesMissing) return false;
    }
    if (importIds.length) {
      const objectImportIds = Array.isArray(object.import_ids) ? object.import_ids : [];
      if (!importIds.some((importId) => objectImportIds.includes(importId))) return false;
    }
    if (deliveryNotes.length) {
      const notes = object.delivery_note_nos || [];
      if (!deliveryNotes.some((note) => notes.includes(note))) return false;
    }
    if (query) {
      const haystack = [
        object.ship_no,
        object.pallet_no,
        object.drawing_no,
        object.item_name,
        ...(object.item_names || []),
        ...(object.drawing_nos || []),
      ].map((value) => String(value || '').toLowerCase()).join(' ');
      if (!haystack.includes(query)) return false;
    }
    return true;
  });
}

function summarizeLocations(objects) {
  const groups = new Map();
  for (const object of objects) {
    const locations = Array.isArray(object.actual_storage_locations)
      ? object.actual_storage_locations
      : [];
    for (const location of locations) {
      if (!groups.has(location)) {
        groups.set(location, {
          actual_storage_location: location,
          object_count: 0,
          item_count: 0,
          actual_quantity_total: 0,
        });
      }
      const entry = groups.get(location);
      entry.object_count += 1;
      entry.item_count += Number(object.item_count || 0);
      entry.actual_quantity_total += Number(object.actual_quantity_total || 0);
    }
  }
  return Array.from(groups.values())
    .sort((left, right) => String(left.actual_storage_location).localeCompare(
      String(right.actual_storage_location),
    ))
    .map((entry) => ({
      ...entry,
      actual_quantity_total: entry.actual_quantity_total.toFixed(4),
    }));
}

function makeSourceItem(object, suffix, overrides = {}) {
  const source = (object.sources || [])[0] || {};
  return {
    source_kind: 'DRAWING_COUNT',
    snapshot_id: `${object.object_id}-snapshot-${suffix}`,
    receipt_id: `${object.object_id}-receipt-${suffix}`,
    line_id: `${object.object_id}-line-${suffix}`,
    line_kind: 'PALLET_ITEM',
    pallet_no: object.pallet_no ?? null,
    pallet_description: `${object.item_names?.[0] || '物资'}原始描述`,
    drawing_no: 'DWG-145-甲',
    item_name: '甲法兰',
    unit: '件',
    listed_quantity: '10.0000',
    delivery_note_no: 'DN-145-甲',
    import_id: (object.import_ids || [])[0] || 'imp-1',
    source_file_name: source.source_file_name ?? null,
    source_sheet_name: source.source_sheet_name ?? null,
    source_row_no: 1,
    material_spec: '规格甲',
    ...overrides,
  };
}

function makeDetailPayload(object, overrides = {}) {
  return {
    object,
    specifications: overrides.specifications ?? object.specifications ?? [],
    items: overrides.items ?? [
      makeSourceItem(object, '1'),
      makeSourceItem(object, '2', {
        drawing_no: null,
        item_name: '乙垫片',
        unit: null,
        listed_quantity: '3.0000',
        delivery_note_no: 'DN-01',
        source_row_no: 2,
        material_spec: '规格乙',
      }),
    ],
    sources: overrides.sources ?? object.sources ?? [],
  };
}

function makeBackend({ objects = defaultObjects(), details = {} } = {}) {
  const detailMap = new Map(
    Object.entries(details).map(([id, payload]) => [id, payload]),
  );
  for (const object of objects) {
    if (!detailMap.has(object.object_id)) {
      detailMap.set(object.object_id, makeDetailPayload(object));
    }
  }
  return (options) => {
    const url = urlOf(options);
    const params = url.searchParams;
    const warehouseId = Number(params.get('warehouse_id'));
    if (url.pathname === OBJECTS_PATH) {
      const limit = Number(params.get('limit'));
      const offset = Number(params.get('offset'));
      const matched = limit === 200
        ? objects
        : filterObjects(objects, params, { includeLocation: true });
      return {
        warehouse_id: warehouseId,
        objects: matched.slice(offset, offset + limit),
        total: matched.length,
        limit,
        offset,
      };
    }
    if (url.pathname === LOCATIONS_PATH) {
      const hasFilter = Array.from(params.keys()).some((key) => key !== 'warehouse_id');
      const matched = hasFilter
        ? filterObjects(objects, params, { includeLocation: false })
        : objects;
      const locations = summarizeLocations(matched);
      return { warehouse_id: warehouseId, locations, total: locations.length };
    }
    if (url.pathname.startsWith(`${OBJECTS_PATH}/`)) {
      const id = decodeURIComponent(
        url.pathname.slice(`${OBJECTS_PATH}/`.length),
      );
      if (!detailMap.has(id)) {
        const error = new Error('前置仓托盘组不存在');
        error.statusCode = 404;
        error.code = 'not_found';
        error.response = {
          statusCode: 404,
          data: { error: 'not_found', message: '前置仓托盘组不存在' },
        };
        throw error;
      }
      return detailMap.get(id);
    }
    throw new Error(`unexpected request ${options.path}`);
  };
}

function setupPage(handler, { session = SESSION } = {}) {
  const calls = [];
  const savedSessions = [];
  const relaunched = [];
  let currentSession = session;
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
      return handler(options);
    },
  });
  global.wx = {
    reLaunch: (options) => relaunched.push(options),
    stopPullDownRefresh: () => {
      stopPullDownCount += 1;
    },
  };
  const page = instantiate(loadPage('pages/prewarehouse-stock/index.js'));
  const onLoadResult = page.onLoad();
  return {
    page,
    calls,
    savedSessions,
    relaunched,
    onLoadResult,
    setSession: (next) => {
      currentSession = next;
    },
    stopPullDownCount: () => stopPullDownCount,
  };
}

function loadHome(session, handler) {
  const calls = [];
  const toasts = [];
  const navigations = [];
  installMock('utils/session.js', {
    requireSession: () => session,
    saveSession: (next) => next,
    clearSession: () => {},
  });
  installMock('utils/request.js', {
    request: async (options) => {
      calls.push(options);
      return handler ? handler(options) : { warehouses: [] };
    },
  });
  global.wx = {
    showToast: (options) => toasts.push(options),
    navigateTo: (options) => navigations.push(options),
    reLaunch: (options) => navigations.push(options),
    showModal: () => {},
  };
  const page = instantiate(loadPage('pages/home/index.js'));
  page.onShow();
  return { page, calls, toasts, navigations };
}

function networkError() {
  const error = new Error('网络连接失败');
  error.statusCode = 0;
  error.networkError = true;
  return error;
}

test('stock access requires warehouse, user and confirmed inbound page grant only', () => {
  assert.equal(hasPrewarehouseStockAccess(SESSION), true);
  for (const role of ['VIEWER', 'RECEIVER', 'OUTBOUND', 'ADMIN', 'SHIPYARD_MANAGER']) {
    assert.equal(hasPrewarehouseStockAccess({
      warehouseId: 11,
      user: { role, allowed_pages: ['inbound'] },
    }), true, role);
  }
  assert.equal(hasPrewarehouseStockAccess({
    warehouseId: null,
    user: { role: 'VIEWER', allowed_pages: ['inbound'] },
  }), false);
  assert.equal(hasPrewarehouseStockAccess({
    warehouseId: '   ',
    user: { role: 'VIEWER', allowed_pages: ['inbound'] },
  }), false);
  assert.equal(hasPrewarehouseStockAccess({
    warehouseId: 11,
    user: null,
  }), false);
  assert.equal(hasPrewarehouseStockAccess({
    warehouseId: 11,
    user: { role: 'VIEWER' },
  }), false, 'missing allowed_pages must be confirmed first');
  assert.equal(hasPrewarehouseStockAccess({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ['dashboard'] },
  }), false);
});

test('home shows the stock entry by permission, not role, and keeps existing entries', async () => {
  for (const role of ['VIEWER', 'OUTBOUND', 'RECEIVER', 'ADMIN']) {
    const context = loadHome({
      warehouseId: 11,
      user: { role, allowed_pages: ['dashboard', 'inbound'] },
    });
    assert.equal(context.page.data.canPrewarehouseStock, true, role);
    context.page.openPrewarehouseStock();
    assert.equal(
      context.navigations[0].url,
      '/pages/prewarehouse-stock/index',
      role,
    );
  }

  const viewer = loadHome({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ['inbound'] },
  });
  assert.equal(viewer.page.data.canPrewarehouseStock, true);
  assert.equal(viewer.page.data.canPrewarehouseCount, false);
  viewer.page.openPrewarehouseCount();
  assert.equal(viewer.navigations.length, 0);
  assert.equal(viewer.toasts[0].title, '当前账号没有该作业权限');

  const receiver = loadHome({
    warehouseId: 11,
    user: { role: 'RECEIVER', allowed_pages: ['inbound'] },
  });
  assert.equal(receiver.page.data.canPrewarehouseStock, true);
  assert.equal(receiver.page.data.canPrewarehouseCount, true);
  assert.equal(receiver.page.openPrewarehouseReceipt, undefined);
  receiver.page.openPrewarehouseCount();
  assert.equal(receiver.navigations[0].url, '/pages/prewarehouse-count/index');

  const noWarehouse = loadHome({
    warehouseId: null,
    user: { role: 'VIEWER', allowed_pages: ['inbound'] },
  });
  assert.equal(noWarehouse.page.data.canPrewarehouseStock, false);
  noWarehouse.page.openPrewarehouseStock();
  assert.equal(noWarehouse.toasts[0].title, '请先选择仓库');
  assert.equal(noWarehouse.navigations.length, 0);

  const denied = loadHome({
    warehouseId: 11,
    user: { role: 'VIEWER', allowed_pages: ['dashboard'] },
  });
  assert.equal(denied.page.data.canPrewarehouseStock, false);
  denied.page.openPrewarehouseStock();
  assert.equal(denied.toasts[0].title, '当前账号没有该作业权限');
  assert.equal(denied.navigations.length, 0);
});

test('home reveals the stock entry only after /auth/me confirms the inbound grant', async () => {
  const auth = deferred();
  const context = loadHome({
    warehouseId: 11,
    user: { role: 'VIEWER' },
  }, (options) => {
    if (options.path === '/auth/me') return auth.promise;
    if (options.path === '/warehouses/list') return { warehouses: [] };
    return {};
  });
  assert.equal(context.page.data.canPrewarehouseStock, false);
  assert.equal(
    context.calls.some((options) => options.path.includes('prewarehouse')),
    false,
  );
  context.page.openPrewarehouseStock();
  assert.equal(context.navigations.length, 0);
  assert.equal(
    context.toasts[context.toasts.length - 1].title,
    '当前账号没有该作业权限',
  );

  auth.resolve({ allowed_pages: ['dashboard', 'inbound'] });
  await tick();
  assert.equal(context.page.data.canPrewarehouseStock, true);
  context.page.openPrewarehouseStock();
  assert.equal(context.navigations[0].url, '/pages/prewarehouse-stock/index');
});

test('no-warehouse and confirmed-no-permission states send no business reads', async () => {
  const noWarehouse = setupPage(makeBackend(), {
    session: {
      warehouseId: null,
      user: { role: 'VIEWER', allowed_pages: ['inbound'] },
    },
  });
  assert.equal(noWarehouse.page.data.accessError, '请先选择仓库');
  await noWarehouse.page.onShow();
  assert.equal(noWarehouse.calls.length, 0);

  const denied = setupPage(makeBackend(), {
    session: {
      warehouseId: 11,
      user: { role: 'VIEWER', allowed_pages: ['dashboard'] },
    },
  });
  assert.equal(denied.page.data.accessError, '当前账号无可查看权限');
  await denied.page.onShow();
  assert.equal(denied.calls.length, 0);
});

test('missing allowed_pages asks /auth/me first and loads only after inbound is confirmed', async () => {
  const auth = deferred();
  const backend = makeBackend();
  const context = setupPage((options) => (
    options.path === '/auth/me' ? auth.promise : backend(options)
  ), {
    session: { warehouseId: 11, user: { role: 'VIEWER' } },
  });
  assert.equal(context.page.data.permissionLoading, true);
  assert.deepEqual(context.calls.map((options) => options.path), ['/auth/me']);
  await context.page.onShow();
  assert.deepEqual(context.calls.map((options) => options.path), ['/auth/me']);
  assert.equal(context.page.data.canUse, false);
  assert.equal(context.page.data.objects.length, 0);

  auth.resolve({ allowed_pages: ['dashboard', 'inbound'] });
  await context.onLoadResult;
  assert.equal(context.savedSessions.length, 1);
  assert.deepEqual(
    context.savedSessions[0].user.allowed_pages,
    ['dashboard', 'inbound'],
  );
  assert.equal(context.page.data.canUse, true);
  assert.equal(context.page.data.accessError, '');
  assert.equal(context.page.data.objects.length, 4);
  assert.equal(context.calls.every((options) => (
    options.path === '/auth/me' || options.path.startsWith('/shipyard/')
  )), true);
});

test('permission confirmation handles denial, failure and 403 with an explicit retry path', async () => {
  const backend = makeBackend();
  const denied = setupPage((options) => (
    options.path === '/auth/me'
      ? { allowed_pages: ['dashboard'] }
      : backend(options)
  ), {
    session: { warehouseId: 11, user: { role: 'VIEWER' } },
  });
  await denied.onLoadResult;
  assert.equal(denied.page.data.canUse, false);
  assert.equal(denied.page.data.accessError, '当前账号无可查看权限');
  assert.equal(denied.page.data.permissionRetryable, false);
  assert.deepEqual(denied.calls.map((options) => options.path), ['/auth/me']);

  let phase = 'network';
  const retrying = setupPage((options) => {
    if (options.path !== '/auth/me') return backend(options);
    if (phase === 'network') throw networkError();
    if (phase === '403') {
      const error = new Error('forbidden');
      error.statusCode = 403;
      error.code = 'forbidden';
      error.response = { statusCode: 403, data: { error: 'forbidden' } };
      throw error;
    }
    return { allowed_pages: ['dashboard', 'inbound'] };
  }, {
    session: { warehouseId: 11, user: { role: 'VIEWER' } },
  });
  await retrying.onLoadResult;
  assert.equal(retrying.page.data.accessError, '无法确认当前账号的查看权限，请重试');
  assert.equal(retrying.page.data.permissionRetryable, true);
  assert.equal(retrying.page.data.objects.length, 0);
  assert.equal(
    retrying.calls.every((options) => options.path === '/auth/me'),
    true,
  );

  phase = '403';
  await retrying.page.onRetryPermission();
  assert.equal(retrying.page.data.accessError, '当前账号无可查看权限');
  assert.equal(retrying.page.data.permissionRetryable, true);
  assert.equal(retrying.page.data.objects.length, 0);
  assert.equal(
    retrying.calls.every((options) => options.path === '/auth/me'),
    true,
  );

  phase = 'ok';
  await retrying.page.onRetryPermission();
  assert.equal(retrying.page.data.canUse, true);
  assert.equal(retrying.page.data.accessError, '');
  assert.equal(retrying.page.data.objects.length, 4);
  assert.equal(retrying.calls.some((options) => options.path.startsWith('/shipyard/')), true);
});

test('query builders trim q, repeat dimensions, encode values and scope parameters by endpoint', () => {
  const filters = {
    q: '  H-145 甲  ',
    locations: ['A-01', 'B 02'],
    locationMissing: true,
    deliveryNotes: ['DN-01', 'DN-02'],
    importIds: ['imp-a', 'imp-b'],
    hasPallet: false,
  };
  const listPath = buildInStockObjectsPath({
    warehouseId: 11,
    filters,
    offset: 50,
  });
  const listUrl = urlOf({ path: listPath });
  assert.equal(listUrl.pathname, OBJECTS_PATH);
  assert.equal(listUrl.searchParams.get('warehouse_id'), '11');
  assert.equal(listUrl.searchParams.get('limit'), '50');
  assert.equal(listUrl.searchParams.get('offset'), '50');
  assert.equal(listUrl.searchParams.get('q'), 'H-145 甲');
  assert.deepEqual(
    listUrl.searchParams.getAll('actual_storage_location'),
    ['A-01', 'B 02'],
  );
  assert.equal(listUrl.searchParams.get('location_missing'), 'true');
  assert.deepEqual(
    listUrl.searchParams.getAll('delivery_note_no'),
    ['DN-01', 'DN-02'],
  );
  assert.deepEqual(listUrl.searchParams.getAll('import_id'), ['imp-a', 'imp-b']);
  assert.equal(listUrl.searchParams.get('has_pallet'), 'false');
  assert.equal((listPath.match(/delivery_note_no=/g) || []).length, 2);
  assert.equal((listPath.match(/import_id=/g) || []).length, 2);

  const summaryPath = buildInStockLocationsPath({ warehouseId: 11, filters });
  const summaryUrl = urlOf({ path: summaryPath });
  assert.equal(summaryUrl.pathname, LOCATIONS_PATH);
  assert.equal(summaryUrl.searchParams.get('q'), 'H-145 甲');
  assert.deepEqual(summaryUrl.searchParams.getAll('delivery_note_no'), ['DN-01', 'DN-02']);
  assert.deepEqual(summaryUrl.searchParams.getAll('import_id'), ['imp-a', 'imp-b']);
  assert.equal(summaryUrl.searchParams.get('has_pallet'), 'false');
  assert.equal(summaryUrl.searchParams.has('actual_storage_location'), false);
  assert.equal(summaryUrl.searchParams.has('location_missing'), false);
  assert.equal(summaryUrl.searchParams.has('limit'), false);
  assert.equal(summaryUrl.searchParams.has('offset'), false);

  const empty = urlOf({
    path: buildInStockObjectsPath({
      warehouseId: ' 11 ',
      filters: {
        q: '   ',
        locations: ['', '   ', null],
        locationMissing: false,
        deliveryNotes: [''],
        importIds: [],
        hasPallet: null,
      },
      offset: 0,
    }),
  });
  assert.deepEqual(Array.from(empty.searchParams.keys()), [
    'warehouse_id',
    'limit',
    'offset',
  ]);
  assert.equal(
    buildInStockObjectsPath({
      warehouseId: 11,
      filters: { hasPallet: true },
    }).includes('has_pallet=&'),
    false,
  );
  assert.equal(
    urlOf({
      path: buildInStockObjectsPath({
        warehouseId: 11,
        filters: { hasPallet: true },
      }),
    }).searchParams.get('has_pallet'),
    'true',
  );
  assert.equal(
    urlOf({
      path: buildInStockObjectsPath({
        warehouseId: 11,
        filters: { hasPallet: null },
      }),
    }).searchParams.has('has_pallet'),
    false,
  );
  assert.equal(buildUnfilteredLocationsPath(' 11 '), `${LOCATIONS_PATH}?warehouse_id=11`);
  const facets = urlOf({ path: buildImportFacetsPath(11, 200) });
  assert.equal(facets.pathname, OBJECTS_PATH);
  assert.equal(facets.searchParams.get('limit'), '200');
  assert.equal(facets.searchParams.get('offset'), '200');
  assert.equal(
    buildInStockDetailPath('group/甲 01'),
    `${OBJECTS_PATH}/group%2F%E7%94%B2%2001`,
  );
  assert.deepEqual(
    normalizeStockFilters(filters).locations,
    ['A-01', 'B 02'],
  );
});

test('import facets walk every unfiltered page by total and deduplicate source files', async () => {
  const all = Array.from({ length: 401 }, (_, index) => {
    const importId = index < 150 ? 'imp-0' : index < 300 ? 'imp-1' : 'imp-2';
    return {
      import_ids: [importId],
      sources: [{
        import_id: importId,
        source_file_name: `来源-${importId.slice(-1)}.xlsx`,
        source_sheet_name: '数据页',
      }],
    };
  });
  all[0].import_ids = ['imp-0', 'imp-extra-a'];
  all[0].sources.push(
    {
      import_id: 'imp-extra-a',
      source_file_name: '附加A.xlsx',
      source_sheet_name: '数据页',
    },
    {
      import_id: 'imp-extra-b',
      source_file_name: '附加B.xlsx',
      source_sheet_name: '数据页',
    },
  );
  all[0].import_id = 'legacy-ignore';
  all[0].source_file_name = '旧顶层文件.xlsx';
  all[10].import_ids.push('imp-late-name');
  all[10].sources.push({
    import_id: 'imp-late-name',
    source_file_name: null,
    source_sheet_name: '数据页',
  });
  all[200].import_ids.push('imp-only-id');
  all[210].import_ids.push('imp-late-name');
  all[210].sources.push({
    import_id: 'imp-late-name',
    source_file_name: '后来补充.xlsx',
    source_sheet_name: '数据页',
  });
  const calls = [];
  const options = await fetchImportOptions(async ({ limit, offset }) => {
    calls.push({ limit, offset });
    return {
      objects: all.slice(offset, offset + limit),
      total: all.length,
    };
  });
  assert.deepEqual(calls, [
    { limit: 200, offset: 0 },
    { limit: 200, offset: 200 },
    { limit: 200, offset: 400 },
  ]);
  assert.deepEqual(options.map((option) => option.import_id), [
    'imp-0',
    'imp-extra-a',
    'imp-extra-b',
    'imp-late-name',
    'imp-1',
    'imp-only-id',
    'imp-2',
  ]);
  assert.deepEqual(options.map((option) => option.label), [
    '来源-0.xlsx',
    '附加A.xlsx',
    '附加B.xlsx',
    '后来补充.xlsx',
    '来源-1.xlsx',
    'imp-only-id',
    '来源-2.xlsx',
  ]);
  assert.equal(options.some((option) => option.import_id === 'legacy-ignore'), false);
});

test('initial load uses list limit 50 offset 0, read-only requests and independent resources', async () => {
  const context = setupPage(makeBackend());
  await context.page.onShow();
  assert.equal(context.calls.every((options) => !options.method || options.method === 'GET'), true);
  assert.equal(listCalls(context.calls).length, 1);
  assert.equal(importCalls(context.calls).length, 1);
  assert.equal(locationCalls(context.calls).length, 2);
  const firstList = urlOf(listCalls(context.calls)[0]);
  assert.equal(firstList.searchParams.get('warehouse_id'), '11');
  assert.equal(firstList.searchParams.get('limit'), '50');
  assert.equal(firstList.searchParams.get('offset'), '0');
  assert.equal(firstList.searchParams.has('q'), false);
  assert.equal(firstList.searchParams.has('actual_storage_location'), false);
  assert.equal(firstList.searchParams.has('location_missing'), false);
  assert.equal(firstList.searchParams.has('has_pallet'), false);

  const facets = urlOf(importCalls(context.calls)[0]);
  assert.equal(facets.searchParams.get('limit'), '200');
  assert.equal(facets.searchParams.get('offset'), '0');
  assert.deepEqual(Array.from(facets.searchParams.keys()), [
    'warehouse_id',
    'limit',
    'offset',
  ]);
  for (const options of locationCalls(context.calls)) {
    const keys = Array.from(urlOf(options).searchParams.keys());
    assert.deepEqual(keys, ['warehouse_id']);
  }

  const { page } = context;
  assert.equal(page.data.loading, false);
  assert.equal(page.data.error, '');
  assert.equal(page.data.objects.length, 4);
  assert.equal(page.data.total, 4);
  assert.equal(page.data.offset, 4);
  assert.equal(page.data.hasMore, false);
  assert.equal(page.data.hasActiveFilters, false);
  assert.equal(page.data.objects[0].object_type_text, '托盘');
  assert.equal(page.data.objects[0].ship_no_text, 'H-145-甲');
  assert.equal(page.data.objects[0].pallet_no_text, 'P-obj-a1');
  assert.equal(page.data.objects[0].object_identity_label, '托盘号');
  assert.equal(page.data.objects[0].object_identity_text, 'P-obj-a1');
  assert.equal(page.data.objects[0].actual_storage_location_text, 'A-01');
  assert.deepEqual(page.data.objects[0].actual_storage_locations, ['A-01']);
  assert.equal(page.data.objects[0].item_names_text, '甲法兰、乙垫片');
  assert.equal(page.data.objects[0].item_count_text, '2 条');
  assert.equal(page.data.objects[0].specification_count, 2);
  assert.equal(page.data.objects[0].specification_count_text, '2 个');
  assert.equal(page.data.objects[0].source_count, 1);
  assert.equal(page.data.objects[0].source_count_text, '1 份');
  assert.equal(page.data.objects[0].actual_quantity_total_text, '10.5');
  assert.equal(page.data.objects[2].actual_quantity_total_text, '4.25');
  const missingLocation = page.data.objects[3];
  assert.equal(missingLocation.actual_storage_location_text, '未记录库位');
  assert.deepEqual(missingLocation.actual_storage_locations, []);
  assert.equal(missingLocation.location_missing, true);
  assert.equal(missingLocation.actual_quantity_total_text, '2');
  assert.equal(page.data.locationsSummary.length, 2);
  const summaryA = page.data.locationsSummary[0];
  assert.equal(summaryA.location_text, 'A-01');
  assert.equal(summaryA.object_count, 2);
  assert.equal(summaryA.item_count, 3);
  assert.equal(summaryA.actual_quantity_total_text, '14');
  assert.equal(summaryA.selected, false);
  assert.equal(summaryA.hasObjects, true);
  const summaryB = page.data.locationsSummary[1];
  assert.equal(summaryB.location_text, 'B-02');
  assert.equal(summaryB.object_count, 1);
  assert.equal(summaryB.item_count, 1);
  assert.equal(summaryB.actual_quantity_total_text, '4.25');
  assert.equal(page.data.locationsSummary.some((item) => item.actual_storage_location === null), false);
  assert.equal(
    page.data.locationsSummary.reduce((sum, item) => sum + item.object_count, 0),
    3,
  );
  assert.deepEqual(
    page.data.locationOptions.map((item) => item.location_text),
    ['A-01', 'B-02'],
  );
  assert.equal(
    page.data.locationOptions.some((item) => item.location_text === '未记录库位'),
    false,
    'the backend only returns valued location buckets; do not invent a missing option',
  );
  assert.deepEqual(
    page.data.importOptions.map((item) => item.label),
    ['首份清单.xlsx', '第二份清单.xlsx', 'imp-3'],
  );
});

test('query input commits only after trimmed search confirmation', async () => {
  const context = setupPage(makeBackend());
  await context.page.onShow();
  const before = context.calls.length;
  context.page.onQueryInput({ detail: { value: '  H-145  ' } });
  assert.equal(context.calls.length, before);
  assert.equal(context.page.data.q, '');
  assert.equal(context.page.data.queryInput, '  H-145  ');

  await context.page.onConfirmSearch();
  assert.equal(context.calls.length, before + 2);
  assert.equal(context.page.data.q, 'H-145');
  assert.equal(context.page.data.queryInput, 'H-145');
  assert.equal(context.page.data.objects.length, 2);
  const listUrl = urlOf(listCalls(context.calls).at(-1));
  assert.equal(listUrl.searchParams.get('q'), 'H-145');
  assert.equal(listUrl.searchParams.get('offset'), '0');
  assert.equal(listUrl.searchParams.get('limit'), '50');
  const summaryUrl = urlOf(filteredLocationCalls(context.calls).at(-1));
  assert.equal(summaryUrl.searchParams.get('q'), 'H-145');
  assert.equal(summaryUrl.searchParams.has('actual_storage_location'), false);

  await context.page.onConfirmSearch({ detail: { value: '   ' } });
  assert.equal(context.page.data.q, '');
  assert.equal(context.page.data.queryInput, '');
  assert.equal(urlOf(listCalls(context.calls).at(-1)).searchParams.has('q'), false);
  assert.equal(context.page.data.objects.length, 4);
});

test('location chips select multiple valued buckets, direct missing toggle repeats params, and clear/card taps work', async () => {
  const context = setupPage(makeBackend());
  await context.page.onShow();
  const initialLocations = locationCalls(context.calls).length;
  const initialListCount = listCalls(context.calls).length;
  const initialSummaryCount = filteredLocationCalls(context.calls).length;

  await context.page.onLocationOptionTap({ currentTarget: { dataset: { index: 0 } } });
  assert.deepEqual(context.page.data.locations, ['A-01']);
  assert.equal(context.page.data.locationMissing, false);
  assert.equal(context.page.data.locationOptions[0].selected, true);
  assert.equal(context.page.data.locationsSummary[0].selected, true);
  assert.equal(listCalls(context.calls).length, initialListCount + 1);
  assert.equal(locationCalls(context.calls).length, initialLocations);
  let listUrl = urlOf(listCalls(context.calls).at(-1));
  assert.deepEqual(listUrl.searchParams.getAll('actual_storage_location'), ['A-01']);
  assert.equal(listUrl.searchParams.has('location_missing'), false);
  assert.equal(context.page.data.total, 2);
  assert.equal(
    context.page.data.total,
    context.page.data.locationsSummary.find((item) => item.location_text === 'A-01').object_count,
  );

  await context.page.onLocationOptionTap({ currentTarget: { dataset: { index: 1 } } });
  assert.deepEqual(context.page.data.locations, ['A-01', 'B-02']);
  listUrl = urlOf(listCalls(context.calls).at(-1));
  assert.deepEqual(
    listUrl.searchParams.getAll('actual_storage_location'),
    ['A-01', 'B-02'],
  );
  assert.equal(context.page.data.total, 3);
  assert.equal(
    context.page.data.total,
    context.page.data.locationsSummary
      .filter((item) => item.selected)
      .reduce((sum, item) => sum + item.object_count, 0),
  );

  assert.equal(context.page.data.locationOptions.length, 2);
  assert.equal(
    context.page.data.locationOptions.some((item) => item.location_text === '未记录库位'),
    false,
    'do not fabricate a missing-location chip outside the returned buckets',
  );
  await context.page.toggleLocation(null);
  assert.equal(context.page.data.locationMissing, true);
  listUrl = urlOf(listCalls(context.calls).at(-1));
  assert.deepEqual(
    listUrl.searchParams.getAll('actual_storage_location'),
    ['A-01', 'B-02'],
  );
  assert.equal(listUrl.searchParams.get('location_missing'), 'true');
  assert.equal(
    listUrl.searchParams.getAll('actual_storage_location')
      .some((value) => value.trim() === ''),
    false,
  );
  assert.equal(context.page.data.locationsSummary.length, 2);
  assert.equal(context.page.data.locationsSummary.some((item) => item.selected), true);
  assert.equal(context.page.data.total, 4);

  await context.page.onLocationOptionTap({ currentTarget: { dataset: { index: 0 } } });
  assert.deepEqual(context.page.data.locations, ['B-02']);
  listUrl = urlOf(listCalls(context.calls).at(-1));
  assert.deepEqual(listUrl.searchParams.getAll('actual_storage_location'), ['B-02']);
  assert.equal(listUrl.searchParams.get('location_missing'), 'true');
  assert.equal(context.page.data.locationOptions[0].selected, false);
  assert.equal(context.page.data.total, 2);

  await context.page.clearLocations();
  assert.deepEqual(context.page.data.locations, []);
  assert.equal(context.page.data.locationMissing, false);
  assert.equal(context.page.data.locationFilterActive, false);
  assert.equal(context.page.data.locationOptions.some((item) => item.selected), false);
  assert.equal(context.page.data.locationsSummary.some((item) => item.selected), false);
  listUrl = urlOf(listCalls(context.calls).at(-1));
  assert.equal(listUrl.searchParams.has('actual_storage_location'), false);
  assert.equal(listUrl.searchParams.has('location_missing'), false);
  assert.equal(context.page.data.total, 4);
  assert.equal(filteredLocationCalls(context.calls).length, initialSummaryCount);

  await context.page.onLocationCardTap({ currentTarget: { dataset: { index: 1 } } });
  listUrl = urlOf(listCalls(context.calls).at(-1));
  assert.deepEqual(listUrl.searchParams.getAll('actual_storage_location'), ['B-02']);
  assert.equal(context.page.data.locationsSummary[1].selected, true);
  await context.page.onLocationCardTap({ currentTarget: { dataset: { index: 1 } } });
  listUrl = urlOf(listCalls(context.calls).at(-1));
  assert.equal(listUrl.searchParams.has('actual_storage_location'), false);
  assert.equal(context.page.data.locationsSummary[1].selected, false);
});

test('delivery-note chips trim exact values, deduplicate, remove and repeat query parameters', async () => {
  const context = setupPage(makeBackend());
  await context.page.onShow();
  const initial = context.calls.length;
  context.page.onDeliveryNoteInput({ detail: { value: '  DN-01  ' } });
  assert.equal(context.calls.length, initial);
  await context.page.onAddDeliveryNote();
  assert.deepEqual(context.page.data.deliveryNotes, ['DN-01']);
  assert.equal(context.page.data.deliveryNoteInput, '');
  assert.equal(context.calls.length, initial + 2);
  assert.deepEqual(
    urlOf(listCalls(context.calls).at(-1)).searchParams.getAll('delivery_note_no'),
    ['DN-01'],
  );

  context.page.onDeliveryNoteInput({ detail: { value: ' DN-01 ' } });
  await context.page.onAddDeliveryNote();
  assert.equal(context.calls.length, initial + 2, 'duplicate chip does not refetch');
  assert.equal(context.page.data.deliveryNoteInput, '');

  context.page.onDeliveryNoteInput({ detail: { value: ' DN-02 ' } });
  await context.page.onAddDeliveryNote();
  assert.deepEqual(context.page.data.deliveryNotes, ['DN-01', 'DN-02']);
  assert.deepEqual(
    urlOf(listCalls(context.calls).at(-1)).searchParams.getAll('delivery_note_no'),
    ['DN-01', 'DN-02'],
  );
  assert.deepEqual(
    urlOf(filteredLocationCalls(context.calls).at(-1)).searchParams.getAll('delivery_note_no'),
    ['DN-01', 'DN-02'],
  );

  await context.page.onRemoveDeliveryNote({ currentTarget: { dataset: { value: 'DN-01' } } });
  assert.deepEqual(context.page.data.deliveryNotes, ['DN-02']);
  assert.deepEqual(
    urlOf(listCalls(context.calls).at(-1)).searchParams.getAll('delivery_note_no'),
    ['DN-02'],
  );
  assert.equal(context.page.data.objects.length, 2);
});

test('import options read every unfiltered source page and selections repeat import_id', async () => {
  const objects = Array.from({ length: 205 }, (_, index) => {
    const importId = `imp-${Math.floor(index / 60)}`;
    return makeObject(`big-${index}`, {
      ship_no: `SHIP-${Math.floor(index / 25)}`,
      pallet_no: `P-${index}`,
      actual_storage_locations: [index < 100 ? 'L-A' : 'L-B'],
      actual_quantity_total: '1.0000',
      item_count: 1,
      item_names: [`物资-${index}`],
      import_ids: [importId],
      sources: [{
        import_id: importId,
        source_file_name: index === 180 ? null : `来源-${Math.floor(index / 60)}.xlsx`,
        source_sheet_name: '来源页',
      }],
      delivery_note_nos: [`DN-${index}`],
    });
  });
  const context = setupPage(makeBackend({ objects }));
  await context.page.onShow();
  const facets = importCalls(context.calls);
  assert.equal(facets.length, 2);
  assert.deepEqual(facets.map((options) => urlOf(options).searchParams.get('offset')), ['0', '200']);
  assert.equal(facets.every((options) => (
    urlOf(options).searchParams.get('limit') === '200'
  )), true);
  for (const options of facets) {
    assert.deepEqual(Array.from(urlOf(options).searchParams.keys()), [
      'warehouse_id',
      'limit',
      'offset',
    ]);
  }
  assert.deepEqual(
    context.page.data.importOptions.map((item) => item.import_id),
    ['imp-0', 'imp-1', 'imp-2', 'imp-3'],
  );
  assert.equal(
    context.page.data.importOptions.find((item) => item.import_id === 'imp-3').label,
    '来源-3.xlsx',
  );
  assert.equal(context.page.data.objects.length, 50);
  assert.equal(context.page.data.total, 205);
  assert.equal(context.page.data.hasMore, true);
  const callsBeforeFilter = context.calls.length;

  await context.page.onImportOptionTap({ currentTarget: { dataset: { index: 0 } } });
  assert.deepEqual(context.page.data.importIds, ['imp-0']);
  assert.equal(context.page.data.importOptions[0].selected, true);
  assert.deepEqual(
    urlOf(listCalls(context.calls).at(-1)).searchParams.getAll('import_id'),
    ['imp-0'],
  );
  assert.deepEqual(
    urlOf(filteredLocationCalls(context.calls).at(-1)).searchParams.getAll('import_id'),
    ['imp-0'],
  );
  assert.equal(context.calls.length, callsBeforeFilter + 2);

  await context.page.onImportOptionTap({ currentTarget: { dataset: { index: 1 } } });
  assert.deepEqual(context.page.data.importIds, ['imp-0', 'imp-1']);
  assert.deepEqual(
    urlOf(listCalls(context.calls).at(-1)).searchParams.getAll('import_id'),
    ['imp-0', 'imp-1'],
  );
  assert.equal(context.page.data.objects.length, 50);
  assert.equal(context.page.data.total, 120);
  assert.equal(importCalls(context.calls).length, 2, 'filter changes do not reload facets');

  await context.page.onImportOptionTap({ currentTarget: { dataset: { index: 0 } } });
  assert.deepEqual(context.page.data.importIds, ['imp-1']);
  assert.deepEqual(
    urlOf(listCalls(context.calls).at(-1)).searchParams.getAll('import_id'),
    ['imp-1'],
  );
});

test('has_pallet picker covers all, true and false; false is a distinct empty state and clears', async () => {
  const backend = makeBackend();
  const context = setupPage((options) => {
    const url = urlOf(options);
    if (
      url.pathname === OBJECTS_PATH
      && url.searchParams.get('limit') === '50'
      && url.searchParams.get('has_pallet') === 'false'
    ) {
      return { warehouse_id: 11, objects: [], total: 0, limit: 50, offset: 0 };
    }
    if (
      url.pathname === LOCATIONS_PATH
      && url.searchParams.get('has_pallet') === 'false'
    ) {
      return { warehouse_id: 11, locations: [], total: 0 };
    }
    return backend(options);
  });
  await context.page.onShow();
  assert.equal(context.page.data.hasPallet, null);
  assert.equal(context.page.data.hasPalletIndex, 0);
  assert.equal(context.page.data.hasPalletLabel, '全部');
  assert.equal(
    urlOf(listCalls(context.calls)[0]).searchParams.has('has_pallet'),
    false,
  );

  await context.page.onHasPalletChange({ detail: { value: '1' } });
  assert.equal(context.page.data.hasPallet, true);
  assert.equal(context.page.data.hasPalletIndex, 1);
  assert.equal(context.page.data.hasPalletLabel, '有托盘');
  assert.equal(
    urlOf(listCalls(context.calls).at(-1)).searchParams.get('has_pallet'),
    'true',
  );
  assert.equal(context.page.data.objects.length, 4);

  await context.page.onHasPalletChange({ detail: { value: '2' } });
  assert.equal(context.page.data.hasPallet, false);
  assert.equal(context.page.data.hasPalletIndex, 2);
  assert.equal(context.page.data.hasPalletLabel, '无托盘');
  assert.equal(
    urlOf(listCalls(context.calls).at(-1)).searchParams.get('has_pallet'),
    'false',
  );
  assert.equal(context.page.data.objects.length, 0);
  assert.equal(context.page.data.total, 0);
  assert.equal(context.page.data.loading, false);
  assert.equal(context.page.data.error, '');
  assert.equal(context.page.data.hasActiveFilters, true);
  assert.equal(context.page.data.locationsSummary.length, 0);

  await context.page.onHasPalletChange({ detail: { value: '0' } });
  assert.equal(context.page.data.hasPallet, null);
  assert.equal(context.page.data.hasPalletIndex, 0);
  assert.equal(context.page.data.hasPalletLabel, '全部');
  assert.equal(
    urlOf(listCalls(context.calls).at(-1)).searchParams.has('has_pallet'),
    false,
  );
  assert.equal(context.page.data.objects.length, 4);
  assert.equal(context.page.data.hasActiveFilters, false);
});

test('combined dimensions reach the list and non-location summary, no-match keeps filters, clear resets all', async () => {
  const context = setupPage(makeBackend());
  await context.page.onShow();

  await context.page.onConfirmSearch({ detail: { value: ' H-145 ' } });
  await context.page.onLocationOptionTap({ currentTarget: { dataset: { index: 0 } } });
  await context.page.toggleLocation(null);
  context.page.onDeliveryNoteInput({ detail: { value: 'DN-01' } });
  await context.page.onAddDeliveryNote();
  await context.page.onImportOptionTap({ currentTarget: { dataset: { index: 1 } } });
  await context.page.onHasPalletChange({ detail: { value: '1' } });

  assert.equal(context.page.data.loading, false);
  assert.equal(context.page.data.error, '');
  assert.equal(context.page.data.objects.length, 0, 'combined filters produce no match');
  assert.equal(context.page.data.total, 0);
  assert.equal(context.page.data.hasActiveFilters, true);
  const finalList = urlOf(listCalls(context.calls).at(-1));
  assert.equal(finalList.searchParams.get('q'), 'H-145');
  assert.deepEqual(finalList.searchParams.getAll('actual_storage_location'), ['A-01']);
  assert.equal(finalList.searchParams.get('location_missing'), 'true');
  assert.deepEqual(finalList.searchParams.getAll('delivery_note_no'), ['DN-01']);
  assert.deepEqual(finalList.searchParams.getAll('import_id'), ['imp-2']);
  assert.equal(finalList.searchParams.get('has_pallet'), 'true');
  assert.equal(finalList.searchParams.get('offset'), '0');

  const finalSummary = urlOf(filteredLocationCalls(context.calls).at(-1));
  assert.equal(finalSummary.searchParams.get('q'), 'H-145');
  assert.deepEqual(finalSummary.searchParams.getAll('delivery_note_no'), ['DN-01']);
  assert.deepEqual(finalSummary.searchParams.getAll('import_id'), ['imp-2']);
  assert.equal(finalSummary.searchParams.get('has_pallet'), 'true');
  assert.equal(finalSummary.searchParams.has('actual_storage_location'), false);
  assert.equal(finalSummary.searchParams.has('location_missing'), false);

  await context.page.clearFilters();
  assert.equal(context.page.data.q, '');
  assert.equal(context.page.data.queryInput, '');
  assert.deepEqual(context.page.data.locations, []);
  assert.equal(context.page.data.locationMissing, false);
  assert.deepEqual(context.page.data.deliveryNotes, []);
  assert.equal(context.page.data.deliveryNoteInput, '');
  assert.deepEqual(context.page.data.importIds, []);
  assert.equal(context.page.data.hasPallet, null);
  assert.equal(context.page.data.hasPalletIndex, 0);
  assert.equal(context.page.data.hasPalletLabel, '全部');
  assert.equal(context.page.data.hasActiveFilters, false);
  assert.equal(context.page.data.locationFilterActive, false);
  assert.equal(context.page.data.objects.length, 4);
  assert.equal(context.page.data.total, 4);
  assert.equal(context.page.data.offset, 4);
  assert.equal(context.page.data.hasMore, false);

  const cleared = urlOf(listCalls(context.calls).at(-1));
  assert.equal(cleared.searchParams.get('offset'), '0');
  assert.equal(cleared.searchParams.get('limit'), '50');
  assert.deepEqual(Array.from(cleared.searchParams.keys()), [
    'warehouse_id',
    'limit',
    'offset',
  ]);
  assert.equal(context.page.data.locationOptions.some((item) => item.selected), false);
  assert.equal(context.page.data.locationsSummary.some((item) => item.selected), false);
  assert.equal(context.page.data.importOptions.some((item) => item.selected), false);
});

test('list, summary, location options and import options fail and retry independently', async () => {
  const backend = makeBackend();
  const flags = { summary: true, locations: true, imports: true };
  let locationsCall = 0;
  const context = setupPage((options) => {
    const url = urlOf(options);
    if (url.pathname === LOCATIONS_PATH) {
      const current = locationsCall;
      locationsCall += 1;
      if (current === 0 && flags.summary) throw networkError();
      if (current === 1 && flags.locations) throw networkError();
      return backend(options);
    }
    if (isImportCall(options) && flags.imports) throw networkError();
    return backend(options);
  });
  await context.page.onShow();
  assert.equal(context.page.data.objects.length, 4);
  assert.equal(context.page.data.loading, false);
  assert.equal(context.page.data.error, '');
  assert.equal(context.page.data.summaryError, '网络连接失败，请检查网络后重试');
  assert.equal(context.page.data.summaryLoading, false);
  assert.equal(context.page.data.locationsSummary.length, 0);
  assert.equal(context.page.data.locationOptionsError, '网络连接失败，请检查网络后重试');
  assert.equal(context.page.data.locationOptionsLoading, false);
  assert.equal(context.page.data.locationOptions.length, 0);
  assert.equal(context.page.data.importOptionsError, '网络连接失败，请检查网络后重试');
  assert.equal(context.page.data.importOptionsLoading, false);
  assert.equal(context.page.data.importOptions.length, 0);

  flags.summary = false;
  await context.page.onRetrySummary();
  assert.equal(context.page.data.summaryError, '');
  assert.equal(context.page.data.locationsSummary.length, 2);
  assert.equal(context.page.data.objects.length, 4);
  assert.equal(context.page.data.locationOptions.length, 0);
  assert.equal(context.page.data.importOptions.length, 0);

  flags.locations = false;
  await context.page.onRetryLocationOptions();
  assert.equal(context.page.data.locationOptionsError, '');
  assert.equal(context.page.data.locationOptions.length, 2);
  assert.equal(context.page.data.importOptions.length, 0);

  flags.imports = false;
  await context.page.onRetryImportOptions();
  assert.equal(context.page.data.importOptionsError, '');
  assert.deepEqual(
    context.page.data.importOptions.map((item) => item.import_id),
    ['imp-1', 'imp-2', 'imp-3'],
  );
  assert.equal(context.page.data.summaryError, '');
  assert.equal(context.page.data.locationOptionsError, '');
});

test('list failure retries independently while summary and options remain available', async () => {
  const backend = makeBackend();
  let failFirst = true;
  const context = setupPage((options) => {
    if (isListCall(options) && failFirst) {
      failFirst = false;
      throw networkError();
    }
    return backend(options);
  });
  await context.page.onShow();
  assert.equal(context.page.data.error, '网络连接失败，请检查网络后重试');
  assert.equal(context.page.data.loading, false);
  assert.equal(context.page.data.objects.length, 0);
  assert.equal(context.page.data.total, 0);
  assert.equal(context.page.data.summaryError, '');
  assert.equal(context.page.data.locationsSummary.length, 2);
  assert.equal(context.page.data.locationOptions.length, 2);
  assert.equal(context.page.data.importOptions.length, 3);

  await context.page.onRetryObjects();
  assert.equal(context.page.data.error, '');
  assert.equal(context.page.data.loading, false);
  assert.equal(context.page.data.objects.length, 4);
  assert.equal(context.page.data.total, 4);
});

test('pagination appends 50-row pages, guards double loads, uses server offsets and stops at total', async () => {
  const objects = Array.from({ length: 120 }, (_, index) => makeObject(`page-${index}`, {
    ship_no: `SHIP-${index}`,
    pallet_no: `P-${index}`,
    actual_storage_locations: ['L-A'],
    actual_quantity_total: '1.0000',
    item_count: 1,
    delivery_note_nos: [`DN-${index}`],
  }));
  const context = setupPage(makeBackend({ objects }));
  await context.page.onShow();
  assert.equal(context.page.data.objects.length, 50);
  assert.equal(context.page.data.total, 120);
  assert.equal(context.page.data.offset, 50);
  assert.equal(context.page.data.hasMore, true);
  const listsBefore = listCalls(context.calls).length;

  const firstMore = context.page.onReachBottom();
  const duplicateMore = context.page.onReachBottom();
  assert.equal(firstMore instanceof Promise, true);
  assert.equal(duplicateMore instanceof Promise, true);
  assert.equal(context.page.data.loadingMore, true);
  await Promise.all([firstMore, duplicateMore]);
  assert.equal(listCalls(context.calls).length, listsBefore + 1);
  assert.equal(urlOf(listCalls(context.calls).at(-1)).searchParams.get('offset'), '50');
  assert.equal(context.page.data.objects.length, 100);
  assert.equal(context.page.data.offset, 100);
  assert.equal(context.page.data.hasMore, true);
  assert.equal(context.page.data.loadingMore, false);
  assert.equal(new Set(context.page.data.objects.map((item) => item.object_id)).size, 100);
  assert.equal(context.page.data.objects[0].object_id, 'page-0');
  assert.equal(context.page.data.objects[99].object_id, 'page-99');

  await context.page.onLoadMore();
  assert.equal(listCalls(context.calls).length, listsBefore + 2);
  assert.equal(urlOf(listCalls(context.calls).at(-1)).searchParams.get('offset'), '100');
  assert.equal(context.page.data.objects.length, 120);
  assert.equal(context.page.data.total, 120);
  assert.equal(context.page.data.offset, 120);
  assert.equal(context.page.data.hasMore, false);
  const callsWhenDone = context.calls.length;
  await context.page.onReachBottom();
  await context.page.onLoadMore();
  assert.equal(context.calls.length, callsWhenDone);
});

test('pagination skip duplicates without reordering and trusts server offset and total', async () => {
  const first = makeObject('dup-a');
  const second = makeObject('dup-b', { pallet_no: 'P-dup-b' });
  const third = makeObject('dup-c', { pallet_no: 'P-dup-c' });
  const context = setupPage((options) => {
    const url = urlOf(options);
    if (url.pathname === OBJECTS_PATH && url.searchParams.get('limit') === '50') {
      const offset = url.searchParams.get('offset');
      if (offset === '0') {
        return { warehouse_id: 11, objects: [first, second], total: 4, limit: 50, offset: 0 };
      }
      if (offset === '2') {
        return { warehouse_id: 11, objects: [second, third], total: 4, limit: 50, offset: 2 };
      }
      throw new Error(`unexpected offset ${offset}`);
    }
    if (url.pathname === OBJECTS_PATH && url.searchParams.get('limit') === '200') {
      return { warehouse_id: 11, objects: [], total: 0, limit: 200, offset: 0 };
    }
    if (url.pathname === LOCATIONS_PATH) {
      return { warehouse_id: 11, locations: [], total: 0 };
    }
    throw new Error(`unexpected request ${options.path}`);
  });
  await context.page.onShow();
  assert.deepEqual(context.page.data.objects.map((item) => item.object_id), ['dup-a', 'dup-b']);
  assert.equal(context.page.data.offset, 2);
  assert.equal(context.page.data.hasMore, true);
  await context.page.onLoadMore();
  assert.deepEqual(context.page.data.objects.map((item) => item.object_id), ['dup-a', 'dup-b', 'dup-c']);
  assert.equal(context.page.data.total, 4);
  assert.equal(context.page.data.offset, 4);
  assert.equal(context.page.data.hasMore, false);
  assert.deepEqual(
    listCalls(context.calls).map((options) => urlOf(options).searchParams.get('offset')),
    ['0', '2'],
  );
});

test('load-more failure preserves the current list and can be retried', async () => {
  const objects = Array.from({ length: 120 }, (_, index) => makeObject(`retry-${index}`, {
    actual_storage_locations: ['L-A'],
    actual_quantity_total: '1.0000',
    item_count: 1,
  }));
  const backend = makeBackend({ objects });
  let listCount = 0;
  const context = setupPage((options) => {
    if (isListCall(options)) {
      listCount += 1;
      if (listCount === 2) throw networkError();
    }
    return backend(options);
  });
  await context.page.onShow();
  assert.equal(context.page.data.objects.length, 50);
  assert.equal(context.page.data.loadingMore, false);
  const callsBefore = context.calls.length;
  await context.page.onLoadMore();
  assert.equal(context.page.data.objects.length, 50);
  assert.equal(context.page.data.total, 120);
  assert.equal(context.page.data.offset, 50);
  assert.equal(context.page.data.hasMore, true);
  assert.equal(context.page.data.loadingMore, false);
  assert.equal(context.page.data.loadMoreError, '网络连接失败，请检查网络后重试');
  assert.equal(context.page.data.loading, false);
  assert.equal(context.page.data.error, '');
  assert.equal(context.calls.length, callsBefore + 1);

  await context.page.onRetryLoadMore();
  assert.equal(context.page.data.loadMoreError, '');
  assert.equal(context.page.data.objects.length, 100);
  assert.equal(context.page.data.offset, 100);
  assert.equal(context.page.data.hasMore, true);
  assert.equal(context.page.data.loadingMore, false);
});

test('pull-down refresh restarts at offset 0 while retaining every active filter', async () => {
  const objects = Array.from({ length: 120 }, (_, index) => makeObject(`refresh-${index}`, {
    ship_no: 'H-REFRESH',
    pallet_no: `P-${index}`,
    actual_storage_locations: ['L-A'],
    actual_quantity_total: '1.0000',
    item_count: 1,
    delivery_note_nos: ['DN-R'],
  }));
  const context = setupPage(makeBackend({ objects }));
  await context.page.onShow();
  await context.page.onConfirmSearch({ detail: { value: ' H-REFRESH ' } });
  await context.page.onLocationOptionTap({ currentTarget: { dataset: { index: 0 } } });
  context.page.onDeliveryNoteInput({ detail: { value: 'DN-R' } });
  await context.page.onAddDeliveryNote();
  await context.page.onHasPalletChange({ detail: { value: '1' } });
  await context.page.onLoadMore();
  assert.equal(context.page.data.objects.length, 100);
  assert.equal(context.page.data.offset, 100);
  assert.equal(context.page.data.hasMore, true);
  const before = {
    q: context.page.data.q,
    queryInput: context.page.data.queryInput,
    locations: [...context.page.data.locations],
    locationMissing: context.page.data.locationMissing,
    deliveryNotes: [...context.page.data.deliveryNotes],
    importIds: [...context.page.data.importIds],
    hasPallet: context.page.data.hasPallet,
  };

  await context.page.onPullDownRefresh();
  assert.equal(context.stopPullDownCount(), 1);
  assert.deepEqual({
    q: context.page.data.q,
    queryInput: context.page.data.queryInput,
    locations: [...context.page.data.locations],
    locationMissing: context.page.data.locationMissing,
    deliveryNotes: [...context.page.data.deliveryNotes],
    importIds: [...context.page.data.importIds],
    hasPallet: context.page.data.hasPallet,
  }, before);
  const lastList = urlOf(listCalls(context.calls).at(-1));
  assert.equal(lastList.searchParams.get('offset'), '0');
  assert.equal(lastList.searchParams.get('limit'), '50');
  assert.equal(lastList.searchParams.get('q'), 'H-REFRESH');
  assert.deepEqual(lastList.searchParams.getAll('actual_storage_location'), ['L-A']);
  assert.deepEqual(lastList.searchParams.getAll('delivery_note_no'), ['DN-R']);
  assert.equal(lastList.searchParams.get('has_pallet'), 'true');
  assert.equal(context.page.data.objects.length, 50);
  assert.equal(context.page.data.offset, 50);
  assert.equal(context.page.data.total, 120);
  assert.equal(context.page.data.hasMore, true);
  assert.equal(context.page.data.loading, false);
});

test('warehouse switch clears all filters and old responses cannot overwrite the new warehouse', async () => {
  const oldObjects = defaultObjects();
  const newObjects = [
    makeObject('new-1', {
      ship_no: 'H-NEW',
      pallet_no: 'P-NEW',
      actual_storage_locations: ['NEW-LOC'],
      import_ids: ['imp-new'],
      sources: [{
        import_id: 'imp-new',
        source_file_name: '新仓清单.xlsx',
        source_sheet_name: '新仓页',
      }],
      delivery_note_nos: ['NEW-DN'],
    }),
    makeObject('new-2', {
      ship_no: 'H-NEW-2',
      pallet_no: 'P-NEW-2',
      actual_storage_locations: [],
      import_ids: ['imp-new'],
      sources: [{
        import_id: 'imp-new',
        source_file_name: '新仓清单.xlsx',
        source_sheet_name: '新仓页',
      }],
      delivery_note_nos: ['NEW-DN-2'],
    }),
  ];
  const oldBackend = makeBackend({ objects: oldObjects });
  const newBackend = makeBackend({ objects: newObjects });
  const held = [];
  let holdOld = false;
  const context = setupPage((options) => {
    const warehouseId = urlOf(options).searchParams.get('warehouse_id');
    if (warehouseId === '22') return newBackend(options);
    if (holdOld) {
      const gate = deferred();
      held.push({ gate, options });
      return gate.promise;
    }
    return oldBackend(options);
  });
  await context.page.onShow();
  await context.page.onConfirmSearch({ detail: { value: 'H-145' } });
  await context.page.onLocationOptionTap({ currentTarget: { dataset: { index: 0 } } });
  context.page.onDeliveryNoteInput({ detail: { value: 'DN-01' } });
  await context.page.onAddDeliveryNote();
  await context.page.onHasPalletChange({ detail: { value: '1' } });
  assert.equal(context.page.data.objects.length > 0, true);
  assert.equal(context.page.data.hasActiveFilters, true);

  holdOld = true;
  const oldFilter = context.page.onConfirmSearch({ detail: { value: 'OLD-FILTER' } });
  const oldLocations = context.page.loadLocationOptions();
  const oldImports = context.page.loadImportOptions();
  const oldDetail = context.page.openDetail('obj-a1');
  await Promise.resolve();
  assert.equal(held.length >= 5, true, 'old list, summary, options, facets and detail are in flight');

  context.setSession({
    ...SESSION,
    warehouseId: 22,
    user: { ...SESSION.user },
  });
  const switched = context.page.onShow();
  assert.equal(context.page.data.warehouseId, '22');
  assert.equal(context.page.data.q, '');
  assert.equal(context.page.data.queryInput, '');
  assert.deepEqual(context.page.data.locations, []);
  assert.equal(context.page.data.locationMissing, false);
  assert.deepEqual(context.page.data.deliveryNotes, []);
  assert.deepEqual(context.page.data.importIds, []);
  assert.equal(context.page.data.hasPallet, null);
  assert.equal(context.page.data.hasActiveFilters, false);
  assert.equal(context.page.data.objects.length, 0);
  assert.equal(context.page.data.detailObjectId, '');
  assert.equal(context.page.data.detail, null);
  await switched;
  assert.deepEqual(
    context.page.data.objects.map((item) => item.object_id),
    ['new-1', 'new-2'],
  );
  assert.deepEqual(
    context.page.data.locationsSummary.map((item) => item.location_text),
    ['NEW-LOC'],
  );
  assert.deepEqual(
    context.page.data.locationOptions.map((item) => item.location_text),
    ['NEW-LOC'],
  );
  assert.deepEqual(
    context.page.data.importOptions.map((item) => item.label),
    ['新仓清单.xlsx'],
  );
  const newRequests = context.calls.filter((options) => (
    urlOf(options).searchParams.get('warehouse_id') === '22'
  ));
  assert.equal(newRequests.length >= 4, true);
  for (const options of newRequests) {
    const params = urlOf(options).searchParams;
    assert.equal(params.has('q'), false);
    assert.equal(params.has('actual_storage_location'), false);
    assert.equal(params.has('location_missing'), false);
    assert.equal(params.has('delivery_note_no'), false);
    assert.equal(params.has('import_id'), false);
    assert.equal(params.has('has_pallet'), false);
  }

  for (const entry of held) {
    entry.gate.resolve(oldBackend(entry.options));
  }
  await Promise.all([oldFilter, oldLocations, oldImports, oldDetail]);
  assert.equal(context.page.data.warehouseId, '22');
  assert.equal(context.page.data.q, '');
  assert.deepEqual(context.page.data.locations, []);
  assert.equal(context.page.data.detailObjectId, '');
  assert.equal(context.page.data.detail, null);
  assert.deepEqual(
    context.page.data.objects.map((item) => item.object_id),
    ['new-1', 'new-2'],
  );
  assert.deepEqual(
    context.page.data.locationsSummary.map((item) => item.location_text),
    ['NEW-LOC'],
  );
  assert.deepEqual(
    context.page.data.locationOptions.map((item) => item.location_text),
    ['NEW-LOC'],
  );
  assert.deepEqual(
    context.page.data.importOptions.map((item) => item.label),
    ['新仓清单.xlsx'],
  );
});

test('object detail renders object×spec receipts, photos, source files and source rows without per-row actual', async () => {
  const subjectId = 'detail/甲 01';
  const subject = makeObject(subjectId, {
    ship_no: 'H-DETAIL',
    pallet_no: 'P-DETAIL',
    actual_storage_locations: ['L-01', 'L-02'],
    actual_quantity_total: '10.5000',
    item_count: 2,
    item_names: ['甲法兰', '乙垫片'],
    delivery_note_nos: ['DN-DETAIL-1', 'DN-DETAIL-2'],
    import_ids: ['imp-detail-a', 'imp-detail-b'],
    sources: [
      {
        import_id: 'imp-detail-a',
        source_file_name: '首份清单.xlsx',
        source_sheet_name: '图纸明细',
      },
      {
        import_id: 'imp-detail-b',
        source_file_name: null,
        source_sheet_name: null,
      },
    ],
    specifications: [
      {
        material_spec: null,
        actual_quantity: '7.5000',
        outbound_quantity: '0.0000',
        remaining_quantity: '7.5000',
        receipts: [
          makeReceipt(subjectId, 'd1', {
            entry_mode: 'PALLET',
            reported_quantity: '5.0000',
            delivery_note_no: 'DN-DETAIL-1',
            actual_quantity: '4.5000',
            actual_storage_location: 'L-01',
            recorded_by: '收货员甲',
            recorded_at: '2026-12-24T08:30:00+08:00',
            source_snapshot_count: 1,
            label_photos: [
              { photo_id: 'photo-d1', file_name: '吊牌正面.jpg' },
              { photo_id: 'photo-d2', file_name: '吊牌背面.jpg' },
            ],
          }),
          makeReceipt(subjectId, 'd2', {
            entry_mode: 'DRAWING',
            reported_quantity: '4.0000',
            delivery_note_no: 'DN-DETAIL-2',
            actual_quantity: '3.0000',
            actual_storage_location: 'L-02',
            recorded_by: '收货员乙',
            recorded_at: '2026-12-25T09:45:00+08:00',
            source_snapshot_count: 1,
            label_photos: [],
          }),
        ],
      },
      {
        material_spec: '规格甲',
        actual_quantity: '3.0000',
        outbound_quantity: '0',
        remaining_quantity: '3.0000',
        receipts: [
          makeReceipt(subjectId, 'd3', {
            entry_mode: 'MANUAL',
            reported_quantity: '3.0000',
            delivery_note_no: 'DN-DETAIL-2',
            actual_quantity: '3.0000',
            actual_storage_location: 'L-01',
            recorded_by: '收货员丙',
            recorded_at: '2026-12-26T10:15:00+08:00',
            source_snapshot_count: 1,
            label_photos: [{ photo_id: 'photo-d3', file_name: '规格甲.jpg' }],
          }),
        ],
      },
    ],
  });
  const items = [
    {
      source_kind: 'DRAWING_COUNT',
      snapshot_id: 'snapshot-d1',
      receipt_id: `${subjectId}-receipt-d1`,
      line_id: 'line-d1',
      line_kind: 'PALLET_ITEM',
      source_row_no: 1,
      pallet_no: 'P-DETAIL',
      pallet_description: '甲法兰\n轻放防潮',
      drawing_no: 'DWG-D-1',
      item_name: '甲法兰',
      unit: '件',
      listed_quantity: '9.0000',
      delivery_note_no: 'DN-DETAIL-1',
      import_id: 'imp-detail-a',
      source_file_name: '首份清单.xlsx',
      source_sheet_name: '图纸明细',
      material_spec: null,
    },
    {
      source_kind: 'DRAWING_COUNT',
      snapshot_id: 'snapshot-d2',
      receipt_id: `${subjectId}-receipt-d2`,
      line_id: 'line-d2',
      line_kind: 'POOL_LINE',
      source_row_no: 2,
      pallet_no: null,
      pallet_description: null,
      drawing_no: null,
      item_name: '乙垫片',
      unit: null,
      listed_quantity: '3.0000',
      delivery_note_no: 'DN-DETAIL-2',
      import_id: 'imp-detail-b',
      source_file_name: null,
      source_sheet_name: null,
      material_spec: '规格甲',
      actual_quantity: '99.0000',
    },
  ];
  const payload = makeDetailPayload(subject, { items });
  const context = setupPage(makeBackend({
    objects: [subject],
    details: { [subject.object_id]: payload },
  }));
  await context.page.onShow();
  await context.page.onConfirmSearch({ detail: { value: ' H-DETAIL ' } });
  await context.page.toggleLocation('L-01');
  assert.equal(context.page.data.objects.length, 1);
  const listSnapshot = JSON.stringify(context.page.data.objects);

  const opened = context.page.onObjectTap({
    currentTarget: { dataset: { id: subject.object_id } },
  });
  assert.equal(context.page.data.detailObjectId, subject.object_id);
  assert.equal(context.page.data.detailLoading, true);
  await opened;
  const detailCall = detailCalls(context.calls).at(-1);
  assert.equal(
    urlOf(detailCall).pathname,
    `${OBJECTS_PATH}/${encodeURIComponent(subject.object_id)}`,
  );
  assert.equal(detailCall.method, undefined);
  assert.equal(context.page.data.detailLoading, false);
  assert.equal(context.page.data.detailError, '');
  const detail = context.page.data.detail;
  assert.equal(Object.hasOwn(detail, 'receipt'), false);
  assert.equal(Object.hasOwn(detail, 'source'), false);
  assert.equal(detail.object.object_type_text, '托盘');
  assert.equal(detail.object.ship_no_text, 'H-DETAIL');
  assert.equal(detail.object.object_identity_label, '托盘号');
  assert.equal(detail.object.object_identity_text, 'P-DETAIL');
  assert.equal(detail.object.actual_storage_location_text, 'L-01、L-02');
  assert.deepEqual(detail.object.actual_storage_locations, ['L-01', 'L-02']);
  assert.equal(detail.object.location_missing, false);
  assert.equal(detail.object.delivery_note_nos_text, 'DN-DETAIL-1、DN-DETAIL-2');
  assert.equal(detail.object.actual_quantity_total_text, '10.5');
  assert.equal(detail.object.item_count_text, '2 条');
  assert.equal(detail.object.specification_count_text, '2 个');
  assert.equal(detail.object.source_count_text, '2 份');
  assert.equal(detail.object.received_by_text, '收货员甲');

  assert.equal(detail.specifications.length, 2);
  const blankSpec = detail.specifications[0];
  assert.equal(blankSpec.material_spec, null);
  assert.equal(blankSpec.material_spec_text, '未填规格');
  assert.equal(blankSpec.actual_quantity_text, '7.5');
  assert.equal(blankSpec.outbound_quantity_text, '0');
  assert.equal(blankSpec.remaining_quantity_text, '7.5');
  assert.equal(blankSpec.receipt_count, 2);
  assert.equal(blankSpec.receipt_count_text, '2 次');
  const firstReceipt = blankSpec.receipts[0];
  assert.equal(firstReceipt.entry_mode_text, '托盘整托');
  assert.equal(firstReceipt.delivery_note_no_text, 'DN-DETAIL-1');
  assert.equal(firstReceipt.session_id_text, `${subjectId}-session-d1`);
  assert.equal(firstReceipt.reported_quantity_text, '5');
  assert.equal(firstReceipt.actual_quantity_text, '4.5');
  assert.equal(firstReceipt.actual_storage_location_text, 'L-01');
  assert.equal(firstReceipt.recorded_by_text, '收货员甲');
  assert.equal(firstReceipt.recorded_at_text, '12-24 08:30');
  assert.equal(firstReceipt.source_snapshot_count_text, '1');
  assert.equal(firstReceipt.photo_count_text, '2 张');
  assert.deepEqual(
    firstReceipt.label_photos.map((photo) => photo.file_name_text),
    ['吊牌正面.jpg', '吊牌背面.jpg'],
  );
  const secondReceipt = blankSpec.receipts[1];
  assert.equal(secondReceipt.entry_mode_text, '图号登记');
  assert.equal(secondReceipt.delivery_note_no_text, 'DN-DETAIL-2');
  assert.equal(secondReceipt.actual_quantity_text, '3');
  assert.equal(secondReceipt.actual_storage_location_text, 'L-02');
  assert.equal(secondReceipt.recorded_by_text, '收货员乙');
  assert.equal(secondReceipt.recorded_at_text, '12-25 09:45');
  assert.equal(secondReceipt.photo_count_text, '0 张');
  assert.deepEqual(secondReceipt.label_photos, []);
  const namedSpec = detail.specifications[1];
  assert.equal(namedSpec.material_spec_text, '规格甲');
  assert.equal(namedSpec.actual_quantity_text, '3');
  assert.equal(namedSpec.outbound_quantity_text, '0');
  assert.equal(namedSpec.remaining_quantity_text, '3');
  assert.equal(namedSpec.receipts[0].entry_mode_text, '无图号/无托盘物资');
  assert.equal(namedSpec.receipts[0].recorded_at_text, '12-26 10:15');
  assert.equal(namedSpec.receipts[0].label_photos[0].file_name_text, '规格甲.jpg');

  assert.equal(detail.sources.length, 2);
  assert.equal(detail.sources[0].import_id_text, 'imp-detail-a');
  assert.equal(detail.sources[0].source_file_name_text, '首份清单.xlsx');
  assert.equal(detail.sources[0].source_sheet_name_text, '图纸明细');
  assert.equal(detail.sources[1].import_id_text, 'imp-detail-b');
  assert.equal(detail.sources[1].source_file_name_text, '—');
  assert.equal(detail.sources[1].source_sheet_name_text, '—');

  assert.equal(detail.items.length, 2);
  const first = detail.items[0];
  assert.equal(first.line_kind_text, '托盘来源行');
  assert.equal(first.material_spec_text, '未填规格');
  assert.equal(first.item_name_text, '甲法兰');
  assert.equal(first.drawing_no_text, 'DWG-D-1');
  assert.equal(first.pallet_no_text, 'P-DETAIL');
  assert.equal(first.pallet_description_text, '甲法兰\n轻放防潮');
  assert.equal(first.unit_text, '件');
  assert.equal(first.listed_quantity_text, '9');
  assert.equal(first.delivery_note_no_text, 'DN-DETAIL-1');
  assert.equal(first.import_id_text, 'imp-detail-a');
  assert.equal(first.source_file_name_text, '首份清单.xlsx');
  assert.equal(first.source_sheet_name_text, '图纸明细');
  assert.equal(first.source_row_no_text, '1');
  assert.equal(Object.hasOwn(first, 'actual_quantity'), false);
  assert.equal(Object.hasOwn(first, 'actual_quantity_text'), false);
  const second = detail.items[1];
  assert.equal(second.line_kind_text, '同名货池来源行');
  assert.equal(second.material_spec_text, '规格甲');
  assert.equal(second.item_name_text, '乙垫片');
  assert.equal(second.drawing_no_text, '—');
  assert.equal(second.pallet_no_text, '—');
  assert.equal(second.pallet_description_text, '—');
  assert.equal(second.unit_text, '—');
  assert.equal(second.listed_quantity_text, '3');
  assert.equal(second.delivery_note_no_text, 'DN-DETAIL-2');
  assert.equal(second.import_id_text, 'imp-detail-b');
  assert.equal(second.source_file_name_text, '—');
  assert.equal(second.source_sheet_name_text, '—');
  assert.equal(second.source_row_no_text, '2');
  assert.equal(Object.hasOwn(second, 'actual_quantity'), false);
  assert.equal(Object.hasOwn(second, 'actual_quantity_text'), false);
  assert.equal(detail.items.some((item) => Object.hasOwn(item, 'actual_quantity_text')), false);

  const callsBeforeClose = context.calls.length;
  context.page.closeDetail();
  assert.equal(context.calls.length, callsBeforeClose);
  assert.equal(context.page.data.detailObjectId, '');
  assert.equal(context.page.data.detail, null);
  assert.equal(context.page.data.detailLoading, false);
  assert.equal(context.page.data.detailError, '');
  assert.equal(context.page.data.q, 'H-DETAIL');
  assert.equal(context.page.data.queryInput, 'H-DETAIL');
  assert.deepEqual(context.page.data.locations, ['L-01']);
  assert.equal(context.page.data.locationMissing, false);
  assert.equal(context.page.data.objects.length, 1);
  assert.equal(JSON.stringify(context.page.data.objects), listSnapshot);
});

test('detail failure can retry and a slow old detail cannot overwrite the current object', async () => {
  const bad = makeObject('bad-detail', { ship_no: 'H-BAD' });
  const slow = makeObject('slow-detail', { ship_no: 'H-SLOW' });
  const fast = makeObject('fast-detail', { ship_no: 'H-FAST' });
  const backend = makeBackend({ objects: [bad, slow, fast] });
  const slowGate = deferred();
  let badAttempts = 0;
  const context = setupPage((options) => {
    const url = urlOf(options);
    if (url.pathname === `${OBJECTS_PATH}/${bad.object_id}`) {
      badAttempts += 1;
      if (badAttempts === 1) throw networkError();
      return makeDetailPayload(bad);
    }
    if (url.pathname === `${OBJECTS_PATH}/${slow.object_id}`) return slowGate.promise;
    return backend(options);
  });
  await context.page.onShow();
  await context.page.onObjectTap({
    currentTarget: { dataset: { id: bad.object_id } },
  });
  assert.equal(context.page.data.detailLoading, false);
  assert.equal(context.page.data.detail, null);
  assert.equal(context.page.data.detailError, '网络连接失败，请检查网络后重试');
  assert.equal(context.page.data.detailObjectId, bad.object_id);

  await context.page.onDetailRetry();
  assert.equal(context.page.data.detailError, '');
  assert.equal(context.page.data.detail.object.object_id, bad.object_id);
  assert.equal(context.page.data.detail.object.ship_no_text, 'H-BAD');
  assert.equal(badAttempts, 2);

  const slowPromise = context.page.openDetail(slow.object_id);
  assert.equal(context.page.data.detailObjectId, slow.object_id);
  assert.equal(context.page.data.detailLoading, true);
  assert.equal(context.page.data.detail, null);
  await context.page.onObjectTap({
    currentTarget: { dataset: { id: fast.object_id } },
  });
  assert.equal(context.page.data.detail.object.object_id, fast.object_id);
  assert.equal(context.page.data.detail.object.ship_no_text, 'H-FAST');
  assert.equal(context.page.data.detailLoading, false);
  slowGate.resolve(makeDetailPayload(slow));
  await slowPromise;
  assert.equal(context.page.data.detailObjectId, fast.object_id);
  assert.equal(context.page.data.detail.object.object_id, fast.object_id);
  assert.equal(context.page.data.detail.object.ship_no_text, 'H-FAST');
  assert.equal(context.page.data.detailLoading, false);
});

test('unload makes an in-flight list response invisible', async () => {
  const backend = makeBackend();
  const gate = deferred();
  const context = setupPage((options) => {
    if (isListCall(options)) return gate.promise;
    return backend(options);
  });
  const pending = context.page.onShow();
  assert.equal(context.page.data.loading, true);
  context.page.onUnload();
  gate.resolve(backend({
    path: buildInStockObjectsPath({ warehouseId: 11, filters: {}, offset: 0 }),
  }));
  await pending;
  assert.equal(context.page.data.objects.length, 0);
  assert.equal(context.page.data.total, 0);
});

test('object decoration maps three B163 object types, identities, all locations and specification/source counts', () => {
  const pallet = decorateStockObject(makeObject('multi', {
    actual_storage_locations: ['L-02', 'L-01', 'L-02', '  '],
    import_ids: ['imp-a', 'imp-b'],
    sources: [
      { import_id: 'imp-a', source_file_name: '甲清单.xlsx', source_sheet_name: '页甲' },
      { import_id: 'imp-b', source_file_name: '乙清单.xlsx', source_sheet_name: '页乙' },
    ],
  }));
  assert.equal(pallet.object_type_text, '托盘');
  assert.equal(pallet.object_identity_label, '托盘号');
  assert.equal(pallet.object_identity_text, 'P-multi');
  assert.equal(pallet.pallet_no_text, 'P-multi');
  assert.equal(pallet.actual_storage_location, null, 'multi-location scalar is null in B163');
  assert.deepEqual(pallet.actual_storage_locations, ['L-02', 'L-01']);
  assert.equal(pallet.actual_storage_location_text, 'L-02、L-01');
  assert.equal(pallet.location_missing, false);
  assert.equal(pallet.specification_count, 2);
  assert.equal(pallet.specification_count_text, '2 个');
  assert.equal(pallet.source_count, 2);
  assert.equal(pallet.source_count_text, '2 份');

  const drawing = decorateStockObject(makeObject('drawing', {
    object_type: 'DRAWING',
    has_pallet: false,
    pallet_no: null,
    pallet_nos: [],
    drawing_no: 'DWG-167',
    drawing_nos: ['DWG-167'],
    item_name: null,
    actual_storage_locations: ['D-01'],
    specifications: [],
  }));
  assert.equal(drawing.object_type_text, '无托盘图号');
  assert.equal(drawing.object_identity_label, '图号');
  assert.equal(drawing.object_identity_text, 'DWG-167');
  assert.equal(drawing.pallet_no_text, '—');
  assert.equal(drawing.has_pallet, false);
  assert.equal(drawing.specification_count_text, '0 个');
  assert.equal(drawing.actual_storage_location_text, 'D-01');

  const manual = decorateStockObject(makeObject('manual', {
    object_type: 'MANUAL',
    has_pallet: false,
    pallet_no: null,
    pallet_nos: [],
    drawing_no: null,
    drawing_nos: [],
    item_name: '无图号法兰',
    item_names: ['无图号法兰'],
    actual_storage_locations: [],
    specifications: [],
  }));
  assert.equal(manual.object_type_text, '无图号/无托盘物资');
  assert.equal(manual.object_identity_label, '物资名称');
  assert.equal(manual.object_identity_text, '无图号法兰');
  assert.equal(manual.pallet_no_text, '—');
  assert.equal(manual.item_name_text, '无图号法兰');
  assert.equal(manual.actual_storage_location_text, '未记录库位');
  assert.equal(manual.location_missing, true);

  const palletWithoutNumber = decorateStockObject(makeObject('pallet-no-number', {
    pallet_no: null,
    pallet_nos: [],
  }));
  assert.equal(palletWithoutNumber.object_identity_label, '托盘号');
  assert.equal(palletWithoutNumber.object_identity_text, '—');
  assert.equal(palletWithoutNumber.pallet_no_text, '—');
  assert.equal(palletWithoutNumber.pallet_no_text.includes('pallet-no-number'), false);
});

test('stock template is read-only and exposes B163 object/specification/receipt/source fields', () => {
  const root = path.resolve(__dirname, '..');
  const template = fs.readFileSync(
    path.join(root, 'pages/prewarehouse-stock/index.wxml'),
    'utf8',
  );
  const pageJs = fs.readFileSync(
    path.join(root, 'pages/prewarehouse-stock/index.js'),
    'utf8',
  );
  const util = fs.readFileSync(
    path.join(root, 'utils/prewarehouse-stock.js'),
    'utf8',
  );
  const config = JSON.parse(fs.readFileSync(
    path.join(root, 'pages/prewarehouse-stock/index.json'),
    'utf8',
  ));
  assert.equal(config.navigationBarTitleText, '前置仓在库状态');
  assert.equal(config.enablePullDownRefresh, true);

  for (const label of [
    '对象类型',
    '船号',
    '当前实际库位',
    '物资摘要',
    '物资条数',
    '规格数',
    '来源单数',
    '实收数量合计',
    '对象定位',
    '规格实收',
    '实收',
    '已出',
    '剩余',
    '登记收据',
    '会话',
    '实际库位',
    '登记人',
    '登记时间',
    '照片',
    '来源文件',
    '来源行快照',
    '图号',
    '物资名称',
    '托盘号',
    '原始描述',
    '清单数',
    '单位',
    '送货单号',
    '导入编号',
    '工作表',
  ]) {
    assert.ok(template.includes(label), `template includes ${label}`);
  }
  assert.equal((template.match(/class="object-field/g) || []).length, 9);
  for (const binding of [
    'item.object_type_text',
    'item.object_identity_label',
    'item.object_identity_text',
    'item.actual_storage_location_text',
    'item.specification_count_text',
    'item.source_count_text',
    'detail.specifications',
    'receipt.entry_mode_text',
    'receipt.delivery_note_no_text',
    'receipt.session_id_text',
    'receipt.actual_quantity_text',
    'receipt.actual_storage_location_text',
    'receipt.recorded_by_text',
    'receipt.recorded_at_text',
    'receipt.label_photos',
    'photo.file_name_text',
    'detail.sources',
    'detail.items',
    'item.material_spec_text',
    'item.outbound_quantity_text',
    'item.remaining_quantity_text',
    'item.listed_quantity_text',
  ]) {
    assert.ok(template.includes(binding), `template binds ${binding}`);
  }
  for (const forbidden of [
    '库存',
    '应收',
    '差异',
    '累计出库',
    '清单数量',
    '旧库存',
    '容量',
    '满度',
    '空库位',
    '编辑',
    '移库',
    '出库',
    '撤销',
    '扣减',
  ]) {
    assert.equal(template.includes(forbidden), false, `template excludes ${forbidden}`);
  }
  for (const source of [template, pageJs, util]) {
    for (const forbidden of [
      'inventory_quantity',
      'difference_quantity',
    ]) {
      assert.equal(source.includes(forbidden), false, `excludes ${forbidden}`);
    }
  }
  for (const forbidden of ['PALLET_GROUP', 'DRAWING_GROUP', 'MANUAL_GROUP']) {
    assert.equal(`${pageJs}\n${util}`.includes(forbidden), false, `no old object type ${forbidden}`);
  }
  for (const forbidden of ['listed_quantity', 'outbound_quantity']) {
    assert.equal(pageJs.includes(forbidden), false, `page leaves ${forbidden} to helper decoration`);
  }
  assert.equal(util.includes('payload?.receipt'), false);
  assert.equal(/payload\?\.source(?!s)/.test(util), false);
  assert.equal(template.includes('detail.receipt'), false);
  assert.equal(template.includes('detail.source.'), false);
  for (const forbidden of [
    '实收信息',
    '来源信息',
    '实收物资',
    'PO号 / 行号',
    '改单号',
    '供应商',
    '收货日期',
    'remark_text',
  ]) {
    assert.equal(template.includes(forbidden), false, `template excludes old detail copy ${forbidden}`);
  }
  const sourceStart = template.indexOf('来源行快照（');
  const sourceEnd = template.indexOf('返回首页', sourceStart);
  assert.ok(sourceStart >= 0 && sourceEnd > sourceStart, 'source-row section is present');
  const sourceRows = template.slice(sourceStart, sourceEnd);
  for (const forbidden of [
    'actual_quantity',
    '实收数量',
    'po_text',
    'supplier_text',
    'change_order_no_text',
    'receipt_date_text',
    'remark_text',
  ]) {
    assert.equal(sourceRows.includes(forbidden), false, `source row excludes ${forbidden}`);
  }
  assert.equal(sourceRows.includes('listed_quantity_text'), true);
  for (const contractField of [
    'actual_storage_locations',
    'specifications',
    'receipts',
    'outbound_quantity',
    'remaining_quantity',
    'import_ids',
    'source_file_name',
  ]) {
    assert.ok(util.includes(contractField), `helper maps ${contractField}`);
  }
  assert.equal(/method\s*:\s*['"](POST|PUT|PATCH|DELETE)/i.test(pageJs), false);
  assert.equal(pageJs.includes('upload('), false);
  assert.equal(pageJs.includes('/receipts'), false);
  assert.equal(pageJs.includes('onReachBottom'), true);
  assert.equal(pageJs.includes('onPullDownRefresh'), true);
  assert.equal(pageJs.includes('onUnload'), true);
  assert.equal(template.includes('当前仓暂无在库对象'), true);
  assert.equal(template.includes('没有匹配的在库对象'), true);
  assert.equal(template.includes('当前筛选下暂无无托盘的在库对象'), true);
  assert.equal(template.includes("wx:elif=\"{{hasPallet === false}}\""), true);
  assert.equal(template.includes('option-chip-active'), true);
  assert.equal(template.includes('location-card-active'), true);
  assert.equal(template.includes('location-card-occupied'), true);
  assert.equal(template.includes('✓ '), true);
  assert.equal(template.includes('清除筛选'), true);
  assert.equal(util.includes('未记录库位'), true);
});

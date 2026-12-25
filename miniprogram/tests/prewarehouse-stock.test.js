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

function makeObject(id, overrides = {}) {
  return {
    object_type: 'PALLET_GROUP',
    object_id: id,
    group_id: id,
    has_pallet: true,
    ship_no: 'H-145-甲',
    pallet_no: `P-${id}`,
    actual_storage_location: 'A-01',
    item_count: 2,
    item_names: ['甲法兰', '乙垫片'],
    actual_quantity_total: '10.5000',
    received_at: '2026-12-24T02:00:00+08:00',
    received_by: '收货员甲',
    import_id: 'imp-1',
    source_file_name: '首份清单.xlsx',
    delivery_note_nos: ['DN-01'],
    drawing_nos: ['DWG-A'],
    ...overrides,
  };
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
      actual_storage_location: 'B-02',
      actual_quantity_total: '4.2500',
      item_count: 1,
      item_names: ['丙螺栓'],
      import_id: 'imp-2',
      source_file_name: '第二份清单.xlsx',
      delivery_note_nos: ['DN-02'],
      drawing_nos: ['DWG-B'],
    }),
    makeObject('obj-null', {
      ship_no: 'H-147-丙',
      pallet_no: 'P-147-C',
      actual_storage_location: null,
      actual_quantity_total: '2.0000',
      item_count: 1,
      item_names: ['戊螺母'],
      import_id: 'imp-3',
      source_file_name: null,
      delivery_note_nos: [],
      drawing_nos: ['DWG-C'],
    }),
  ];
}

function isMissingLocation(value) {
  return value === null || value === undefined || String(value).trim() === '';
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
      const matchesNamed = locations.includes(object.actual_storage_location);
      const matchesMissing = locationMissing && isMissingLocation(
        object.actual_storage_location,
      );
      if (!matchesNamed && !matchesMissing) return false;
    }
    if (importIds.length && !importIds.includes(object.import_id)) return false;
    if (deliveryNotes.length) {
      const notes = object.delivery_note_nos || [];
      if (!deliveryNotes.some((note) => notes.includes(note))) return false;
    }
    if (query) {
      const haystack = [
        object.ship_no,
        object.pallet_no,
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
    const missing = isMissingLocation(object.actual_storage_location);
    const key = missing ? '__missing__' : `location:${object.actual_storage_location}`;
    if (!groups.has(key)) {
      groups.set(key, {
        actual_storage_location: missing ? null : object.actual_storage_location,
        object_count: 0,
        item_count: 0,
        actual_quantity_total: 0,
      });
    }
    const entry = groups.get(key);
    entry.object_count += 1;
    entry.item_count += Number(object.item_count || 0);
    entry.actual_quantity_total += Number(object.actual_quantity_total || 0);
  }
  return Array.from(groups.values())
    .sort((left, right) => {
      if (left.actual_storage_location === null) return 1;
      if (right.actual_storage_location === null) return -1;
      return String(left.actual_storage_location).localeCompare(
        String(right.actual_storage_location),
      );
    })
    .map((entry) => ({
      ...entry,
      actual_quantity_total: entry.actual_quantity_total.toFixed(4),
    }));
}

function makeDetailPayload(object) {
  return {
    object,
    items: [
      {
        item_id: `${object.object_id}-item-1`,
        group_id: object.object_id,
        source_row_no: 1,
        drawing_no: 'DWG-145-甲',
        item_name: '甲法兰',
        unit: '件',
        actual_quantity: '7.5000',
        delivery_note_no: 'DN-145-甲',
        po_no: 'PO-145',
        po_line_no: '20',
        change_order_no: 'CO-145',
        supplier: '供应商甲',
        receipt_date: '2026-12-24',
        remark: '轻放\n防潮',
      },
      {
        item_id: `${object.object_id}-item-2`,
        group_id: object.object_id,
        source_row_no: 2,
        drawing_no: null,
        item_name: '乙垫片',
        unit: null,
        actual_quantity: '3.0000',
        delivery_note_no: null,
        po_no: null,
        po_line_no: null,
        change_order_no: null,
        supplier: null,
        receipt_date: null,
        remark: null,
      },
    ],
    receipt: {
      receipt_id: `${object.object_id}-receipt`,
      group_id: object.object_id,
      warehouse_id: 11,
      received_by: '收货员甲',
      received_at: '2026-12-24T08:30:00+08:00',
      note: null,
      actual_storage_location: object.actual_storage_location,
    },
    source: {
      import_id: object.import_id,
      source_file_name: '首份清单.xlsx',
      source_sheet_name: '交货明细',
      imported_by: '导入员甲',
      imported_at: '2026-12-23T16:05:00+08:00',
    },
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
  const all = Array.from({ length: 401 }, (_, index) => ({
    import_id: index < 150 ? 'imp-0' : index < 300 ? 'imp-1' : 'imp-2',
    source_file_name: index < 300 ? `来源-${index < 150 ? 0 : 1}.xlsx` : null,
  }));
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
  assert.deepEqual(options.map((option) => option.import_id), ['imp-0', 'imp-1', 'imp-2']);
  assert.deepEqual(options.map((option) => option.label), [
    '来源-0.xlsx',
    '来源-1.xlsx',
    'imp-2',
  ]);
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
  assert.equal(page.data.objects[0].ship_no_text, 'H-145-甲');
  assert.equal(page.data.objects[0].pallet_no_text, 'P-obj-a1');
  assert.equal(page.data.objects[0].actual_storage_location_text, 'A-01');
  assert.equal(page.data.objects[0].item_names_text, '甲法兰、乙垫片');
  assert.equal(page.data.objects[0].item_count_text, '2 条');
  assert.equal(page.data.objects[0].actual_quantity_total_text, '10.5');
  assert.equal(page.data.objects[2].actual_quantity_total_text, '4.25');
  const missingLocation = page.data.objects[3];
  assert.equal(missingLocation.actual_storage_location_text, '未记录库位');
  assert.equal(missingLocation.actual_quantity_total_text, '2');
  assert.equal(page.data.locationsSummary.length, 3);
  const summaryA = page.data.locationsSummary[0];
  assert.equal(summaryA.location_text, 'A-01');
  assert.equal(summaryA.object_count, 2);
  assert.equal(summaryA.item_count, 3);
  assert.equal(summaryA.actual_quantity_total_text, '14');
  assert.equal(summaryA.selected, false);
  assert.equal(summaryA.hasObjects, true);
  const summaryNull = page.data.locationsSummary[2];
  assert.equal(summaryNull.actual_storage_location, null);
  assert.equal(summaryNull.location_text, '未记录库位');
  assert.equal(summaryNull.actual_quantity_total_text, '2');
  assert.equal(
    page.data.locationsSummary.reduce((sum, item) => sum + item.object_count, 0),
    page.data.total,
  );
  assert.deepEqual(
    page.data.locationOptions.map((item) => item.location_text),
    ['A-01', 'B-02', '未记录库位'],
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

test('location chips select multiple named buckets and NULL with repeated params; clear and card taps work', async () => {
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

  await context.page.onLocationOptionTap({ currentTarget: { dataset: { index: 2 } } });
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
  assert.equal(context.page.data.locationsSummary[2].selected, true);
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
  const objects = Array.from({ length: 205 }, (_, index) => makeObject(`big-${index}`, {
    ship_no: `SHIP-${Math.floor(index / 25)}`,
    pallet_no: `P-${index}`,
    actual_storage_location: index < 100 ? 'L-A' : 'L-B',
    actual_quantity_total: '1.0000',
    item_count: 1,
    item_names: [`物资-${index}`],
    import_id: `imp-${Math.floor(index / 60)}`,
    source_file_name: index === 180 ? null : `来源-${Math.floor(index / 60)}.xlsx`,
    delivery_note_nos: [`DN-${index}`],
  }));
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
    'imp-3',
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
  await context.page.onLocationOptionTap({ currentTarget: { dataset: { index: 2 } } });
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
  assert.equal(context.page.data.locationsSummary.length, 3);
  assert.equal(context.page.data.objects.length, 4);
  assert.equal(context.page.data.locationOptions.length, 0);
  assert.equal(context.page.data.importOptions.length, 0);

  flags.locations = false;
  await context.page.onRetryLocationOptions();
  assert.equal(context.page.data.locationOptionsError, '');
  assert.equal(context.page.data.locationOptions.length, 3);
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
  assert.equal(context.page.data.locationsSummary.length, 3);
  assert.equal(context.page.data.locationOptions.length, 3);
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
    actual_storage_location: 'L-A',
    actual_quantity_total: '1.0000',
    item_count: 1,
    import_id: 'imp-1',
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
    actual_storage_location: 'L-A',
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
    actual_storage_location: 'L-A',
    actual_quantity_total: '1.0000',
    item_count: 1,
    import_id: 'imp-1',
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
      actual_storage_location: 'NEW-LOC',
      import_id: 'imp-new',
      source_file_name: '新仓清单.xlsx',
      delivery_note_nos: ['NEW-DN'],
    }),
    makeObject('new-2', {
      ship_no: 'H-NEW-2',
      pallet_no: 'P-NEW-2',
      actual_storage_location: null,
      import_id: 'imp-new',
      source_file_name: '新仓清单.xlsx',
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
    ['NEW-LOC', '未记录库位'],
  );
  assert.deepEqual(
    context.page.data.locationOptions.map((item) => item.location_text),
    ['NEW-LOC', '未记录库位'],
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
    ['NEW-LOC', '未记录库位'],
  );
  assert.deepEqual(
    context.page.data.locationOptions.map((item) => item.location_text),
    ['NEW-LOC', '未记录库位'],
  );
  assert.deepEqual(
    context.page.data.importOptions.map((item) => item.label),
    ['新仓清单.xlsx'],
  );
});

test('object detail renders all four sections and item source fields with NULL labels', async () => {
  const subject = makeObject('detail/甲 01', {
    ship_no: 'H-DETAIL',
    pallet_no: 'P-DETAIL',
    actual_storage_location: null,
    actual_quantity_total: '10.5000',
    item_count: 2,
    item_names: ['甲法兰', '乙垫片'],
  });
  const payload = makeDetailPayload(subject);
  const context = setupPage(makeBackend({
    objects: [subject],
    details: { [subject.object_id]: payload },
  }));
  await context.page.onShow();
  await context.page.onConfirmSearch({ detail: { value: ' H-DETAIL ' } });
  await context.page.toggleLocation(null);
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
  assert.equal(detail.object.ship_no_text, 'H-DETAIL');
  assert.equal(detail.object.pallet_no_text, 'P-DETAIL');
  assert.equal(detail.object.actual_storage_location_text, '未记录库位');
  assert.equal(detail.object.actual_quantity_total_text, '10.5');
  assert.equal(detail.object.item_count_text, '2 条');
  assert.equal(detail.receipt.received_by_text, '收货员甲');
  assert.equal(detail.receipt.received_at_text, '12-24 08:30');
  assert.equal(detail.receipt.actual_storage_location_text, '未记录库位');
  assert.equal(detail.receipt.note_text, '—');
  assert.equal(detail.source.source_file_name_text, '首份清单.xlsx');
  assert.equal(detail.source.source_sheet_name_text, '交货明细');
  assert.equal(detail.source.imported_by_text, '导入员甲');
  assert.equal(detail.source.imported_at_text, '12-23 16:05');
  assert.equal(detail.items.length, 2);
  const first = detail.items[0];
  assert.equal(first.drawing_no_text, 'DWG-145-甲');
  assert.equal(first.item_name_text, '甲法兰');
  assert.equal(first.unit_text, '件');
  assert.equal(first.actual_quantity_text, '7.5');
  assert.equal(first.delivery_note_no_text, 'DN-145-甲');
  assert.equal(first.po_text, 'PO-145 / 20');
  assert.equal(first.change_order_no_text, 'CO-145');
  assert.equal(first.supplier_text, '供应商甲');
  assert.equal(first.receipt_date_text, '2026-12-24');
  assert.equal(first.remark_text, '轻放\n防潮');
  const second = detail.items[1];
  assert.equal(second.drawing_no_text, '—');
  assert.equal(second.item_name_text, '乙垫片');
  assert.equal(second.unit_text, '—');
  assert.equal(second.actual_quantity_text, '3');
  assert.equal(second.delivery_note_no_text, '—');
  assert.equal(second.po_text, '—');
  assert.equal(second.change_order_no_text, '—');
  assert.equal(second.supplier_text, '—');
  assert.equal(second.receipt_date_text, '—');
  assert.equal(second.remark_text, '—');

  const callsBeforeClose = context.calls.length;
  context.page.closeDetail();
  assert.equal(context.calls.length, callsBeforeClose);
  assert.equal(context.page.data.detailObjectId, '');
  assert.equal(context.page.data.detail, null);
  assert.equal(context.page.data.detailLoading, false);
  assert.equal(context.page.data.detailError, '');
  assert.equal(context.page.data.q, 'H-DETAIL');
  assert.equal(context.page.data.queryInput, 'H-DETAIL');
  assert.equal(context.page.data.locationMissing, true);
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

test('stock template is read-only, has six object points, NULL text and no legacy quantity words', () => {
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
    '船号',
    '托盘号',
    '当前实际库位',
    '物资摘要',
    '物资条数',
    '实收数量合计',
    '对象定位',
    '实收信息',
    '来源信息',
    '实收物资',
    '图号',
    '名称',
    '单位',
    '实收数量',
    '送货单号',
    'PO号 / 行号',
    '改单号',
    '供应商',
    '收货日期',
    '备注',
  ]) {
    assert.ok(template.includes(label), `template includes ${label}`);
  }
  assert.equal((template.match(/class="object-field"/g) || []).length, 6);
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
  ]) {
    assert.equal(template.includes(forbidden), false, `template excludes ${forbidden}`);
  }
  for (const source of [template, pageJs, util]) {
    for (const forbidden of [
      'listed_quantity',
      'inventory_quantity',
      'difference_quantity',
      'outbound_quantity',
    ]) {
      assert.equal(source.includes(forbidden), false, `excludes ${forbidden}`);
    }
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

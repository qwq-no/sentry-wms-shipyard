import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

vi.mock('../api.js', () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
    postForm: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
}));

const warehouseState = vi.hoisted(() => ({ warehouseId: 1 }));
vi.mock('../warehouse.jsx', () => ({
  useWarehouse: () => ({ warehouseId: warehouseState.warehouseId }),
}));

import i18n from '../i18n/index.js';
import { api } from '../api.js';
import ShipyardPrewarehouseLocations from '../pages/ShipyardPrewarehouseLocations.jsx';

const ROUTE = '/shipyard-prewarehouse/locations';
const BASE = '/shipyard/prewarehouse';
const OBJECTS_PATH = `${BASE}/in-stock-objects`;
const LOCATIONS_PATH = `${BASE}/in-stock-locations`;
const PHOTO_PATH = `${BASE}/drawing-counting/label-photos`;
const LOCATION_A = 'A-01 / RACK-1';
const LOCATION_B = 'B-02';
const LOCATION_C = 'C-03';
const IMPORT_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const IMPORT_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const IMPORT_3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OBJECT_DRAWING_ID = 'drawing:11111111-1111-4111-8111-111111111111';
const RECORD_DRAWING_ID = '11111111-1111-4111-8111-111111111111';
const OBJECT_MANUAL_ID = 'drawing:22222222-2222-4222-8222-222222222222';
const RECORD_MANUAL_ID = '22222222-2222-4222-8222-222222222222';
const OBJECT_LEGACY_ID = '33333333-3333-4333-8333-333333333333';
const OBJECT_NOPALLET_ID = 'drawing:44444444-4444-4444-8444-444444444444';
const RECORD_NOPALLET_ID = '44444444-4444-4444-8444-444444444444';
const PHOTO_ID = '66666666-6666-4666-8666-666666666666';
const PHOTO = {
  photo_id: PHOTO_ID,
  file_name: '在库吊牌原图.png',
  content_type: 'image/png',
  file_size: 3104,
  created_at: '2026-12-26T09:05:00',
};

const SOURCE_1 = {
  import_id: IMPORT_1,
  source_file_name: '来源甲.xlsx',
  source_sheet_name: '清单一',
};
const SOURCE_2 = {
  import_id: IMPORT_2,
  source_file_name: '来源乙.xlsx',
  source_sheet_name: '清单二',
};
const SOURCE_OLD = {
  import_id: IMPORT_3,
  source_file_name: '旧来源.xlsx',
  source_sheet_name: '旧交货明细',
};

const OBJECT_DRAWING = {
  source_kind: 'DRAWING_COUNT',
  object_type: 'DRAWING_GROUP',
  object_id: OBJECT_DRAWING_ID,
  group_id: null,
  pool_id: null,
  has_pallet: true,
  ship_no: 'H-156-A',
  pallet_no: null,
  pallet_nos: ['P-156-1', 'P-156-2'],
  drawing_no: 'D-156-A',
  item_name: null,
  specification: null,
  actual_storage_location: LOCATION_A,
  item_count: 3,
  actual_quantity_total: '12.5000',
  item_names: ['钢管甲', '法兰乙'],
  received_at: '2026-12-26T09:00:00',
  received_by: 'receiver1',
  import_ids: [IMPORT_1, IMPORT_2],
  sources: [SOURCE_1, SOURCE_2],
  delivery_note_nos: ['DN-156-1', 'DN-156-2'],
  listed_quantity_total: 'POISON-LISTED',
  difference_quantity_total: 'POISON-DIFF',
  inventory_quantity_total: 'POISON-INVENTORY',
  outbound_quantity_total: 'POISON-OUTBOUND',
};

const OBJECT_MANUAL = {
  source_kind: 'DRAWING_COUNT',
  object_type: 'MANUAL_GROUP',
  object_id: OBJECT_MANUAL_ID,
  group_id: null,
  pool_id: null,
  has_pallet: true,
  ship_no: 'H-156-B',
  pallet_no: 'P-156-M',
  pallet_nos: ['P-156-M'],
  drawing_no: null,
  item_name: '手工物资甲',
  specification: null,
  actual_storage_location: LOCATION_B,
  item_count: 1,
  actual_quantity_total: '4.0000',
  item_names: ['手工物资甲'],
  received_at: '2026-12-26T09:20:00',
  received_by: 'receiver2',
  import_ids: [IMPORT_2],
  sources: [SOURCE_2],
  delivery_note_nos: ['DN-156-B'],
};

const OBJECT_LEGACY = {
  source_kind: 'LEGACY_RECEIPT',
  object_type: 'PALLET_GROUP',
  object_id: OBJECT_LEGACY_ID,
  group_id: OBJECT_LEGACY_ID,
  pool_id: null,
  has_pallet: true,
  ship_no: 'H-144-L',
  pallet_no: 'P-144-L',
  drawing_no: 'D-144-L',
  item_name: null,
  specification: null,
  actual_storage_location: LOCATION_C,
  item_count: 2,
  actual_quantity_total: '5.5000',
  item_names: ['旧钢管', '旧法兰'],
  received_at: '2026-12-24T12:00:00',
  received_by: '收货员旧',
  import_ids: [IMPORT_3],
  sources: [SOURCE_OLD],
  delivery_note_nos: ['DN-144-L'],
  import_id: IMPORT_3,
  source_file_name: '旧来源.xlsx',
  listed_quantity_total: 'POISON-LEGACY-LISTED',
  difference_quantity_total: 'POISON-LEGACY-DIFF',
  inventory_quantity_total: 'POISON-LEGACY-INVENTORY',
  outbound_quantity_total: 'POISON-LEGACY-OUTBOUND',
};

const OBJECT_NOPALLET = {
  source_kind: 'DRAWING_COUNT',
  object_type: 'DRAWING_GROUP',
  object_id: OBJECT_NOPALLET_ID,
  group_id: null,
  pool_id: null,
  has_pallet: false,
  ship_no: 'H-156-N',
  pallet_no: null,
  pallet_nos: [],
  drawing_no: 'D-156-NOPALLET',
  item_name: null,
  specification: null,
  actual_storage_location: null,
  item_count: 1,
  actual_quantity_total: '1.0000',
  item_names: ['无托物资'],
  received_at: '2026-12-26T09:30:00',
  received_by: 'receiver1',
  import_ids: [IMPORT_1],
  sources: [SOURCE_1],
  delivery_note_nos: ['DN-156-1'],
};

function countItem(id, overrides = {}) {
  return {
    source_kind: 'DRAWING_COUNT',
    line_id: id,
    line_kind: 'PALLET_ITEM',
    snapshot_id: `snapshot-${id}`,
    group_id: null,
    pallet_group_id: null,
    item_id: null,
    pool_id: null,
    pool_line_id: null,
    import_id: IMPORT_1,
    source_file_name: '来源甲.xlsx',
    source_sheet_name: '清单一',
    source_row_no: 1,
    pallet_no: 'P-156-1',
    pallet_description: '托盘规格一',
    drawing_no: 'D-156-A',
    item_name: '钢管甲',
    unit: '件',
    listed_quantity: '5.0000',
    delivery_note_no: 'DN-156-1',
    actual_quantity: 'POISON-ITEM-ACTUAL',
    ...overrides,
  };
}

const DETAIL_DRAWING = {
  object: OBJECT_DRAWING,
  items: [
    countItem('aaaaaaaa-0000-4000-8000-000000000001'),
    countItem('aaaaaaaa-0000-4000-8000-000000000002', {
      line_kind: 'POOL_LINE',
      pool_line_id: 'pool-line-2',
      import_id: IMPORT_2,
      source_file_name: '来源乙.xlsx',
      source_sheet_name: '清单二',
      source_row_no: 2,
      pallet_no: null,
      pallet_description: '无托盘规格',
      item_name: '法兰乙',
      unit: '套',
      listed_quantity: '7.5000',
      delivery_note_no: 'DN-156-2',
    }),
  ],
  receipt: null,
  registration: {
    record_id: RECORD_DRAWING_ID,
    actual_quantity: '12.5000',
    actual_storage_location: LOCATION_A,
    recorded_by: 'receiver1',
    recorded_at: '2026-12-26T09:00:00',
    label_photos: [PHOTO],
  },
  sources: [SOURCE_1, SOURCE_2],
};

const DETAIL_MANUAL = {
  object: OBJECT_MANUAL,
  items: [
    countItem('bbbbbbbb-0000-4000-8000-000000000001', {
      import_id: IMPORT_2,
      source_file_name: '来源乙.xlsx',
      source_sheet_name: '清单二',
      pallet_no: 'P-156-M',
      pallet_description: '手工托盘',
      drawing_no: '/',
      item_name: '手工物资甲',
      unit: '件',
      listed_quantity: '4.0000',
      delivery_note_no: 'DN-156-B',
    }),
  ],
  receipt: null,
  registration: {
    record_id: RECORD_MANUAL_ID,
    actual_quantity: '4.0000',
    actual_storage_location: LOCATION_B,
    recorded_by: 'receiver2',
    recorded_at: '2026-12-26T09:20:00',
    label_photos: [],
  },
  sources: [SOURCE_2],
};

const DETAIL_NOPALLET = {
  object: OBJECT_NOPALLET,
  items: [
    countItem('cccccccc-0000-4000-8000-000000000001', {
      line_kind: 'POOL_LINE',
      pool_line_id: 'pool-line-n',
      import_id: IMPORT_1,
      source_file_name: '来源甲.xlsx',
      source_sheet_name: '清单一',
      pallet_no: null,
      pallet_description: '无托盘规格',
      drawing_no: 'D-156-NOPALLET',
      item_name: '无托物资',
      listed_quantity: '1.0000',
      delivery_note_no: 'DN-156-1',
      actual_quantity: 'POISON-NOPALLET-ACTUAL',
    }),
  ],
  receipt: null,
  registration: {
    record_id: RECORD_NOPALLET_ID,
    actual_quantity: '1.0000',
    actual_storage_location: null,
    recorded_by: 'receiver1',
    recorded_at: '2026-12-26T09:30:00',
    label_photos: [],
  },
  sources: [SOURCE_1],
};

const LEGACY_ITEM_1 = {
  line_id: 'dddddddd-0000-4000-8000-000000000001',
  line_kind: 'PALLET_ITEM',
  source_kind: 'LEGACY_RECEIPT',
  group_id: OBJECT_LEGACY_ID,
  item_id: 'legacy-item-1',
  pool_id: null,
  pool_line_id: null,
  import_id: IMPORT_3,
  source_file_name: '旧来源.xlsx',
  source_sheet_name: '旧交货明细',
  source_row_no: 2,
  drawing_no: 'D-144-L1',
  item_name: '旧钢管',
  unit: '件',
  actual_quantity: '3.5000',
  delivery_note_no: 'DN-144-L1',
  po_no: 'PO-144-1',
  po_line_no: '10',
  change_order_no: 'CO-144-1',
  supplier: '旧供应商甲',
  receipt_date: '2026-12-23',
  remark: '旧备注甲',
  specification: '旧规格甲',
};

const DETAIL_LEGACY = {
  object: OBJECT_LEGACY,
  receipt: {
    receipt_id: 'eeeeeeee-1111-4111-8111-111111111111',
    group_id: OBJECT_LEGACY_ID,
    warehouse_id: 1,
    received_by: '收货员旧',
    received_at: '2026-12-24T12:00:00',
    note: '已验收旧实收',
    actual_storage_location: LOCATION_C,
  },
  source: {
    import_id: IMPORT_3,
    source_file_name: '旧来源.xlsx',
    source_sheet_name: '旧交货明细',
    imported_by: '导入员旧',
    imported_at: '2026-12-24T09:30:00',
  },
  registration: null,
  items: [
    LEGACY_ITEM_1,
    {
      ...LEGACY_ITEM_1,
      line_id: 'dddddddd-0000-4000-8000-000000000002',
      item_id: 'legacy-item-2',
      source_row_no: 3,
      drawing_no: 'D-144-L2',
      item_name: '旧法兰',
      unit: '套',
      actual_quantity: '2.0000',
      delivery_note_no: 'DN-144-L2',
      po_no: 'PO-144-2',
      po_line_no: '20',
      change_order_no: null,
      supplier: '旧供应商乙',
      receipt_date: '2026-12-22',
      remark: '',
    },
  ],
  sources: [SOURCE_OLD],
};

let server;
let getCalls;
let originalCreateObjectURL;
let originalRevokeObjectURL;

function okJson(data, status = 200) {
  return Promise.resolve({ ok: true, status, json: () => Promise.resolve(data) });
}

function errorJson(data, status = 500) {
  return Promise.resolve({ ok: false, status, json: () => Promise.resolve(data) });
}

function okBlob(blob) {
  return Promise.resolve({ ok: true, status: 200, blob: () => Promise.resolve(blob) });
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

function urlParts(path) {
  return new URL(path, 'http://localhost');
}

function queryParams(path) {
  return urlParts(path).searchParams;
}

function objectsForWarehouse(warehouseId) {
  if (server.objectsByWarehouse && Object.hasOwn(server.objectsByWarehouse, warehouseId)) {
    return server.objectsByWarehouse[warehouseId];
  }
  return String(warehouseId) === '1' ? server.objects : [];
}

function objectImportIds(object) {
  const ids = new Set(Array.isArray(object.import_ids) ? object.import_ids : []);
  if (object.import_id) ids.add(object.import_id);
  return ids;
}

function matchesFilters(object, url, ignoreLocation = false) {
  const params = url.searchParams;
  if (!ignoreLocation) {
    const locations = params.getAll('actual_storage_location');
    const missing = params.get('location_missing') === 'true';
    if (locations.length > 0 || missing) {
      const locationMatch = locations.includes(object.actual_storage_location);
      const missingMatch = missing && object.actual_storage_location === null;
      if (!locationMatch && !missingMatch) return false;
    }
  }
  const importIds = params.getAll('import_id');
  if (importIds.length > 0) {
    const ids = objectImportIds(object);
    if (!importIds.some((id) => ids.has(id))) return false;
  }
  const notes = params.getAll('delivery_note_no');
  if (notes.length > 0) {
    const objectNotes = Array.isArray(object.delivery_note_nos)
      ? object.delivery_note_nos
      : [];
    if (!notes.some((note) => objectNotes.includes(note))) return false;
  }
  const hasPallet = params.get('has_pallet');
  if (hasPallet === 'true' && object.has_pallet !== true) return false;
  if (hasPallet === 'false' && object.has_pallet !== false) return false;
  const q = (params.get('q') || '').trim().toLowerCase();
  if (q) {
    const haystack = [
      object.ship_no,
      object.pallet_no,
      ...(Array.isArray(object.pallet_nos) ? object.pallet_nos : []),
      object.drawing_no,
      object.item_name,
      ...(Array.isArray(object.item_names) ? object.item_names : []),
      ...(Array.isArray(object.sources) ? object.sources.map((source) => source.source_file_name) : []),
    ];
    if (!haystack.some((value) => String(value || '').toLowerCase().includes(q))) return false;
  }
  return true;
}

function summaryFor(objects) {
  const groups = new Map();
  for (const object of objects) {
    const key = object.actual_storage_location;
    const current = groups.get(key) || {
      actual_storage_location: key,
      object_count: 0,
      item_count: 0,
      totalUnits: 0n,
    };
    current.object_count += 1;
    current.item_count += Number(object.item_count || 0);
    const [whole, fraction = ''] = String(object.actual_quantity_total || '0').split('.');
    current.totalUnits += BigInt(whole) * 10000n + BigInt(fraction.padEnd(4, '0').slice(0, 4));
    groups.set(key, current);
  }
  return Array.from(groups.values())
    .sort((left, right) => {
      if (left.actual_storage_location === null) return 1;
      if (right.actual_storage_location === null) return -1;
      return left.actual_storage_location.localeCompare(right.actual_storage_location);
    })
    .map((row) => ({
      actual_storage_location: row.actual_storage_location,
      object_count: row.object_count,
      item_count: row.item_count,
      actual_quantity_total: `${row.totalUnits / 10000n}.${String(row.totalUnits % 10000n).padStart(4, '0')}`,
    }));
}

function takeFailure(name) {
  const remaining = server.failures[name] || 0;
  if (remaining <= 0) return false;
  server.failures[name] = remaining - 1;
  return true;
}

function handleGet(path, options) {
  const url = urlParts(path);
  if (server.override) {
    const result = server.override(path, url, options);
    if (result !== undefined && result !== null) return result;
  }
  if (url.pathname.startsWith(`${PHOTO_PATH}/`)) {
    const photoId = decodeURIComponent(url.pathname.slice(PHOTO_PATH.length + 1));
    if (server.photoHandler) return server.photoHandler(photoId, options);
    if (photoId !== PHOTO_ID) return errorJson({ error: 'not_found' }, 404);
    return okBlob(new Blob(['in-stock-photo-bytes'], { type: 'image/png' }));
  }
  if (url.pathname === OBJECTS_PATH) {
    const warehouseId = url.searchParams.get('warehouse_id') || '';
    const limit = Number(url.searchParams.get('limit') || '0');
    const offset = Number(url.searchParams.get('offset') || '0');
    if (limit === 200) {
      if (takeFailure('imports')) return errorJson({ error: 'temporary_failure' });
      const all = objectsForWarehouse(warehouseId);
      return okJson({
        warehouse_id: Number(warehouseId),
        objects: all.slice(offset, offset + limit),
        total: all.length,
        limit,
        offset,
      });
    }
    if (takeFailure('list')) return errorJson({ error: 'temporary_failure' });
    const all = objectsForWarehouse(warehouseId).filter((object) => matchesFilters(object, url));
    return okJson({
      warehouse_id: Number(warehouseId),
      objects: all.slice(offset, offset + limit),
      total: all.length,
      limit,
      offset,
    });
  }
  if (url.pathname === LOCATIONS_PATH) {
    const warehouseId = url.searchParams.get('warehouse_id') || '';
    if (takeFailure('locations')) return errorJson({ error: 'temporary_failure' });
    const objects = objectsForWarehouse(warehouseId)
      .filter((object) => matchesFilters(object, url, true));
    const locations = summaryFor(objects);
    return okJson({
      warehouse_id: Number(warehouseId),
      locations,
      total: locations.length,
    });
  }
  if (url.pathname.startsWith(`${OBJECTS_PATH}/`)) {
    const objectId = decodeURIComponent(url.pathname.slice(OBJECTS_PATH.length + 1));
    if ((server.detailFailures[objectId] || 0) > 0) {
      server.detailFailures[objectId] -= 1;
      return errorJson({ error: 'temporary_failure' });
    }
    const detail = server.details[objectId];
    if (!detail) return errorJson({ error: 'prewarehouse_object_not_found' }, 404);
    return okJson(detail);
  }
  throw new Error(`Unexpected api.get call: ${path}`);
}

function resetServer() {
  server = {
    objects: [OBJECT_DRAWING, OBJECT_MANUAL, OBJECT_LEGACY, OBJECT_NOPALLET],
    objectsByWarehouse: null,
    details: {
      [OBJECT_DRAWING_ID]: DETAIL_DRAWING,
      [OBJECT_MANUAL_ID]: DETAIL_MANUAL,
      [OBJECT_LEGACY_ID]: DETAIL_LEGACY,
      [OBJECT_NOPALLET_ID]: DETAIL_NOPALLET,
    },
    failures: {},
    detailFailures: {},
    override: null,
    photoHandler: null,
  };
  getCalls = [];
  api.get.mockImplementation((path, options) => {
    getCalls.push({ path, options });
    return handleGet(path, options);
  });
}

function routerTree(initialEntry = ROUTE) {
  return (
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route path={ROUTE} element={<ShipyardPrewarehouseLocations />} />
        <Route path="/shipyard-prewarehouse" element={<h1>前置仓到货</h1>} />
      </Routes>
    </MemoryRouter>
  );
}

function callsFor(pathname) {
  return getCalls.filter(({ path }) => urlParts(path).pathname === pathname);
}

function listCalls() {
  return callsFor(OBJECTS_PATH).filter(({ path }) => queryParams(path).get('limit') === '50');
}

function facetCalls() {
  return callsFor(OBJECTS_PATH).filter(({ path }) => queryParams(path).get('limit') === '200');
}

async function waitForInitialLoad() {
  await screen.findByTestId('prewarehouse-location-grid');
  await waitFor(() => {
    expect(screen.queryByText('正在加载库位情况…')).toBeNull();
    expect(screen.queryByText('正在加载库位选项…')).toBeNull();
    expect(screen.queryByText('正在加载来源清单…')).toBeNull();
    expect(screen.queryByText('正在加载在库对象…')).toBeNull();
  });
}

function rowFor(text) {
  return screen.getAllByText(text)
    .map((node) => node.closest('tr'))
    .find(Boolean);
}

function detailField(root, label) {
  return within(root).getAllByText(label)[0].closest('.prewarehouse-detail-field');
}

function locationCard(value) {
  return screen.getAllByTestId('prewarehouse-location-card')
    .find((node) => node.textContent.includes(value));
}

beforeEach(async () => {
  vi.clearAllMocks();
  warehouseState.warehouseId = 1;
  resetServer();
  originalCreateObjectURL = URL.createObjectURL;
  originalRevokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = vi.fn(() => 'blob:instock-photo-original');
  URL.revokeObjectURL = vi.fn();
  await i18n.changeLanguage('zh-CN');
});

afterEach(() => {
  cleanup();
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
});

test('F156 首屏读取 B153 四个视图：图号组、无图号组与遗留托盘组均显示新字段和多托盘', async () => {
  render(routerTree());
  await waitForInitialLoad();

  expect(screen.getByRole('heading', { name: '在库状态' })).toBeInTheDocument();
  expect(getCalls.map(({ path }) => path)).toEqual([
    `${OBJECTS_PATH}?warehouse_id=1&limit=50&offset=0`,
    `${LOCATIONS_PATH}?warehouse_id=1`,
    `${LOCATIONS_PATH}?warehouse_id=1`,
    `${OBJECTS_PATH}?warehouse_id=1&limit=200&offset=0`,
  ]);
  expect(getCalls.some(({ path }) => path.includes('storage-locations'))).toBe(false);
  expect(getCalls.some(({ path }) => path.includes('/pallet-groups'))).toBe(false);

  const cards = screen.getAllByTestId('prewarehouse-location-card');
  expect(cards).toHaveLength(4);
  const cardA = locationCard(LOCATION_A);
  expect(cardA).toHaveTextContent('1 个对象 · 3 条来源行');
  expect(cardA).toHaveTextContent('实收数量合计 12.5');
  expect(locationCard(LOCATION_B)).toHaveTextContent('1 个对象 · 1 条来源行');
  expect(locationCard(LOCATION_C)).toHaveTextContent('实收数量合计 5.5');
  expect(locationCard('未记录库位')).toHaveTextContent('实收数量合计 1');
  expect(screen.getByTestId('prewarehouse-location-grid')).not.toHaveTextContent(/容量|占用率|%/);

  expect(screen.getAllByRole('columnheader').map((node) => node.textContent)).toEqual([
    '工程号（船号）',
    '图号 / 物资名称',
    '托盘号（多托全部显示）',
    '当前实际库位',
    '物资摘要',
    '来源行数',
    '实收数量合计',
  ]);
  const drawingRow = rowFor('H-156-A');
  expect(drawingRow).toHaveTextContent('D-156-A');
  expect(drawingRow).toHaveTextContent('P-156-1、P-156-2');
  expect(drawingRow).toHaveTextContent(LOCATION_A);
  expect(drawingRow).toHaveTextContent('钢管甲、法兰乙');
  expect(drawingRow).toHaveTextContent('3');
  expect(drawingRow).toHaveTextContent('12.5');
  expect(within(drawingRow).getByRole('button', { name: '查看详情' })).toBeInTheDocument();

  const manualRow = rowFor('H-156-B');
  expect(manualRow).toHaveTextContent('手工物资甲');
  expect(manualRow).toHaveTextContent('P-156-M');
  expect(manualRow).toHaveTextContent('4');
  const legacyRow = rowFor('H-144-L');
  expect(legacyRow).toHaveTextContent('D-144-L');
  expect(legacyRow).toHaveTextContent('P-144-L');
  expect(legacyRow).toHaveTextContent('5.5');
  const noPalletRow = rowFor('H-156-N');
  expect(noPalletRow).toHaveTextContent('D-156-NOPALLET');
  expect(noPalletRow).toHaveTextContent('无托盘号');
  expect(noPalletRow).toHaveTextContent('未记录库位');
  expect(noPalletRow).toHaveTextContent('1');
  expect(screen.getAllByRole('button', { name: '查看详情' })).toHaveLength(4);
  const pageText = screen.getByTestId('prewarehouse-locations-page').textContent;
  expect(pageText).not.toMatch(/POISON|undefined|null|NaN/);
  expect(pageText).not.toMatch(/应收|差异|库存数量|库存合计|累计出库/);
  expect(api.post).not.toHaveBeenCalled();
});

test('F156 来源清单选项来自 sources/import_ids：多来源对象不漏项，按第二来源筛选命中', async () => {
  render(routerTree());
  await waitForInitialLoad();

  const optionLabels = screen.getAllByTestId('prewarehouse-import-option')
    .map((node) => node.textContent.replace(' ✓', ''));
  expect(optionLabels).toEqual(['来源甲.xlsx', '来源乙.xlsx', '旧来源.xlsx']);
  expect(screen.getAllByTestId('prewarehouse-import-option')).toHaveLength(3);
  expect(facetCalls()).toHaveLength(1);

  const second = screen.getAllByTestId('prewarehouse-import-option')
    .find((node) => node.textContent.includes('来源乙.xlsx'));
  fireEvent.click(second);
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).getAll('import_id')).toEqual([IMPORT_2]));
  await waitFor(() => expect(screen.queryByText('H-144-L')).toBeNull());
  expect(rowFor('H-156-A')).toBeInTheDocument();
  expect(rowFor('H-156-B')).toBeInTheDocument();
  expect(screen.queryByText('H-156-N')).toBeNull();
  expect(second).toHaveAttribute('aria-pressed', 'true');
  expect(second).toHaveTextContent('✓');
  const filteredSummary = callsFor(LOCATIONS_PATH).at(-1);
  expect(queryParams(filteredSummary.path).getAll('import_id')).toEqual([IMPORT_2]);
  expect(queryParams(filteredSummary.path).has('actual_storage_location')).toBe(false);
});

test('F156 库位卡多选和取消只改列表参数：保留 URL 重复参数，不重取库位汇总', async () => {
  render(routerTree());
  await waitForInitialLoad();
  getCalls.length = 0;

  const cardA = locationCard(LOCATION_A);
  fireEvent.click(cardA);
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).getAll('actual_storage_location'))
    .toEqual([LOCATION_A]));
  await waitFor(() => expect(screen.getByText('H-156-A')).toBeInTheDocument());
  expect(screen.queryByText('H-156-B')).toBeNull();
  expect(cardA).toHaveAttribute('aria-pressed', 'true');
  expect(within(cardA).getByText('✓ 已选')).toBeInTheDocument();
  expect(callsFor(LOCATIONS_PATH)).toHaveLength(0);

  fireEvent.click(locationCard(LOCATION_B));
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).getAll('actual_storage_location'))
    .toEqual([LOCATION_A, LOCATION_B]));
  await waitFor(() => expect(screen.getByText('H-156-B')).toBeInTheDocument());
  expect(screen.getByText('H-156-A')).toBeInTheDocument();
  expect(screen.queryByText('H-144-L')).toBeNull();
  expect(queryParams(listCalls().at(-1).path).get('location_missing')).toBeNull();

  fireEvent.click(locationCard(LOCATION_A));
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).getAll('actual_storage_location'))
    .toEqual([LOCATION_B]));
  await waitFor(() => expect(screen.queryByText('H-156-A')).toBeNull());
  expect(screen.getByText('H-156-B')).toBeInTheDocument();
  expect(callsFor(LOCATIONS_PATH)).toHaveLength(0);

  fireEvent.click(locationCard(LOCATION_B));
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).getAll('actual_storage_location')).toEqual([]));
  await waitFor(() => expect(screen.getByText('H-156-A')).toBeInTheDocument());
  expect(screen.getByText('H-144-L')).toBeInTheDocument();
  expect(callsFor(LOCATIONS_PATH)).toHaveLength(0);
});

test('F156 has_pallet=false 保留无托盘图号组，关键词/送货单同步 URL，清除筛选回 offset 0', async () => {
  render(routerTree());
  await waitForInitialLoad();

  fireEvent.change(screen.getByLabelText('是否有托盘'), { target: { value: 'false' } });
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).get('has_pallet')).toBe('false'));
  await waitFor(() => expect(screen.queryByText('H-156-A')).toBeNull());
  expect(rowFor('H-156-N')).toHaveTextContent('无托盘号');
  expect(rowFor('H-156-N')).toHaveTextContent('D-156-NOPALLET');
  const summaryAfterHasPallet = callsFor(LOCATIONS_PATH).at(-1);
  expect(queryParams(summaryAfterHasPallet.path).get('has_pallet')).toBe('false');
  expect(queryParams(summaryAfterHasPallet.path).has('actual_storage_location')).toBe(false);

  fireEvent.change(screen.getByLabelText('是否有托盘'), { target: { value: '' } });
  await waitFor(() => expect(screen.getByText('H-156-A')).toBeInTheDocument());
  const keyword = screen.getByLabelText('关键词');
  fireEvent.change(keyword, { target: { value: '  D-156-A  ' } });
  fireEvent.click(screen.getByRole('button', { name: '筛选', exact: true }));
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).get('q')).toBe('D-156-A'));
  await waitFor(() => expect(screen.queryByText('H-156-B')).toBeNull());
  expect(rowFor('H-156-A')).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText('精确送货单号'), { target: { value: ' DN-156-1 ' } });
  fireEvent.click(screen.getByRole('button', { name: '添加送货单' }));
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).getAll('delivery_note_no'))
    .toEqual(['DN-156-1']));
  expect(queryParams(listCalls().at(-1).path).get('q')).toBe('D-156-A');
  expect(screen.getByRole('button', { name: '移除送货单 DN-156-1' })).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: '清除全部筛选' }));
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).has('q')).toBe(false));
  const cleared = queryParams(listCalls().at(-1).path);
  expect(cleared.has('has_pallet')).toBe(false);
  expect(cleared.getAll('delivery_note_no')).toEqual([]);
  expect(cleared.get('offset')).toBe('0');
  expect(screen.getByText('H-144-L')).toBeInTheDocument();
});

test('F156 URL 恢复多值筛选并忽略非法布尔/UUID；汇总请求不带实际库位维度', async () => {
  const params = new URLSearchParams();
  params.set('q', '  D-156  ');
  params.append('actual_storage_location', LOCATION_A);
  params.append('delivery_note_no', ' DN-156-1 ');
  params.set('import_id', IMPORT_1.toUpperCase());
  params.set('has_pallet', 'true');
  render(routerTree(`${ROUTE}?${params.toString()}`));
  await waitForInitialLoad();

  const restored = queryParams(listCalls().at(-1).path);
  expect(restored.get('q')).toBe('D-156');
  expect(restored.getAll('actual_storage_location')).toEqual([LOCATION_A]);
  expect(restored.getAll('delivery_note_no')).toEqual(['DN-156-1']);
  expect(restored.getAll('import_id')).toEqual([IMPORT_1]);
  expect(restored.get('has_pallet')).toBe('true');
  expect(restored.get('offset')).toBe('0');
  expect(restored.get('limit')).toBe('50');
  const filteredSummary = callsFor(LOCATIONS_PATH)
    .filter(({ path }) => queryParams(path).has('q'))
    .at(-1);
  const summaryParams = queryParams(filteredSummary.path);
  expect(summaryParams.get('q')).toBe('D-156');
  expect(summaryParams.getAll('delivery_note_no')).toEqual(['DN-156-1']);
  expect(summaryParams.getAll('import_id')).toEqual([IMPORT_1]);
  expect(summaryParams.get('has_pallet')).toBe('true');
  expect(summaryParams.has('actual_storage_location')).toBe(false);
  expect(summaryParams.has('location_missing')).toBe(false);
  expect(screen.getByLabelText('是否有托盘')).toHaveValue('true');

  cleanup();
  render(routerTree(`${ROUTE}?has_pallet=yes&location_missing=TRUE&import_id=not-a-uuid&offset=abc`));
  await waitForInitialLoad();
  const invalid = queryParams(listCalls().at(-1).path);
  expect(invalid.has('has_pallet')).toBe(false);
  expect(invalid.has('location_missing')).toBe(false);
  expect(invalid.getAll('import_id')).toEqual([]);
  expect(invalid.get('offset')).toBe('0');
  expect(screen.getByLabelText('是否有托盘')).toHaveValue('');
});

test('F156 分页每页 50、翻页保留筛选；筛选变化与刷新后退回 offset 0', async () => {
  const many = Array.from({ length: 53 }, (_, index) => ({
    ...OBJECT_LEGACY,
    object_id: `page-object-${String(index).padStart(3, '0')}`,
    group_id: `page-group-${index}`,
    ship_no: `H-PAGE-${String(index).padStart(3, '0')}`,
    pallet_no: `P-PAGE-${String(index).padStart(3, '0')}`,
    drawing_no: `D-PAGE-${String(index).padStart(3, '0')}`,
    import_id: IMPORT_3,
  }));
  server.objects = many;
  render(routerTree());
  await waitForInitialLoad();

  expect(screen.getAllByRole('button', { name: '查看详情' })).toHaveLength(50);
  const firstList = queryParams(listCalls().at(-1).path);
  expect(firstList.get('offset')).toBe('0');
  expect(screen.getByText('H-PAGE-000')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).get('offset')).toBe('50'));
  await waitFor(() => expect(screen.getByText('H-PAGE-052')).toBeInTheDocument());
  expect(screen.getAllByRole('button', { name: '查看详情' })).toHaveLength(3);

  fireEvent.click(screen.getByRole('button', { name: '刷新', exact: true }));
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).get('offset')).toBe('0'));
  await waitFor(() => expect(screen.getByText('H-PAGE-000')).toBeInTheDocument());
  fireEvent.change(screen.getByLabelText('关键词'), { target: { value: 'D-PAGE-052' } });
  fireEvent.click(screen.getByRole('button', { name: '筛选', exact: true }));
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).get('q')).toBe('D-PAGE-052'));
  expect(queryParams(listCalls().at(-1).path).get('offset')).toBe('0');
  await waitFor(() => expect(screen.getByText('H-PAGE-052')).toBeInTheDocument());
  expect(screen.queryByText('H-PAGE-000')).toBeNull();
});

test('F156 列表加载失败显示重试且不阻断库位汇总，重试恢复列表', async () => {
  server.failures.list = 1;
  render(routerTree());
  await screen.findByText('在库对象加载失败 → 请点击「重试」再试。');
  const listNotice = screen.getByText('在库对象加载失败 → 请点击「重试」再试。').closest('.shipyard-notice');
  expect(within(listNotice).getByRole('button', { name: '重试' })).toBeInTheDocument();
  await waitFor(() => expect(screen.getByTestId('prewarehouse-location-grid')).toBeInTheDocument());
  expect(screen.queryByText('H-156-A')).toBeNull();
  expect(screen.getAllByTestId('prewarehouse-location-card')).toHaveLength(4);

  fireEvent.click(within(listNotice).getByRole('button', { name: '重试' }));
  await waitFor(() => expect(screen.getByText('H-156-A')).toBeInTheDocument());
  expect(screen.queryByText('在库对象加载失败 → 请点击「重试」再试。')).toBeNull();
  expect(screen.getAllByTestId('prewarehouse-location-card')).toHaveLength(4);
});

test('F156 库位情况加载失败不阻断列表，汇总弹窗重试独立恢复且 rows 不变', async () => {
  server.failures.locations = 1;
  render(routerTree());
  await screen.findByText('H-156-A');
  await waitFor(() => expect(screen.queryAllByRole('alert')
    .some((node) => node.textContent.includes('库位情况加载失败'))).toBe(true));
  expect(screen.queryByTestId('prewarehouse-location-grid')).toBeNull();
  const summaryNotice = screen.queryAllByRole('alert')
    .find((node) => node.textContent.includes('库位情况加载失败'));
  fireEvent.click(within(summaryNotice).getByRole('button', { name: '重试' }));
  await waitFor(() => expect(screen.getByTestId('prewarehouse-location-grid')).toBeInTheDocument());
  expect(screen.getAllByTestId('prewarehouse-location-card')).toHaveLength(4);
  expect(screen.getByText('H-156-A')).toBeInTheDocument();
  expect(screen.queryByText('库位情况加载失败 → 请点击「重试」再试。')).toBeNull();
});

test('F156 图号组详情显示组级登记、多来源快照和吊牌入口，来源行不展示逐行 actual', async () => {
  render(routerTree());
  await waitForInitialLoad();
  fireEvent.click(within(rowFor('H-156-A')).getByRole('button', { name: '查看详情' }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('清点登记信息');

  expect(within(dialog).getByRole('heading', { name: '在库对象详情' })).toBeInTheDocument();
  expect(detailField(dialog, '对象类型')).toHaveTextContent('图号组');
  expect(detailField(dialog, '图号')).toHaveTextContent('D-156-A');
  expect(detailField(dialog, '托盘号')).toHaveTextContent('P-156-1、P-156-2');
  expect(detailField(dialog, '是否有托盘')).toHaveTextContent('有托盘');
  expect(detailField(dialog, '送货单号')).toHaveTextContent('DN-156-1、DN-156-2');
  expect(detailField(dialog, '物资摘要')).toHaveTextContent('钢管甲、法兰乙');
  expect(detailField(dialog, '来源行数')).toHaveTextContent('3');
  expect(detailField(dialog, '实收数量合计')).toHaveTextContent('12.5');
  expect(within(dialog).getByText('清点登记信息')).toBeInTheDocument();
  expect(detailField(dialog, '实收总数')).toHaveTextContent('12.5');
  expect(detailField(dialog, '当前实际库位')).toHaveTextContent(LOCATION_A);
  expect(detailField(dialog, '登记人')).toHaveTextContent('receiver1');
  expect(detailField(dialog, '登记时间')).toHaveTextContent('2026-12-26 09:00');
  expect(within(dialog).getByRole('button', { name: '查看吊牌原图 在库吊牌原图.png' }))
    .toBeInTheDocument();

  expect(document.querySelector('[data-testid="prewarehouse-instock-source-list"]').textContent)
    .toMatch(/来源甲\.xlsx.*清单一.*来源乙\.xlsx.*清单二/);

  const table = within(dialog).getByTestId('prewarehouse-instock-count-items-table');
  expect(within(table).getAllByRole('columnheader').map((node) => node.textContent)).toEqual([
    '图号', '物资名称', '托盘号', '托盘描述', '单位', '清单数量', '送货单号', '来源',
  ]);
  expect(within(table).getAllByRole('row')).toHaveLength(3);
  expect(table).toHaveTextContent('D-156-A');
  expect(table).toHaveTextContent('钢管甲');
  expect(table).toHaveTextContent('5');
  expect(table).toHaveTextContent('法兰乙');
  expect(table).toHaveTextContent('7.5');
  expect(table).toHaveTextContent('来源乙.xlsx / 清单二 / 第 2 行');
  expect(within(table).queryByText('实收数量')).toBeNull();
  expect(table).not.toHaveTextContent('POISON-ITEM-ACTUAL');
  expect(dialog).not.toHaveTextContent('POISON');
  expect(dialog).not.toHaveTextContent(/二维码|解析/);
  expect(api.post).not.toHaveBeenCalled();
});

test('F156 无图号组详情显示 item_name、无托盘号与无吊牌照片，仍不显示逐行 actual', async () => {
  render(routerTree());
  await waitForInitialLoad();
  fireEvent.click(within(rowFor('H-156-N')).getByRole('button', { name: '查看详情' }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('清点登记信息');
  expect(detailField(dialog, '对象类型')).toHaveTextContent('图号组');
  expect(detailField(dialog, '托盘号')).toHaveTextContent('无托盘号');
  expect(detailField(dialog, '是否有托盘')).toHaveTextContent('无托盘');
  expect(detailField(dialog, '当前实际库位')).toHaveTextContent('未记录库位');
  expect(within(dialog).getByTestId('prewarehouse-label-photos-empty')).toHaveTextContent('无吊牌照片');
  const table = within(dialog).getByTestId('prewarehouse-instock-count-items-table');
  expect(table).toHaveTextContent('D-156-NOPALLET');
  expect(table).not.toHaveTextContent('POISON-NOPALLET-ACTUAL');
  expect(within(table).queryByText('实收数量')).toBeNull();
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭', exact: true }));

  fireEvent.click(within(rowFor('H-156-B')).getByRole('button', { name: '查看详情' }));
  await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('无图号物资'));
  const manualDialog = screen.getByRole('dialog');
  expect(detailField(manualDialog, '对象类型')).toHaveTextContent('无图号物资');
  expect(detailField(manualDialog, '物资名称')).toHaveTextContent('手工物资甲');
  expect(detailField(manualDialog, '物资摘要')).toHaveTextContent('手工物资甲');
  expect(detailField(manualDialog, '托盘号')).toHaveTextContent('P-156-M');
  expect(detailField(manualDialog, '实收总数')).toHaveTextContent('4');
  expect(detailField(manualDialog, '登记人')).toHaveTextContent('receiver2');
  expect(within(manualDialog).getByTestId('prewarehouse-label-photos-empty')).toHaveTextContent('无吊牌照片');
  expect(within(manualDialog).getByTestId('prewarehouse-instock-count-items-table'))
    .toHaveTextContent('4');
});

test('F156 遗留 LEGACY_RECEIPT 仍显示旧实收信息、source 和逐行 actual，不消费新 registration', async () => {
  render(routerTree());
  await waitForInitialLoad();
  fireEvent.click(within(rowFor('H-144-L')).getByRole('button', { name: '查看详情' }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('实收信息');
  expect(detailField(dialog, '对象类型')).toHaveTextContent('托盘组');
  expect(detailField(dialog, '托盘号')).toHaveTextContent('P-144-L');
  expect(within(dialog).getByText('实收信息')).toBeInTheDocument();
  expect(detailField(dialog, '实收人')).toHaveTextContent('收货员旧');
  expect(detailField(dialog, '实收时间')).toHaveTextContent('2026-12-24 12:00');
  expect(detailField(dialog, '备注')).toHaveTextContent('已验收旧实收');
  expect(detailField(dialog, '导入人')).toHaveTextContent('导入员旧');
  expect(detailField(dialog, '导入时间')).toHaveTextContent('2026-12-24 09:30');
  expect(detailField(dialog, '来源文件')).toHaveTextContent('旧来源.xlsx');
  expect(within(dialog).queryByText('清点登记信息')).toBeNull();
  expect(within(dialog).queryByTestId('prewarehouse-label-photos')).toBeNull();
  expect(within(dialog).queryByTestId('prewarehouse-instock-count-items-table')).toBeNull();
  const table = within(dialog).getByTestId('prewarehouse-instock-items-table');
  expect(within(table).getAllByRole('columnheader').map((node) => node.textContent)).toEqual([
    '图号', '物资名称', '单位', '实收数量', '送货单号', 'PO号 / PO行号',
    '改单号', '供应商', '收货日期', '备注',
  ]);
  expect(table).toHaveTextContent('旧钢管');
  expect(table).toHaveTextContent('3.5');
  expect(table).toHaveTextContent('旧法兰');
  expect(table).toHaveTextContent('2');
  expect(table).toHaveTextContent('PO-144-1 / 10');
  expect(table).toHaveTextContent('旧供应商乙');
  expect(table).toHaveTextContent('旧备注甲');
  expect(dialog).not.toHaveTextContent('POISON');
});

test('F156 在库详情通过带登录态 API 取吊牌原图，Blob URL 显示后关闭 revoke，不公开图片地址', async () => {
  render(routerTree());
  await waitForInitialLoad();
  fireEvent.click(within(rowFor('H-156-A')).getByRole('button', { name: '查看详情' }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('清点登记信息');
  fireEvent.click(within(dialog).getByRole('button', { name: '查看吊牌原图 在库吊牌原图.png' }));
  const photoHeading = await screen.findByRole('heading', { name: '吊牌原图 · 在库吊牌原图.png' });
  const photoDialog = photoHeading.closest('.modal');
  await act(async () => {
    for (let index = 0; index < 10; index += 1) await Promise.resolve();
  });
  await waitFor(() => expect(within(photoDialog).getByRole('img', { name: '吊牌原图 在库吊牌原图.png' }))
    .toHaveAttribute('src', 'blob:instock-photo-original'));
  const photoCalls = getCalls.filter(({ path }) => urlParts(path).pathname.startsWith(`${PHOTO_PATH}/`));
  expect(photoCalls).toHaveLength(1);
  expect(urlParts(photoCalls[0].path).pathname).toBe(`${PHOTO_PATH}/${PHOTO_ID}`);
  expect(photoCalls[0].options).toMatchObject({ cache: 'no-store', silentPermissionDenied: true });
  expect(photoCalls[0].options.signal).toBeTruthy();
  expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  fireEvent.click(within(photoDialog).getByRole('button', { name: '关闭', exact: true }));
  await waitFor(() => expect(screen.queryByRole('heading', { name: '吊牌原图 · 在库吊牌原图.png' })).toBeNull());
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:instock-photo-original');
  expect(screen.getByTestId('prewarehouse-instock-detail')).toBeInTheDocument();
  expect(api.post).not.toHaveBeenCalled();
});

test('F156 在库详情失败弹窗内重试恢复；切换筛选关闭旧详情并隔离迟到响应', async () => {
  render(routerTree());
  await waitForInitialLoad();
  server.detailFailures[OBJECT_DRAWING_ID] = 1;
  fireEvent.click(within(rowFor('H-156-A')).getByRole('button', { name: '查看详情' }));
  let dialog = await screen.findByRole('dialog');
  await waitFor(() => expect(within(dialog).getByRole('alert'))
    .toHaveTextContent('在库对象详情加载失败 → 请重试。'));
  fireEvent.click(within(dialog).getByRole('button', { name: '重试' }));
  await waitFor(() => expect(within(screen.getByRole('dialog')).getByText('清点登记信息')).toBeInTheDocument());
  dialog = screen.getByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

  const pending = deferred();
  server.override = (path) => (
    urlParts(path).pathname === `${OBJECTS_PATH}/${encodeURIComponent(OBJECT_MANUAL_ID)}`
      ? pending.promise
      : null
  );
  fireEvent.click(within(rowFor('H-156-B')).getByRole('button', { name: '查看详情' }));
  await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('正在加载在库对象详情…'));
  fireEvent.change(screen.getByLabelText('关键词'), { target: { value: 'D-156-A' } });
  fireEvent.click(screen.getByRole('button', { name: '筛选', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  pending.resolve(okJson(DETAIL_MANUAL));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByText('H-156-A')).toBeInTheDocument();
});

test('F156 切仓后旧仓慢响应不覆盖新仓，仓库为空显示空态；未选仓不发请求', async () => {
  const pending = deferred();
  server.override = (path) => (
    urlParts(path).pathname === OBJECTS_PATH
      && queryParams(path).get('limit') === '50'
      && queryParams(path).get('warehouse_id') === '1'
      ? pending.promise
      : null
  );
  const view = render(routerTree());
  await act(async () => { await Promise.resolve(); });
  warehouseState.warehouseId = 2;
  server.objectsByWarehouse = { 2: [] };
  server.override = null;
  view.rerender(routerTree());
  await waitFor(() => expect(screen.getByTestId('prewarehouse-instock-empty')).toBeInTheDocument());
  pending.resolve(okJson({
    warehouse_id: 1,
    objects: [OBJECT_DRAWING],
    total: 1,
    limit: 50,
    offset: 0,
  }));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(screen.queryByText('H-156-A')).toBeNull();
  expect(screen.getByTestId('prewarehouse-instock-empty')).toBeInTheDocument();

  cleanup();
  warehouseState.warehouseId = null;
  resetServer();
  render(routerTree());
  expect(screen.getByRole('heading', { name: '在库状态' })).toBeInTheDocument();
  expect(screen.getByText('未选择仓库 → 请先在顶部选择仓库。')).toBeInTheDocument();
  expect(getCalls).toHaveLength(0);
});

test('F156 英文界面显示新对象类型、多托/来源行与图片提示，旧收据字段仍可读', async () => {
  await i18n.changeLanguage('en');
  render(routerTree());
  await waitForInitialLoad();
  expect(screen.getAllByRole('columnheader').map((node) => node.textContent)).toEqual([
    'Project / ship no.',
    'Drawing / item',
    'Pallet numbers (all shown)',
    'Current actual location',
    'Item summary',
    'Source lines',
    'Received quantity total',
  ]);
  expect(rowFor('H-156-A')).toHaveTextContent('P-156-1、P-156-2');
  expect(locationCard(LOCATION_A)).toHaveTextContent('1 objects · 3 source lines');
  fireEvent.click(within(rowFor('H-156-A')).getByRole('button', { name: 'View details' }));
  let dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('Counting registration');
  expect(detailField(dialog, 'Object type')).toHaveTextContent('Drawing group');
  expect(within(dialog).getByText('Counting registration')).toBeInTheDocument();
  expect(within(dialog).getByTestId('prewarehouse-instock-count-items-table'))
    .toHaveTextContent('Listed quantity');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Close', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.click(within(rowFor('H-156-N')).getByRole('button', { name: 'View details' }));
  dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('No label photos');
  expect(detailField(dialog, 'Pallet no.')).toHaveTextContent('No pallet number');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Close', exact: true }));
  fireEvent.click(within(rowFor('H-144-L')).getByRole('button', { name: 'View details' }));
  dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('Receipt information');
  expect(within(dialog).getByTestId('prewarehouse-instock-items-table')).toBeInTheDocument();
});


test('F156 在库列表加载中显示加载态，不提前显示空对象；成功后显示行', async () => {
  const pending = deferred();
  server.override = (path, url) => (
    url.pathname === OBJECTS_PATH
      && url.searchParams.get('limit') === '50'
      && url.searchParams.get('offset') === '0'
      ? pending.promise
      : null
  );
  render(routerTree());
  expect((await screen.findAllByText('正在加载在库对象…')).length).toBeGreaterThan(0);
  expect(screen.queryByTestId('prewarehouse-instock-empty')).toBeNull();
  expect(screen.queryByText('H-156-A')).toBeNull();

  pending.resolve(okJson({
    warehouse_id: 1,
    objects: server.objects.slice(0, 50),
    total: server.objects.length,
    limit: 50,
    offset: 0,
  }));
  await waitFor(() => expect(screen.getByText('H-156-A')).toBeInTheDocument());
  expect(screen.queryAllByText('正在加载在库对象…')).toHaveLength(0);
});

test('F156 来源选项加载失败独立提示，重试后恢复全部来源选项', async () => {
  server.failures.imports = 1;
  render(routerTree());
  await waitForInitialLoad();
  const error = screen.getByText('来源清单加载失败 → 请点击「重试」再试。');
  expect(screen.getByText('H-156-A')).toBeInTheDocument();
  const errorBox = error.closest('.prewarehouse-instock-options-error');
  fireEvent.click(within(errorBox).getByRole('button', { name: '重试' }));
  await waitFor(() => expect(screen.getAllByTestId('prewarehouse-import-option')).toHaveLength(3));
  expect(screen.queryByText('来源清单加载失败 → 请点击「重试」再试。')).toBeNull();
  expect(screen.getByText('H-156-A')).toBeInTheDocument();
});

test('F156 关键词提交 trim、送货单可添加并移除，其他筛选与 offset 保持不变', async () => {
  render(routerTree());
  await waitForInitialLoad();
  const keyword = screen.getByLabelText('关键词');
  fireEvent.change(keyword, { target: { value: '  D-156-A  ' } });
  fireEvent.click(screen.getByRole('button', { name: '筛选', exact: true }));
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).get('q')).toBe('D-156-A'));
  expect(queryParams(listCalls().at(-1).path).get('offset')).toBe('0');
  await waitFor(() => expect(screen.getByLabelText('关键词')).toHaveValue('D-156-A'));

  fireEvent.change(screen.getByLabelText('精确送货单号'), { target: { value: '  DN-156-1  ' } });
  fireEvent.click(screen.getByRole('button', { name: '添加送货单' }));
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).getAll('delivery_note_no'))
    .toEqual(['DN-156-1']));
  let params = queryParams(listCalls().at(-1).path);
  expect(params.get('q')).toBe('D-156-A');
  expect(params.get('offset')).toBe('0');
  fireEvent.click(screen.getByRole('button', { name: '移除送货单 DN-156-1' }));
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).getAll('delivery_note_no')).toEqual([]));
  params = queryParams(listCalls().at(-1).path);
  expect(params.get('q')).toBe('D-156-A');
  expect(params.get('offset')).toBe('0');
});

test('F156 筛选无匹配显示列表/汇总空态并可清除全部筛选恢复', async () => {
  render(routerTree());
  await waitForInitialLoad();
  fireEvent.change(screen.getByLabelText('关键词'), { target: { value: 'NO-SUCH-F156-OBJECT' } });
  fireEvent.click(screen.getByRole('button', { name: '筛选', exact: true }));
  await waitFor(() => expect(screen.getByText('没有符合条件的在库对象。')).toBeInTheDocument());
  expect(screen.getByText('当前筛选下没有库位情况。')).toBeInTheDocument();
  expect(screen.queryByTestId('prewarehouse-location-grid')).toBeNull();
  expect(screen.queryByText('H-156-A')).toBeNull();

  const clearButtons = screen.getAllByRole('button', { name: '清除全部筛选' });
  fireEvent.click(clearButtons[0]);
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).has('q')).toBe(false));
  await waitFor(() => expect(screen.getByText('H-156-A')).toBeInTheDocument());
  expect(screen.getByTestId('prewarehouse-location-grid')).toBeInTheDocument();
});

test('F156 has_pallet=true 只保留有托盘或混合组对象，无托盘图号组不混入', async () => {
  render(routerTree());
  await waitForInitialLoad();
  fireEvent.change(screen.getByLabelText('是否有托盘'), { target: { value: 'true' } });
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).get('has_pallet')).toBe('true'));
  await waitFor(() => expect(screen.queryByText('H-156-N')).toBeNull());
  expect(screen.getByText('H-156-A')).toBeInTheDocument();
  expect(screen.getByText('H-156-B')).toBeInTheDocument();
  expect(screen.getByText('H-144-L')).toBeInTheDocument();
  const filteredSummary = callsFor(LOCATIONS_PATH).at(-1);
  expect(queryParams(filteredSummary.path).get('has_pallet')).toBe('true');
  expect(queryParams(filteredSummary.path).has('actual_storage_location')).toBe(false);
});

test('F156 来源选项按 total 翻完 200 分页并去重，多页来源不重复不漏项', async () => {
  const many = Array.from({ length: 205 }, (_, index) => ({
    ...OBJECT_LEGACY,
    object_id: `facet-object-${String(index).padStart(3, '0')}`,
    group_id: `facet-group-${index}`,
    ship_no: `H-FACET-${String(index).padStart(3, '0')}`,
    pallet_no: `P-FACET-${String(index).padStart(3, '0')}`,
    pallet_nos: undefined,
  }));
  server.objects = many;
  render(routerTree());
  await waitForInitialLoad();
  await waitFor(() => expect(facetCalls()).toHaveLength(2));
  const offsets = facetCalls().map(({ path }) => queryParams(path).get('offset'));
  expect(offsets).toEqual(['0', '200']);
  await waitFor(() => expect(screen.getAllByTestId('prewarehouse-import-option')).toHaveLength(1));
  expect(screen.getByTestId('prewarehouse-import-option')).toHaveTextContent('旧来源.xlsx');
  expect(screen.getAllByRole('button', { name: '查看详情' })).toHaveLength(50);
});

test('F156 前一个筛选慢响应迟到不覆盖当前关键词结果，且旧清点与旧接口请求不出现', async () => {
  render(routerTree());
  await waitForInitialLoad();
  const pending = deferred();
  let captured = false;
  server.override = (path, url) => {
    if (url.pathname === OBJECTS_PATH
      && url.searchParams.get('limit') === '50'
      && url.searchParams.get('q') === 'H-156-A'
      && !captured) {
      captured = true;
      return pending.promise;
    }
    return null;
  };
  fireEvent.change(screen.getByLabelText('关键词'), { target: { value: 'H-156-A' } });
  fireEvent.click(screen.getByRole('button', { name: '筛选', exact: true }));
  await waitFor(() => expect(captured).toBe(true));
  fireEvent.change(screen.getByLabelText('关键词'), { target: { value: 'H-156-B' } });
  fireEvent.click(screen.getByRole('button', { name: '筛选', exact: true }));
  await waitFor(() => expect(screen.getByText('H-156-B')).toBeInTheDocument());
  expect(screen.queryByText('H-156-A')).toBeNull();

  pending.resolve(okJson({
    warehouse_id: 1,
    objects: [OBJECT_DRAWING],
    total: 1,
    limit: 50,
    offset: 0,
  }));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(screen.getByText('H-156-B')).toBeInTheDocument();
  expect(screen.queryByText('H-156-A')).toBeNull();
  expect(getCalls.some(({ path }) => /\/shipyard\/prewarehouse\/(counting|drawing-counting\/sessions|pools|pallet-groups|receipts|exceptions)/.test(path))).toBe(false);
});

test('F156 连续打开不同对象详情时，较早的迟到详情响应不得覆盖后打开的对象', async () => {
  render(routerTree());
  await waitForInitialLoad();
  const pending = deferred();
  server.override = (path, url) => (
    url.pathname === `${OBJECTS_PATH}/${encodeURIComponent(OBJECT_DRAWING_ID)}`
      ? pending.promise
      : null
  );
  fireEvent.click(within(rowFor('H-156-A')).getByRole('button', { name: '查看详情' }));
  await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('正在加载在库对象详情…'));
  fireEvent.click(within(rowFor('H-156-B')).getByRole('button', { name: '查看详情' }));
  await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('无图号物资'));
  const manualDialog = screen.getByRole('dialog');
  expect(detailField(manualDialog, '物资名称')).toHaveTextContent(OBJECT_MANUAL.item_name);

  pending.resolve(okJson(DETAIL_DRAWING));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  const visibleDialog = screen.getByRole('dialog');
  expect(visibleDialog).toHaveTextContent('无图号物资');
  expect(visibleDialog).not.toHaveTextContent(OBJECT_DRAWING.drawing_no);
  expect(visibleDialog).not.toHaveTextContent('H-156-A');
  expect(detailField(visibleDialog, '物资名称')).toHaveTextContent(OBJECT_MANUAL.item_name);
});

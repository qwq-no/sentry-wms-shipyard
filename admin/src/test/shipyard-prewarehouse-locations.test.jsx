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

const authState = vi.hoisted(() => ({
  user: { role: 'ADMIN', allowed_pages: ['inbound'] },
}));
vi.mock('../auth.jsx', () => ({
  useAuth: () => ({ user: authState.user }),
}));

import i18n from '../i18n/index.js';
import { api } from '../api.js';
import ShipyardPrewarehouseLocations from '../pages/ShipyardPrewarehouseLocations.jsx';

const ROUTE = '/shipyard-prewarehouse/locations';
const BASE = '/shipyard/prewarehouse';
const OBJECTS_PATH = `${BASE}/in-stock-objects`;
const FILTER_OPTIONS_PATH = `${OBJECTS_PATH}/filter-options`;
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
const PHOTO_2_ID = '77777777-7777-4777-8777-777777777777';
const PHOTO = {
  photo_id: PHOTO_ID,
  file_name: '在库吊牌原图.png',
  content_type: 'image/png',
  file_size: 3104,
  created_at: '2026-12-26T09:05:00',
};
const PHOTO_2 = {
  photo_id: PHOTO_2_ID,
  file_name: '同事件吊牌.png',
  content_type: 'image/png',
  file_size: 2048,
  created_at: '2026-12-26T09:08:00',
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
  source_file_name: '来源丙.xlsx',
  source_sheet_name: '清单三',
};

const OBJECT_DRAWING = {
  object_type: 'DRAWING',
  object_id: OBJECT_DRAWING_ID,
  has_pallet: false,
  ship_no: 'H-168-A',
  pallet_no: null,
  pallet_nos: [],
  drawing_no: 'D-168-A',
  drawing_nos: ['D-168-A'],
  item_name: null,
  specification_count: 2,
  specifications: [
    {
      material_spec: '规格甲',
      actual_quantity: '10.0000',
      outbound_quantity: '1.0000',
      remaining_quantity: '9.0000',
      stock_status: 'PARTIAL_OUT',
    },
    {
      material_spec: null,
      actual_quantity: '2.5000',
      outbound_quantity: '0.0000',
      remaining_quantity: '2.5000',
      stock_status: 'IN_STOCK',
    },
  ],
  actual_storage_location: LOCATION_A,
  actual_storage_locations: [LOCATION_A],
  item_count: 2,
  actual_quantity_total: '12.5000',
  outbound_quantity_total: '1.0000',
  remaining_quantity_total: '11.5000',
  stock_status: 'PARTIAL_OUT',
  item_names: ['钢管甲', '法兰乙'],
  received_at: '2026-12-26T09:00:00',
  received_by: 'receiver1',
  import_ids: [IMPORT_1, IMPORT_2],
  sources: [SOURCE_1, SOURCE_2],
  delivery_note_nos: ['DN-168-1', 'DN-168-2'],
  listed_quantity_total: 'POISON-LISTED',
  difference_quantity_total: 'POISON-DIFF',
  inventory_quantity_total: 'POISON-INVENTORY',
  import_id: 'POISON-OLD-IMPORT-ID',
  source_file_name: 'POISON-OLD-SOURCE-NAME',
};

const OBJECT_MANUAL = {
  object_type: 'MANUAL',
  object_id: OBJECT_MANUAL_ID,
  has_pallet: false,
  ship_no: 'H-168-B',
  pallet_no: null,
  pallet_nos: [],
  drawing_no: null,
  drawing_nos: [],
  item_name: '手工物资甲',
  specification_count: 1,
  specifications: [{
    material_spec: '手工规格',
    actual_quantity: '4.0000',
    outbound_quantity: '0.0000',
    remaining_quantity: '4.0000',
    stock_status: 'IN_STOCK',
  }],
  actual_storage_location: LOCATION_B,
  actual_storage_locations: [LOCATION_B],
  item_count: 1,
  actual_quantity_total: '4.0000',
  outbound_quantity_total: '0.0000',
  remaining_quantity_total: '4.0000',
  stock_status: 'IN_STOCK',
  item_names: ['手工物资甲'],
  received_at: '2026-12-26T09:20:00',
  received_by: 'receiver2',
  import_ids: [IMPORT_2],
  sources: [SOURCE_2],
  delivery_note_nos: ['DN-168-B'],
};

const OBJECT_LEGACY = {
  object_type: 'PALLET',
  object_id: OBJECT_LEGACY_ID,
  has_pallet: true,
  ship_no: 'H-168-P',
  pallet_no: 'P-168-P',
  pallet_nos: ['P-168-P'],
  drawing_no: null,
  drawing_nos: ['D-168-P'],
  item_name: null,
  specification_count: 2,
  specifications: [
    {
      material_spec: '托盘规格甲',
      actual_quantity: '3.0000',
      outbound_quantity: '3.0000',
      remaining_quantity: '0.0000',
      stock_status: 'OUTBOUND',
    },
    {
      material_spec: '托盘规格乙',
      actual_quantity: '2.5000',
      outbound_quantity: '2.5000',
      remaining_quantity: '0.0000',
      stock_status: 'OUTBOUND',
    },
  ],
  actual_storage_location: null,
  actual_storage_locations: [LOCATION_B, LOCATION_C],
  item_count: 2,
  actual_quantity_total: '5.5000',
  outbound_quantity_total: '5.5000',
  remaining_quantity_total: '0.0000',
  stock_status: 'OUTBOUND',
  item_names: ['托盘物资甲', '托盘物资乙'],
  received_at: '2026-12-24T12:00:00',
  received_by: '收货员丙',
  import_ids: [IMPORT_3],
  sources: [SOURCE_OLD],
  delivery_note_nos: ['DN-168-P'],
  listed_quantity_total: 'POISON-LEGACY-LISTED',
  difference_quantity_total: 'POISON-LEGACY-DIFF',
  inventory_quantity_total: 'POISON-LEGACY-INVENTORY',
};

const OBJECT_NOPALLET = {
  object_type: 'DRAWING',
  object_id: OBJECT_NOPALLET_ID,
  has_pallet: false,
  ship_no: 'H-168-N',
  pallet_no: null,
  pallet_nos: [],
  drawing_no: 'D-168-NOPALLET',
  drawing_nos: ['D-168-NOPALLET'],
  item_name: null,
  specification_count: 1,
  specifications: [{
    material_spec: null,
    actual_quantity: '1.0000',
    outbound_quantity: '0.0000',
    remaining_quantity: '1.0000',
    stock_status: 'IN_STOCK',
  }],
  actual_storage_location: null,
  actual_storage_locations: [],
  item_count: 1,
  actual_quantity_total: '1.0000',
  outbound_quantity_total: '0.0000',
  remaining_quantity_total: '1.0000',
  stock_status: 'IN_STOCK',
  item_names: ['无托物资'],
  received_at: '2026-12-26T09:30:00',
  received_by: 'receiver1',
  import_ids: [IMPORT_1],
  sources: [SOURCE_1],
  delivery_note_nos: ['DN-168-1'],
};

function countItem(id, overrides = {}) {
  return {
    line_id: id,
    line_kind: 'PALLET_ITEM',
    snapshot_id: `snapshot-${id}`,
    import_id: IMPORT_1,
    source_file_name: '来源甲.xlsx',
    source_sheet_name: '清单一',
    source_row_no: 1,
    pallet_no: 'P-168-1',
    pallet_description: '原始描述一',
    drawing_no: 'D-168-A',
    item_name: '钢管甲',
    unit: '件',
    listed_quantity: '5.0000',
    delivery_note_no: 'DN-168-1',
    material_spec: '规格甲',
    actual_quantity: 'POISON-ITEM-ACTUAL',
    ...overrides,
  };
}

function receipt(id, eventId, overrides = {}) {
  return {
    receipt_id: id,
    event_id: eventId,
    session_id: 'session:11111111-1111-4111-8111-111111111111',
    entry_mode: 'DRAWING',
    reported_quantity: '10.0000',
    delivery_note_no: 'DN-168-1',
    actual_quantity: '4.5000',
    actual_storage_location: LOCATION_A,
    recorded_by: 'receiver1',
    recorded_at: '2026-12-26T09:00:00',
    source_snapshot_count: 1,
    label_photos: [PHOTO, PHOTO_2],
    ...overrides,
  };
}

const EVENT_DRAWING_ID = 'e1111111-1111-4111-8111-111111111111';
const EVENT_SHARED_ID = 'e2222222-2222-4222-8222-222222222222';
const EVENT_MANUAL_ID = 'e3333333-3333-4333-8333-333333333333';
const EVENT_PALLET_ID = 'e4444444-4444-4444-8444-444444444444';
const EVENT_NOPALLET_ID = 'e5555555-5555-4555-8555-555555555555';
const RECEIPT_DRAWING_1_ID = 'a1111111-1111-4111-8111-111111111111';
const RECEIPT_DRAWING_2_ID = 'a2222222-2222-4222-8222-222222222222';
const RECEIPT_DRAWING_3_ID = 'a3333333-3333-4333-8333-333333333333';
const RECEIPT_MANUAL_ID = 'a4444444-4444-4444-8444-444444444444';
const RECEIPT_PALLET_ID = 'a5555555-5555-4555-8555-555555555555';
const RECEIPT_NOPALLET_ID = 'a6666666-6666-4666-8666-666666666666';

const DETAIL_DRAWING = {
  object: OBJECT_DRAWING,
  specifications: [
    {
      material_spec: '规格甲',
      actual_quantity: '10.0000',
      outbound_quantity: '1.0000',
      remaining_quantity: '9.0000',
      stock_status: 'PARTIAL_OUT',
      receipts: [
        receipt(RECEIPT_DRAWING_1_ID, EVENT_DRAWING_ID, {
          reported_quantity: '10.0000',
          delivery_note_no: 'DN-168-1',
          actual_quantity: '4.5000',
          source_snapshot_count: 1,
        }),
        receipt(RECEIPT_DRAWING_2_ID, EVENT_SHARED_ID, {
          entry_mode: 'PALLET',
          reported_quantity: '8.0000',
          delivery_note_no: 'DN-168-2',
          actual_quantity: '5.5000',
          recorded_by: 'receiver3',
          recorded_at: '2026-12-26T09:10:00',
          source_snapshot_count: 1,
          label_photos: [PHOTO_2],
        }),
      ],
    },
    {
      material_spec: null,
      actual_quantity: '2.5000',
      outbound_quantity: '0.0000',
      remaining_quantity: '2.5000',
      stock_status: 'IN_STOCK',
      receipts: [
        receipt(RECEIPT_DRAWING_3_ID, EVENT_SHARED_ID, {
          entry_mode: 'PALLET',
          reported_quantity: '8.0000',
          delivery_note_no: 'DN-168-2',
          actual_quantity: '2.5000',
          recorded_by: 'receiver3',
          recorded_at: '2026-12-26T09:10:00',
          source_snapshot_count: 1,
          label_photos: [PHOTO_2],
        }),
      ],
    },
  ],
  items: [
    countItem('aaaaaaaa-0000-4000-8000-000000000001', {
      material_spec: '规格甲',
    }),
    countItem('aaaaaaaa-0000-4000-8000-000000000002', {
      import_id: IMPORT_2,
      source_file_name: '来源乙.xlsx',
      source_sheet_name: '清单二',
      source_row_no: 2,
      pallet_no: null,
      pallet_description: '原始描述二',
      item_name: '法兰乙',
      unit: '套',
      listed_quantity: '7.5000',
      delivery_note_no: 'DN-168-2',
      material_spec: null,
    }),
  ],
  sources: [SOURCE_1, SOURCE_2],
};

const DETAIL_MANUAL = {
  object: OBJECT_MANUAL,
  specifications: [{
    material_spec: '手工规格',
    actual_quantity: '4.0000',
    outbound_quantity: '0.0000',
    remaining_quantity: '4.0000',
    stock_status: 'IN_STOCK',
    receipts: [receipt(RECEIPT_MANUAL_ID, EVENT_MANUAL_ID, {
      entry_mode: 'MANUAL',
      reported_quantity: '4.0000',
      delivery_note_no: 'DN-168-B',
      actual_quantity: '4.0000',
      actual_storage_location: LOCATION_B,
      recorded_by: 'receiver2',
      recorded_at: '2026-12-26T09:20:00',
      source_snapshot_count: 1,
      label_photos: [],
    })],
  }],
  items: [
    countItem('bbbbbbbb-0000-4000-8000-000000000001', {
      import_id: IMPORT_2,
      source_file_name: '来源乙.xlsx',
      source_sheet_name: '清单二',
      pallet_no: null,
      pallet_description: '手工原始描述',
      drawing_no: '/',
      item_name: '手工物资甲',
      unit: '件',
      listed_quantity: '4.0000',
      delivery_note_no: 'DN-168-B',
      material_spec: '手工规格',
    }),
  ],
  sources: [SOURCE_2],
};

const DETAIL_NOPALLET = {
  object: OBJECT_NOPALLET,
  specifications: [{
    material_spec: null,
    actual_quantity: '1.0000',
    outbound_quantity: '0.0000',
    remaining_quantity: '1.0000',
    stock_status: 'IN_STOCK',
    receipts: [receipt(RECEIPT_NOPALLET_ID, EVENT_NOPALLET_ID, {
      entry_mode: 'DRAWING',
      reported_quantity: '1.0000',
      delivery_note_no: 'DN-168-1',
      actual_quantity: '1.0000',
      actual_storage_location: null,
      recorded_by: 'receiver1',
      recorded_at: '2026-12-26T09:30:00',
      source_snapshot_count: 1,
      label_photos: [],
    })],
  }],
  items: [
    countItem('cccccccc-0000-4000-8000-000000000001', {
      import_id: IMPORT_1,
      source_file_name: '来源甲.xlsx',
      source_sheet_name: '清单一',
      pallet_no: null,
      pallet_description: '无托原始描述',
      drawing_no: 'D-168-NOPALLET',
      item_name: '无托物资',
      listed_quantity: '1.0000',
      delivery_note_no: 'DN-168-1',
      material_spec: null,
      actual_quantity: 'POISON-NOPALLET-ACTUAL',
    }),
  ],
  sources: [SOURCE_1],
};

const LEGACY_ITEM_1 = {
  line_id: 'dddddddd-0000-4000-8000-000000000001',
  line_kind: 'PALLET_ITEM',
  import_id: IMPORT_3,
  source_file_name: '来源丙.xlsx',
  source_sheet_name: '清单三',
  source_row_no: 2,
  pallet_no: 'P-168-P',
  pallet_description: '托盘原始描述甲',
  drawing_no: 'D-168-P',
  item_name: '托盘物资甲',
  unit: '件',
  listed_quantity: '3.0000',
  delivery_note_no: 'DN-168-P',
  material_spec: '托盘规格甲',
};

const DETAIL_LEGACY = {
  object: OBJECT_LEGACY,
  specifications: [
    {
      material_spec: '托盘规格甲',
      actual_quantity: '3.0000',
      outbound_quantity: '3.0000',
      remaining_quantity: '0.0000',
      stock_status: 'OUTBOUND',
      receipts: [receipt(RECEIPT_PALLET_ID, EVENT_PALLET_ID, {
        entry_mode: 'PALLET',
        reported_quantity: '5.5000',
        delivery_note_no: 'DN-168-P',
        actual_quantity: '3.0000',
        actual_storage_location: LOCATION_C,
        recorded_by: 'receiver3',
        recorded_at: '2026-12-24T12:00:00',
        source_snapshot_count: 1,
        label_photos: [],
      })],
    },
    {
      material_spec: '托盘规格乙',
      actual_quantity: '2.5000',
      outbound_quantity: '2.5000',
      remaining_quantity: '0.0000',
      stock_status: 'OUTBOUND',
      receipts: [receipt(RECEIPT_PALLET_ID, EVENT_PALLET_ID, {
        entry_mode: 'PALLET',
        reported_quantity: '5.5000',
        delivery_note_no: 'DN-168-P',
        actual_quantity: '2.5000',
        actual_storage_location: LOCATION_B,
        recorded_by: 'receiver3',
        recorded_at: '2026-12-24T12:00:00',
        source_snapshot_count: 1,
        label_photos: [],
      })],
    },
  ],
  items: [
    LEGACY_ITEM_1,
    {
      ...LEGACY_ITEM_1,
      line_id: 'dddddddd-0000-4000-8000-000000000002',
      source_row_no: 3,
      drawing_no: 'D-168-P',
      item_name: '托盘物资乙',
      unit: '套',
      listed_quantity: '2.5000',
      delivery_note_no: 'DN-168-P',
      material_spec: '托盘规格乙',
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
  return new Set(Array.isArray(object.import_ids) ? object.import_ids : []);
}

function anyParamMatch(values, wanted) {
  if (wanted.length === 0) return true;
  return wanted.some((item) => values.some((value) => String(value ?? '').toLowerCase() === String(item).toLowerCase()));
}

function paramValues(params, key) {
  return params.getAll(key).map((value) => value.trim()).filter(Boolean);
}

function matchesFilters(object, url) {
  const params = url.searchParams;
  const locations = params.getAll('actual_storage_location');
  const missing = params.get('location_missing') === 'true';
  if (locations.length > 0 || missing) {
    const actualLocations = Array.isArray(object.actual_storage_locations)
      ? object.actual_storage_locations
      : [];
    const locationMatch = locations.some((location) => actualLocations.includes(location));
    const missingMatch = missing && actualLocations.length === 0;
    if (!locationMatch && !missingMatch) return false;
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
  const objectTypes = params.getAll('object_type');
  if (objectTypes.length > 0 && !objectTypes.includes(object.object_type)) return false;
  const stockStatuses = params.getAll('stock_status');
  if (stockStatuses.length > 0 && !stockStatuses.includes(object.stock_status)) return false;
  const shipNos = paramValues(params, 'ship_no');
  if (!anyParamMatch([object.ship_no], shipNos)) return false;
  const palletNos = paramValues(params, 'pallet_no');
  if (palletNos.length > 0) {
    const values = [object.pallet_no, ...(Array.isArray(object.pallet_nos) ? object.pallet_nos : [])];
    if (object.object_type !== 'PALLET' || !anyParamMatch(values, palletNos)) return false;
  }
  const drawingNos = paramValues(params, 'drawing_no');
  if (drawingNos.length > 0) {
    const values = [object.drawing_no, ...(Array.isArray(object.drawing_nos) ? object.drawing_nos : [])];
    if (object.object_type !== 'DRAWING' || !anyParamMatch(values, drawingNos)) return false;
  }
  const itemNames = paramValues(params, 'item_name');
  if (itemNames.length > 0) {
    const values = [object.item_name, ...(Array.isArray(object.item_names) ? object.item_names : [])];
    if (object.object_type !== 'MANUAL' || !anyParamMatch(values, itemNames)) return false;
  }
  const materialSpecs = paramValues(params, 'material_spec');
  if (materialSpecs.length > 0) {
    const specs = Array.isArray(object.specifications) ? object.specifications : [];
    if (!anyParamMatch(specs.map((entry) => entry.material_spec), materialSpecs)) return false;
  }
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
    const locations = Array.isArray(object.actual_storage_locations)
      ? object.actual_storage_locations
      : [];
    for (const key of locations.length > 0 ? locations : [null]) {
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

function filterOptionsFor(objects, warehouseId) {
  const sorted = (values) => Array.from(new Set(
    values.map((value) => String(value ?? '').trim()).filter(Boolean),
  )).sort((left, right) => left.localeCompare(right));
  return {
    warehouse_id: Number(warehouseId),
    ship_no: sorted(objects.map((object) => object.ship_no)),
    pallet_no: sorted(objects.map((object) => object.pallet_no)),
    drawing_no: sorted(objects.map((object) => object.drawing_no)),
    item_name: sorted(objects.map((object) => object.item_name)),
    material_spec: sorted(objects.flatMap((object) => (object.specifications || []).map((spec) => spec.material_spec))),
    object_type: ['DRAWING', 'MANUAL', 'PALLET'],
    stock_status: ['IN_STOCK', 'OUTBOUND', 'PARTIAL_OUT'],
    delivery_note_no: sorted(objects.flatMap((object) => object.delivery_note_nos || [])),
    import_id: sorted(objects.flatMap((object) => object.import_ids || [])),
    actual_storage_location: sorted(objects.flatMap((object) => object.actual_storage_locations || [])),
  };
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
    if (photoId !== PHOTO_ID && photoId !== PHOTO_2_ID) {
      return errorJson({ error: 'not_found' }, 404);
    }
    return okBlob(new Blob(['in-stock-photo-bytes'], { type: 'image/png' }));
  }
  if (url.pathname === FILTER_OPTIONS_PATH) {
    const warehouseId = url.searchParams.get('warehouse_id') || '';
    if (takeFailure('options')) return errorJson({ error: 'temporary_failure' });
    return okJson(filterOptionsFor(objectsForWarehouse(warehouseId), warehouseId));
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
      .filter((object) => matchesFilters(object, url));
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

function filterOptionsCalls() {
  return callsFor(FILTER_OPTIONS_PATH);
}

async function waitForInitialLoad() {
  await screen.findByTestId('prewarehouse-location-grid');
  await waitFor(() => {
    expect(screen.queryByText('正在加载库位情况…')).toBeNull();
    expect(screen.queryByText('正在加载在库对象…')).toBeNull();
  });
  await waitFor(() => expect(
    screen.getByTestId('prewarehouse-instock-filter-ship-no-button'),
  ).not.toBeDisabled());
}

function toggleOption(slug, value) {
  if (!screen.queryByTestId(`prewarehouse-instock-filter-${slug}-menu`)) {
    fireEvent.click(screen.getByTestId(`prewarehouse-instock-filter-${slug}-button`));
  }
  fireEvent.click(screen.getByTestId(`prewarehouse-instock-filter-${slug}-option-${value}`));
}

function rowFor(text) {
  return screen.getAllByText(text)
    .map((node) => node.closest('tr'))
    .find(Boolean);
}

function detailField(root, label) {
  const labelNode = within(root).getAllByText(label)
    .find((node) => node.classList.contains('detail-label'));
  return labelNode.closest('.prewarehouse-detail-field');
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

test('F231 在库主表精简：8 个主列、真实标识、规格摘要、剩余/实收与操作', async () => {
  render(routerTree());
  await waitForInitialLoad();
  expect(screen.getByRole('heading', { name: '在库状态' })).toBeInTheDocument();
  const calledPaths = getCalls.map(({ path }) => path).sort();
  expect(calledPaths).toEqual([
    `${OBJECTS_PATH}?warehouse_id=1&limit=50&offset=0`,
    `${LOCATIONS_PATH}?warehouse_id=1`,
    `${FILTER_OPTIONS_PATH}?warehouse_id=1`,
  ].sort());
  expect(getCalls.some(({ path }) => path.includes('storage-locations'))).toBe(false);
  expect(getCalls.some(({ path }) => path.includes('/pallet-groups'))).toBe(false);
  expect(getCalls.some(({ path }) => path.includes('limit=200'))).toBe(false);
  const cards = screen.getAllByTestId('prewarehouse-location-card');
  expect(cards).toHaveLength(4);
  const cardA = locationCard(LOCATION_A);
  expect(cardA).toHaveTextContent('1 个对象 · 2 条来源行');
  expect(cardA).toHaveTextContent('实收数量合计 12.5');
  expect(locationCard(LOCATION_B)).toHaveTextContent('2 个对象 · 3 条来源行');
  expect(locationCard(LOCATION_B)).toHaveTextContent('实收数量合计 9.5');
  expect(locationCard(LOCATION_C)).toHaveTextContent('实收数量合计 5.5');
  expect(locationCard('未记录库位')).toHaveTextContent('实收数量合计 1');
  expect(screen.getByTestId('prewarehouse-location-grid')).not.toHaveTextContent(/容量|占用率|%/);
  expect(screen.getAllByRole('columnheader').map((node) => node.textContent)).toEqual([
    '工程号（船号）',
    '托盘号 / 图号',
    '物资名称',
    '物资规格',
    '剩余/实收',
    '当前库位',
    '库存状态',
    '操作',
  ]);
  const drawingRow = rowFor('H-168-A');
  expect(drawingRow).toHaveTextContent('图号');
  expect(drawingRow).toHaveTextContent('D-168-A');
  expect(drawingRow).toHaveTextContent(LOCATION_A);
  expect(drawingRow).toHaveTextContent('规格甲、未填规格');
  expect(drawingRow).toHaveTextContent('钢管甲、法兰乙');
  expect(drawingRow).toHaveTextContent('11.5/12.5');
  expect(drawingRow).toHaveTextContent('部分物资已出');
  expect(drawingRow).not.toHaveTextContent('实收 10 · 已出 1 · 剩余 9');
  expect(drawingRow).not.toHaveTextContent('DN-168-1');
  expect(drawingRow).not.toHaveTextContent('receiver1');
  expect(within(drawingRow).getByRole('button', { name: '查看详情' })).toBeInTheDocument();
  const manualRow = rowFor('H-168-B');
  expect(manualRow).toHaveTextContent('物资');
  expect(manualRow).toHaveTextContent('手工物资甲');
  expect(manualRow).toHaveTextContent('手工规格');
  expect(manualRow).not.toHaveTextContent('P-168-M');
  expect(manualRow).toHaveTextContent('4/4');
  expect(manualRow).toHaveTextContent('在库');
  const palletRow = rowFor('H-168-P');
  expect(palletRow).toHaveTextContent('托盘');
  expect(palletRow).toHaveTextContent('P-168-P');
  expect(palletRow).toHaveTextContent(`${LOCATION_B}、${LOCATION_C}`);
  expect(palletRow).toHaveTextContent('托盘规格甲、托盘规格乙');
  expect(palletRow).not.toHaveTextContent('未记录库位');
  expect(palletRow).toHaveTextContent('0/5.5');
  expect(palletRow).toHaveTextContent('已出库');
  const noPalletRow = rowFor('H-168-N');
  expect(noPalletRow).toHaveTextContent('图号');
  expect(noPalletRow).toHaveTextContent('D-168-NOPALLET');
  expect(noPalletRow).toHaveTextContent('未填规格');
  expect(noPalletRow).toHaveTextContent('未记录库位');
  expect(noPalletRow).toHaveTextContent('1/1');
  expect(screen.getAllByRole('button', { name: '查看详情' })).toHaveLength(4);
  const pageText = screen.getByTestId('prewarehouse-locations-page').textContent;
  expect(pageText).not.toMatch(/POISON|undefined|null|NaN|旧来源|图号组|无图号物资|托盘组/);
  expect(pageText).not.toMatch(/应收|差异|库存数量|库存合计|累计出库/);
  expect(api.post).not.toHaveBeenCalled();
});
test('F231 导入ID 列筛选：选项来自 filter-options，多来源对象按任一 import_id 命中', async () => {
  render(routerTree());
  await waitForInitialLoad();
  expect(filterOptionsCalls()).toHaveLength(1);
  fireEvent.click(screen.getByTestId('prewarehouse-instock-filter-import-id-button'));
  const checkboxes = within(screen.getByTestId('prewarehouse-instock-filter-import-id-menu'))
    .getAllByRole('checkbox');
  expect(checkboxes.map((node) => node.getAttribute('aria-label'))).toEqual([IMPORT_1, IMPORT_2, IMPORT_3]);
  toggleOption('import-id', IMPORT_2);
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).getAll('import_id')).toEqual([IMPORT_2]));
  await waitFor(() => expect(screen.queryByText('H-168-P')).toBeNull());
  expect(rowFor('H-168-A')).toBeInTheDocument();
  expect(rowFor('H-168-B')).toBeInTheDocument();
  expect(screen.queryByText('H-168-N')).toBeNull();
  expect(screen.getByTestId(`prewarehouse-instock-filter-import-id-option-${IMPORT_2}`)).toBeChecked();
  const filteredSummary = callsFor(LOCATIONS_PATH).at(-1);
  expect(queryParams(filteredSummary.path).getAll('import_id')).toEqual([IMPORT_2]);
  expect(queryParams(filteredSummary.path).has('actual_storage_location')).toBe(false);
});
test('F231 导入ID 选项只用后端 filter-options：不读旧顶层字段、不再翻 200 分页', async () => {
  const missingNameId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const sameNameId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const importOnlyId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  server.objects = [{
    ...OBJECT_DRAWING,
    import_ids: [IMPORT_1, missingNameId, sameNameId, importOnlyId],
    import_id: 'POISON-OLD-IMPORT-ID',
    source_file_name: 'POISON-OLD-SOURCE-NAME',
  }];
  render(routerTree());
  await waitForInitialLoad();
  expect(filterOptionsCalls()).toHaveLength(1);
  expect(callsFor(OBJECTS_PATH).some(({ path }) => queryParams(path).get('limit') === '200')).toBe(false);
  fireEvent.click(screen.getByTestId('prewarehouse-instock-filter-import-id-button'));
  const labels = within(screen.getByTestId('prewarehouse-instock-filter-import-id-menu'))
    .getAllByRole('checkbox').map((node) => node.getAttribute('aria-label'));
  expect(labels).toEqual([IMPORT_1, missingNameId, sameNameId, importOnlyId].sort((a, b) => a.localeCompare(b)));
  expect(labels.join('|')).not.toContain('POISON');
  toggleOption('import-id', IMPORT_1);
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).getAll('import_id')).toEqual([IMPORT_1]));
  expect(rowFor('H-168-A')).toBeInTheDocument();
});
test('F231 库位卡片与「当前库位」多选同 filters：列表、汇总、URL 同步；取消与未登记库位生效', async () => {
  render(routerTree());
  await waitForInitialLoad();
  const cardA = locationCard(LOCATION_A);
  fireEvent.click(cardA);
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).getAll('actual_storage_location')).toEqual([LOCATION_A]));
  await waitFor(() => expect(screen.getByText('H-168-A')).toBeInTheDocument());
  await waitFor(() => expect(screen.queryByText('H-168-B')).toBeNull());
  expect(locationCard(LOCATION_A)).toHaveAttribute('aria-pressed', 'true');
  await waitFor(() => expect(
    queryParams(callsFor(LOCATIONS_PATH).at(-1).path).getAll('actual_storage_location'),
  ).toEqual([LOCATION_A]));
  toggleOption('actual-location', LOCATION_B);
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).getAll('actual_storage_location'))
    .toEqual([LOCATION_A, LOCATION_B]));
  await waitFor(() => expect(screen.getByText('H-168-B')).toBeInTheDocument());
  expect(screen.getByText('H-168-A')).toBeInTheDocument();
  await waitFor(() => expect(screen.getByText('H-168-P')).toBeInTheDocument());
  expect(queryParams(listCalls().at(-1).path).get('location_missing')).toBeNull();
  await waitFor(() => expect(
    queryParams(callsFor(LOCATIONS_PATH).at(-1).path).getAll('actual_storage_location'),
  ).toEqual([LOCATION_A, LOCATION_B]));
  fireEvent.click(locationCard(LOCATION_A));
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).getAll('actual_storage_location')).toEqual([LOCATION_B]));
  await waitFor(() => expect(screen.queryByText('H-168-A')).toBeNull());
  expect(screen.getByText('H-168-B')).toBeInTheDocument();
  expect(screen.getByText('H-168-P')).toBeInTheDocument();
  fireEvent.click(screen.getByTestId('prewarehouse-instock-location-missing'));
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).get('location_missing')).toBe('true'));
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).getAll('actual_storage_location')).toEqual([LOCATION_B]));
  fireEvent.click(screen.getByTestId('prewarehouse-instock-clear-filters'));
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).has('actual_storage_location')).toBe(false));
  expect(queryParams(listCalls().at(-1).path).has('location_missing')).toBe(false);
  await waitFor(() => expect(screen.getByText('H-168-A')).toBeInTheDocument());
});
test('F231 has_pallet 与按列多选并存：精确筛选、URL 同步、取消列筛选、清除全部回 offset 0', async () => {
  render(routerTree());
  await waitForInitialLoad();
  expect(screen.queryByLabelText('关键词')).toBeNull();
  fireEvent.change(screen.getByLabelText('是否有托盘'), { target: { value: 'false' } });
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).get('has_pallet')).toBe('false'));
  await waitFor(() => expect(screen.getByText('H-168-A')).toBeInTheDocument());
  expect(screen.getByText('H-168-B')).toBeInTheDocument();
  expect(screen.queryByText('H-168-P')).toBeNull();
  expect(rowFor('H-168-N')).toHaveTextContent('图号');
  expect(rowFor('H-168-N')).toHaveTextContent('D-168-NOPALLET');
  const summaryAfterHasPallet = callsFor(LOCATIONS_PATH).at(-1);
  expect(queryParams(summaryAfterHasPallet.path).get('has_pallet')).toBe('false');
  expect(queryParams(summaryAfterHasPallet.path).has('actual_storage_location')).toBe(false);
  fireEvent.change(screen.getByLabelText('是否有托盘'), { target: { value: '' } });
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).has('has_pallet')).toBe(false));
  toggleOption('drawing-no', 'D-168-A');
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).getAll('drawing_no')).toEqual(['D-168-A']));
  await waitFor(() => expect(screen.queryByText('H-168-B')).toBeNull());
  expect(rowFor('H-168-A')).toBeInTheDocument();
  toggleOption('delivery-note', 'DN-168-1');
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).getAll('delivery_note_no')).toEqual(['DN-168-1']));
  expect(queryParams(listCalls().at(-1).path).getAll('drawing_no')).toEqual(['D-168-A']);
  expect(screen.getByTestId('prewarehouse-instock-active-filters')).toHaveTextContent('DN-168-1');
  const menu = screen.getByTestId('prewarehouse-instock-filter-delivery-note-menu');
  fireEvent.click(within(menu).getByTestId('prewarehouse-instock-filter-delivery-note-clear'));
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).has('delivery_note_no')).toBe(false));
  expect(queryParams(listCalls().at(-1).path).getAll('drawing_no')).toEqual(['D-168-A']);
  fireEvent.click(screen.getByTestId('prewarehouse-instock-clear-filters'));
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).has('drawing_no')).toBe(false));
  expect(queryParams(listCalls().at(-1).path).get('offset')).toBe('0');
  expect(screen.getByText('H-168-P')).toBeInTheDocument();
});
test('F231 URL 恢复多值筛选并忽略非法布尔/UUID；列表与汇总同 filters（含库位）', async () => {
  const params = new URLSearchParams();
  params.set('q', '  D-168  ');
  params.append('actual_storage_location', LOCATION_A);
  params.append('delivery_note_no', ' DN-168-1 ');
  params.set('import_id', IMPORT_1.toUpperCase());
  params.set('has_pallet', 'false');
  render(routerTree(`${ROUTE}?${params.toString()}`));
  await waitForInitialLoad();
  const restored = queryParams(listCalls().at(-1).path);
  expect(restored.get('q')).toBe('D-168');
  expect(restored.getAll('actual_storage_location')).toEqual([LOCATION_A]);
  expect(restored.getAll('delivery_note_no')).toEqual(['DN-168-1']);
  expect(restored.getAll('import_id')).toEqual([IMPORT_1]);
  expect(restored.get('has_pallet')).toBe('false');
  expect(restored.get('offset')).toBe('0');
  expect(restored.get('limit')).toBe('50');
  const filteredSummary = callsFor(LOCATIONS_PATH)
    .filter(({ path }) => queryParams(path).has('q'))
    .at(-1);
  const summaryParams = queryParams(filteredSummary.path);
  expect(summaryParams.get('q')).toBe('D-168');
  expect(summaryParams.getAll('actual_storage_location')).toEqual([LOCATION_A]);
  expect(summaryParams.getAll('delivery_note_no')).toEqual(['DN-168-1']);
  expect(summaryParams.getAll('import_id')).toEqual([IMPORT_1]);
  expect(summaryParams.get('has_pallet')).toBe('false');
  expect(screen.getByLabelText('是否有托盘')).toHaveValue('false');
  expect(screen.getByTestId('prewarehouse-instock-active-filters')).toHaveTextContent('DN-168-1');
  cleanup();
  render(routerTree(`${ROUTE}?has_pallet=yes&location_missing=TRUE&import_id=not-a-uuid&offset=abc`));
  await waitForInitialLoad();
  const invalid = queryParams(listCalls().at(-1).path);
  expect(invalid.has('has_pallet')).toBe(false);
  expect(invalid.has('location_missing')).toBe(false);
  expect(invalid.getAll('import_id')).toEqual([]);
  expect(invalid.get('offset')).toBe('0');
  expect(screen.getByLabelText('是否有托盘')).toHaveValue('');
  expect(screen.queryByTestId('prewarehouse-instock-active-filters')).toBeNull();
});
test('F231 分页每页 50、翻页保留筛选；筛选变化与刷新后退回 offset 0', async () => {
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
  toggleOption('ship-no', 'H-PAGE-052');
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).getAll('ship_no')).toEqual(['H-PAGE-052']));
  expect(queryParams(listCalls().at(-1).path).get('offset')).toBe('0');
  fireEvent.click(screen.getByTestId('prewarehouse-instock-filter-ship-no-button'));
  await waitFor(() => expect(rowFor('H-PAGE-052')).toBeTruthy());
  expect(screen.queryAllByText('H-PAGE-000')).toHaveLength(0);
});
test('F168 列表加载失败显示重试且不阻断库位汇总，重试恢复列表', async () => {
  server.failures.list = 1;
  render(routerTree());
  await screen.findByText('在库对象加载失败 → 请点击「重试」再试。');
  const listNotice = screen.getByText('在库对象加载失败 → 请点击「重试」再试。').closest('.shipyard-notice');
  expect(within(listNotice).getByRole('button', { name: '重试' })).toBeInTheDocument();
  await waitFor(() => expect(screen.getByTestId('prewarehouse-location-grid')).toBeInTheDocument());
  expect(screen.queryByText('H-168-A')).toBeNull();
  expect(screen.getAllByTestId('prewarehouse-location-card')).toHaveLength(4);

  fireEvent.click(within(listNotice).getByRole('button', { name: '重试' }));
  await waitFor(() => expect(screen.getByText('H-168-A')).toBeInTheDocument());
  expect(screen.queryByText('在库对象加载失败 → 请点击「重试」再试。')).toBeNull();
  expect(screen.getAllByTestId('prewarehouse-location-card')).toHaveLength(4);
});

test('F168 库位情况加载失败不阻断列表，汇总弹窗重试独立恢复且 rows 不变', async () => {
  server.failures.locations = 1;
  render(routerTree());
  await screen.findByText('H-168-A');
  await waitFor(() => expect(screen.queryAllByRole('alert')
    .some((node) => node.textContent.includes('库位情况加载失败'))).toBe(true));
  expect(screen.queryByTestId('prewarehouse-location-grid')).toBeNull();
  const summaryNotice = screen.queryAllByRole('alert')
    .find((node) => node.textContent.includes('库位情况加载失败'));
  fireEvent.click(within(summaryNotice).getByRole('button', { name: '重试' }));
  await waitFor(() => expect(screen.getByTestId('prewarehouse-location-grid')).toBeInTheDocument());
  expect(screen.getAllByTestId('prewarehouse-location-card')).toHaveLength(4);
  expect(screen.getByText('H-168-A')).toBeInTheDocument();
  expect(screen.queryByText('库位情况加载失败 → 请点击「重试」再试。')).toBeNull();
});

test('F168 图号对象详情按规格显示后端实收已出剩余、多收据、同事件照片与只读来源行', async () => {
  render(routerTree());
  await waitForInitialLoad();
  fireEvent.click(within(rowFor('H-168-A')).getByRole('button', { name: '查看详情' }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('规格实收（2）');

  expect(within(dialog).getByRole('heading', { name: '在库对象详情' })).toBeInTheDocument();
  expect(detailField(dialog, '对象类型')).toHaveTextContent('图号');
  expect(detailField(dialog, '图号')).toHaveTextContent('D-168-A');
  expect(within(dialog).queryByText('托盘号')).toBeNull();
  expect(within(dialog).queryByText('是否有托盘')).toBeNull();
  expect(detailField(dialog, '送货单号')).toHaveTextContent('DN-168-1、DN-168-2');
  expect(detailField(dialog, '物资摘要')).toHaveTextContent('钢管甲、法兰乙');
  expect(detailField(dialog, '来源行数')).toHaveTextContent('2');
  expect(detailField(dialog, '实收数量合计')).toHaveTextContent('12.5');
  expect(detailField(dialog, '实收人')).toHaveTextContent('receiver1');
  expect(detailField(dialog, '实收时间')).toHaveTextContent('2026-12-26 09:00');
  expect(detailField(dialog, '当前实际库位')).toHaveTextContent(LOCATION_A);
  expect(within(dialog).queryByText('清点登记信息')).toBeNull();
  expect(within(dialog).queryByText('实收信息')).toBeNull();

  const specifications = within(dialog).getAllByTestId('prewarehouse-instock-specification');
  expect(specifications).toHaveLength(2);
  const specOne = specifications[0];
  expect(specOne).toHaveTextContent('规格甲');
  expect(detailField(specOne, '实收数量')).toHaveTextContent('10');
  expect(detailField(specOne, '已出数量')).toHaveTextContent('1');
  expect(detailField(specOne, '剩余数量')).toHaveTextContent('9');
  const specOneReceipts = within(specOne).getAllByTestId('prewarehouse-instock-receipt');
  expect(specOneReceipts).toHaveLength(2);
  const firstReceipt = specOneReceipts[0];
  expect(detailField(firstReceipt, '事件号')).toHaveTextContent(EVENT_DRAWING_ID);
  expect(detailField(firstReceipt, '登记方式')).toHaveTextContent('图号登记');
  expect(detailField(firstReceipt, '送货单号')).toHaveTextContent('DN-168-1');
  expect(detailField(firstReceipt, '原始实收库位')).toHaveTextContent(LOCATION_A);
  expect(detailField(firstReceipt, '实收数量')).toHaveTextContent('4.5');
  expect(detailField(firstReceipt, '上报实收数量')).toHaveTextContent('10');
  expect(detailField(firstReceipt, '登记人')).toHaveTextContent('receiver1');
  expect(detailField(firstReceipt, '登记时间')).toHaveTextContent('2026-12-26 09:00');
  expect(detailField(firstReceipt, '来源快照数')).toHaveTextContent('1');
  expect(firstReceipt).toHaveTextContent(RECEIPT_DRAWING_1_ID);
  expect(within(firstReceipt).getByRole('button', { name: '查看吊牌原图 在库吊牌原图.png' }))
    .toBeInTheDocument();
  expect(within(firstReceipt).getByRole('button', { name: '查看吊牌原图 同事件吊牌.png' }))
    .toBeInTheDocument();
  const secondReceipt = specOneReceipts[1];
  expect(detailField(secondReceipt, '事件号')).toHaveTextContent(EVENT_SHARED_ID);
  expect(detailField(secondReceipt, '登记方式')).toHaveTextContent('托盘登记');
  expect(detailField(secondReceipt, '送货单号')).toHaveTextContent('DN-168-2');
  expect(detailField(secondReceipt, '实收数量')).toHaveTextContent('5.5');
  expect(detailField(secondReceipt, '登记人')).toHaveTextContent('receiver3');
  expect(secondReceipt).toHaveTextContent(RECEIPT_DRAWING_2_ID);

  const specTwo = specifications[1];
  expect(specTwo).toHaveTextContent('未填规格');
  expect(detailField(specTwo, '实收数量')).toHaveTextContent('2.5');
  expect(detailField(specTwo, '已出数量')).toHaveTextContent('0');
  expect(detailField(specTwo, '剩余数量')).toHaveTextContent('2.5');
  const specTwoReceipt = within(specTwo).getByTestId('prewarehouse-instock-receipt');
  expect(detailField(specTwoReceipt, '事件号')).toHaveTextContent(EVENT_SHARED_ID);
  expect(detailField(specTwoReceipt, '实收数量')).toHaveTextContent('2.5');
  expect(specTwoReceipt).toHaveTextContent(RECEIPT_DRAWING_3_ID);
  expect(within(specTwoReceipt).getByRole('button', { name: '查看吊牌原图 同事件吊牌.png' }))
    .toBeInTheDocument();
  expect(within(dialog).getAllByRole('button', { name: '查看吊牌原图 同事件吊牌.png' }))
    .toHaveLength(3);

  expect(document.querySelector('[data-testid="prewarehouse-instock-source-list"]').textContent)
    .toMatch(/来源甲\.xlsx.*清单一.*来源乙\.xlsx.*清单二/);

  const table = within(dialog).getByTestId('prewarehouse-instock-count-items-table');
  expect(within(table).getAllByRole('columnheader').map((node) => node.textContent)).toEqual([
    '物资名称', '图号', '物资规格', '原始描述', '单位', '清单数量', '送货单号', '来源',
  ]);
  expect(within(table).getAllByRole('row')).toHaveLength(3);
  expect(table).toHaveTextContent('钢管甲');
  expect(table).toHaveTextContent('D-168-A');
  expect(table).toHaveTextContent('规格甲');
  expect(table).toHaveTextContent('原始描述一');
  expect(table).toHaveTextContent('5');
  expect(table).toHaveTextContent('法兰乙');
  expect(table).toHaveTextContent('7.5');
  expect(table).toHaveTextContent('原始描述二');
  expect(table).toHaveTextContent('来源乙.xlsx / 清单二 / 第 2 行');
  expect(within(table).queryByText('实收数量')).toBeNull();
  expect(within(table).queryByText('实收总数')).toBeNull();
  expect(table).not.toHaveTextContent('POISON-ITEM-ACTUAL');
  expect(dialog).not.toHaveTextContent('POISON');
  expect(dialog).not.toHaveTextContent(/二维码|解析/);
  expect(api.post).not.toHaveBeenCalled();
});

test('F168 无托盘图号与 MANUAL 不冒充托盘：空规格可读、未记录库位与无照片正常', async () => {
  render(routerTree());
  await waitForInitialLoad();
  fireEvent.click(within(rowFor('H-168-N')).getByRole('button', { name: '查看详情' }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('规格实收（1）');
  expect(detailField(dialog, '对象类型')).toHaveTextContent('图号');
  expect(detailField(dialog, '图号')).toHaveTextContent('D-168-NOPALLET');
  expect(within(dialog).queryByText('托盘号')).toBeNull();
  expect(within(dialog).queryByText('是否有托盘')).toBeNull();
  expect(detailField(dialog, '当前实际库位')).toHaveTextContent('未记录库位');
  const emptySpec = within(dialog).getByTestId('prewarehouse-instock-specification');
  expect(emptySpec).toHaveTextContent('未填规格');
  expect(detailField(emptySpec, '实收数量')).toHaveTextContent('1');
  expect(detailField(emptySpec, '已出数量')).toHaveTextContent('0');
  expect(detailField(emptySpec, '剩余数量')).toHaveTextContent('1');
  expect(within(dialog).getByTestId('prewarehouse-label-photos-empty')).toHaveTextContent('无吊牌照片');
  const table = within(dialog).getByTestId('prewarehouse-instock-count-items-table');
  expect(table).toHaveTextContent('D-168-NOPALLET');
  expect(table).toHaveTextContent('无托物资');
  expect(table).toHaveTextContent('无托原始描述');
  expect(table).toHaveTextContent('未填规格');
  expect(table).not.toHaveTextContent('POISON-NOPALLET-ACTUAL');
  expect(within(table).queryByText('实收数量')).toBeNull();
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭', exact: true }));

  fireEvent.click(within(rowFor('H-168-B')).getByRole('button', { name: '查看详情' }));
  await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('手工规格'));
  const manualDialog = screen.getByRole('dialog');
  await within(manualDialog).findByText('规格实收（1）');
  expect(detailField(manualDialog, '对象类型')).toHaveTextContent('物资');
  expect(detailField(manualDialog, '物资名称')).toHaveTextContent('手工物资甲');
  expect(detailField(manualDialog, '物资摘要')).toHaveTextContent('手工物资甲');
  expect(within(manualDialog).queryByText('托盘号')).toBeNull();
  expect(detailField(manualDialog, '实收数量合计')).toHaveTextContent('4');
  expect(detailField(manualDialog, '实收人')).toHaveTextContent('receiver2');
  const manualSpec = within(manualDialog).getByTestId('prewarehouse-instock-specification');
  expect(manualSpec).toHaveTextContent('手工规格');
  expect(detailField(manualSpec, '实收数量')).toHaveTextContent('4');
  const manualReceipt = within(manualSpec).getByTestId('prewarehouse-instock-receipt');
  expect(detailField(manualReceipt, '登记方式')).toHaveTextContent('物资登记');
  expect(detailField(manualReceipt, '原始实收库位')).toHaveTextContent(LOCATION_B);
  expect(within(manualDialog).getByTestId('prewarehouse-label-photos-empty')).toHaveTextContent('无吊牌照片');
  expect(within(manualDialog).getByTestId('prewarehouse-instock-count-items-table'))
    .toHaveTextContent('手工原始描述');
});

test('F168 托盘对象详情只用 actual_storage_locations 显示多库位，规格收据与来源快照只读', async () => {
  render(routerTree());
  await waitForInitialLoad();
  fireEvent.click(within(rowFor('H-168-P')).getByRole('button', { name: '查看详情' }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('规格实收（2）');
  expect(detailField(dialog, '对象类型')).toHaveTextContent('托盘');
  expect(detailField(dialog, '托盘号')).toHaveTextContent('P-168-P');
  expect(detailField(dialog, '当前实际库位')).toHaveTextContent(`${LOCATION_B}、${LOCATION_C}`);
  expect(detailField(dialog, '实收人')).toHaveTextContent('收货员丙');
  expect(detailField(dialog, '实收时间')).toHaveTextContent('2026-12-24 12:00');
  expect(within(dialog).queryByText('未记录库位')).toBeNull();
  expect(within(dialog).queryByText('清点登记信息')).toBeNull();
  expect(within(dialog).queryByText('实收信息')).toBeNull();
  expect(within(dialog).queryByText('备注')).toBeNull();
  expect(within(dialog).queryByText('导入人')).toBeNull();
  expect(within(dialog).getAllByTestId('prewarehouse-label-photos-empty')).toHaveLength(2);

  const specifications = within(dialog).getAllByTestId('prewarehouse-instock-specification');
  expect(specifications).toHaveLength(2);
  expect(detailField(specifications[0], '实收数量')).toHaveTextContent('3');
  expect(detailField(specifications[0], '已出数量')).toHaveTextContent('3');
  expect(detailField(specifications[0], '剩余数量')).toHaveTextContent('0');
  expect(detailField(specifications[0], '原始实收库位')).toHaveTextContent(LOCATION_C);
  expect(detailField(specifications[1], '实收数量')).toHaveTextContent('2.5');
  expect(detailField(specifications[1], '已出数量')).toHaveTextContent('2.5');
  expect(detailField(specifications[1], '剩余数量')).toHaveTextContent('0');
  expect(detailField(specifications[1], '原始实收库位')).toHaveTextContent(LOCATION_B);

  const table = within(dialog).getByTestId('prewarehouse-instock-count-items-table');
  expect(within(table).getAllByRole('columnheader').map((node) => node.textContent)).toEqual([
    '物资名称', '图号', '物资规格', '原始描述', '单位', '清单数量', '送货单号', '来源',
  ]);
  expect(within(table).getAllByRole('row')).toHaveLength(3);
  expect(table).toHaveTextContent('托盘物资甲');
  expect(table).toHaveTextContent('托盘规格甲');
  expect(table).toHaveTextContent('D-168-P');
  expect(table).toHaveTextContent('托盘原始描述甲');
  expect(table).toHaveTextContent('3');
  expect(table).toHaveTextContent('托盘物资乙');
  expect(table).toHaveTextContent('托盘规格乙');
  expect(table).toHaveTextContent('2.5');
  expect(table).toHaveTextContent('来源丙.xlsx / 清单三 / 第 3 行');
  expect(within(table).queryByText('实收数量')).toBeNull();
  expect(dialog).not.toHaveTextContent('POISON');
});

test('F168 在库详情通过带登录态 API 取吊牌原图，Blob URL 显示后关闭 revoke，不公开图片地址', async () => {
  render(routerTree());
  await waitForInitialLoad();
  fireEvent.click(within(rowFor('H-168-A')).getByRole('button', { name: '查看详情' }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('规格实收（2）');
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

test('F231 在库详情失败弹窗内重试恢复；切换列筛选关闭旧详情并隔离迟到响应', async () => {
  render(routerTree());
  await waitForInitialLoad();
  server.detailFailures[OBJECT_DRAWING_ID] = 1;
  fireEvent.click(within(rowFor('H-168-A')).getByRole('button', { name: '查看详情' }));
  let dialog = await screen.findByRole('dialog');
  await waitFor(() => expect(within(dialog).getByRole('alert'))
    .toHaveTextContent('在库对象详情加载失败 → 请重试。'));
  fireEvent.click(within(dialog).getByRole('button', { name: '重试' }));
  await waitFor(() => expect(within(screen.getByRole('dialog')).getByText('规格实收（2）')).toBeInTheDocument());
  dialog = screen.getByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  const pending = deferred();
  server.override = (path) => (
    urlParts(path).pathname === `${OBJECTS_PATH}/${encodeURIComponent(OBJECT_MANUAL_ID)}`
      ? pending.promise
      : null
  );
  fireEvent.click(within(rowFor('H-168-B')).getByRole('button', { name: '查看详情' }));
  await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('正在加载在库对象详情…'));
  toggleOption('ship-no', 'H-168-A');
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).getAll('ship_no')).toEqual(['H-168-A']));
  fireEvent.click(screen.getByTestId('prewarehouse-instock-filter-ship-no-button'));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  pending.resolve(okJson(DETAIL_MANUAL));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByText('H-168-A')).toBeInTheDocument();
});
test('F168 在库详情 403/404 均显示本地可读错误，不泄露响应原文并可重试恢复', async () => {
  render(routerTree());
  await waitForInitialLoad();
  const guardedStatuses = [403, 404];
  server.override = (path, url) => {
    if (url.pathname.startsWith(`${OBJECTS_PATH}/`) && guardedStatuses.length > 0) {
      return errorJson({ error: 'raw-secret-token' }, guardedStatuses.shift());
    }
    return null;
  };
  fireEvent.click(within(rowFor('H-168-A')).getByRole('button', { name: '查看详情' }));
  let dialog = await screen.findByRole('dialog');
  await waitFor(() => expect(within(dialog).getByRole('alert'))
    .toHaveTextContent('在库对象详情加载失败 → 请重试。'));
  expect(within(dialog).getByRole('alert')).not.toHaveTextContent('raw-secret-token');
  fireEvent.click(within(dialog).getByRole('button', { name: '重试' }));
  await waitFor(() => expect(guardedStatuses).toHaveLength(0));
  dialog = screen.getByRole('dialog');
  await waitFor(() => expect(within(dialog).getByRole('alert'))
    .toHaveTextContent('在库对象详情加载失败 → 请重试。'));
  fireEvent.click(within(dialog).getByRole('button', { name: '重试' }));
  await within(dialog).findByText('规格实收（2）');
  expect(within(dialog).queryByRole('alert')).toBeNull();
  expect(dialog).toHaveTextContent('规格甲');
});

test('F168 切仓后旧仓慢响应不覆盖新仓，仓库为空显示空态；未选仓不发请求', async () => {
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
  expect(screen.queryByText('H-168-A')).toBeNull();
  expect(screen.getByTestId('prewarehouse-instock-empty')).toBeInTheDocument();

  cleanup();
  warehouseState.warehouseId = null;
  resetServer();
  render(routerTree());
  expect(screen.getByRole('heading', { name: '在库状态' })).toBeInTheDocument();
  expect(screen.getByText('未选择仓库 → 请先在顶部选择仓库。')).toBeInTheDocument();
  expect(getCalls).toHaveLength(0);
});

test('F231 英文界面显示精简主表列、对象类型、规格/收据/照片提示', async () => {
  await i18n.changeLanguage('en');
  render(routerTree());
  await waitForInitialLoad();
  expect(screen.getAllByRole('columnheader').map((node) => node.textContent)).toEqual([
    'Project / ship no.',
    'Pallet / Drawing no.',
    'Item name',
    'Material specification',
    'Remaining / received',
    'Current location',
    'Stock status',
    'Actions',
  ]);
  expect(rowFor('H-168-A')).toHaveTextContent('Drawing');
  expect(rowFor('H-168-A')).toHaveTextContent('D-168-A');
  expect(rowFor('H-168-A')).toHaveTextContent('规格甲、Specification not filled');
  expect(rowFor('H-168-A')).not.toHaveTextContent('P-168-1');
  expect(locationCard(LOCATION_A)).toHaveTextContent('1 objects · 2 source lines');
  fireEvent.click(within(rowFor('H-168-A')).getByRole('button', { name: 'View details' }));
  let dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('Specification receipts (2)');
  expect(detailField(dialog, 'Object type')).toHaveTextContent('Drawing');
  expect(within(dialog).getByText('Specification receipts (2)')).toBeInTheDocument();
  expect(detailField(dialog, 'Remaining quantity')).toHaveTextContent('9');
  expect(within(dialog).getByTestId('prewarehouse-instock-count-items-table'))
    .toHaveTextContent('Listed quantity');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Close', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.click(within(rowFor('H-168-N')).getByRole('button', { name: 'View details' }));
  dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('Specification receipts (1)');
  expect(detailField(dialog, 'Object type')).toHaveTextContent('Drawing');
  expect(within(dialog).queryByText('Pallet no.')).toBeNull();
  expect(within(dialog).getByTestId('prewarehouse-instock-specification')).toHaveTextContent(
    'Specification not filled',
  );
  expect(within(dialog).getByText('No label photos')).toBeInTheDocument();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Close', exact: true }));
  fireEvent.click(within(rowFor('H-168-P')).getByRole('button', { name: 'View details' }));
  dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('Specification receipts (2)');
  expect(detailField(dialog, 'Object type')).toHaveTextContent('Pallet');
  expect(detailField(dialog, 'Pallet no.')).toHaveTextContent('P-168-P');
  expect(within(dialog).getByTestId('prewarehouse-instock-count-items-table')).toBeInTheDocument();
  expect(dialog.textContent).not.toMatch(/Drawing group|Counting registration|Receipt information/);
});
test('F168 在库列表加载中显示加载态，不提前显示空对象；成功后显示行', async () => {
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
  expect(screen.queryByText('H-168-A')).toBeNull();

  pending.resolve(okJson({
    warehouse_id: 1,
    objects: server.objects.slice(0, 50),
    total: server.objects.length,
    limit: 50,
    offset: 0,
  }));
  await waitFor(() => expect(screen.getByText('H-168-A')).toBeInTheDocument());
  expect(screen.queryAllByText('正在加载在库对象…')).toHaveLength(0);
});

test('F231 列筛选项加载失败独立提示、不阻断列表，重试后恢复全部选项', async () => {
  server.failures.options = 1;
  render(routerTree());
  await waitForInitialLoad();
  const error = screen.getByTestId('prewarehouse-instock-filter-options-error');
  expect(error).toHaveTextContent('筛选可选项加载失败 → 请点击重试。');
  expect(screen.getByText('H-168-A')).toBeInTheDocument();
  fireEvent.click(within(error).getByRole('button', { name: '重试' }));
  await waitFor(() => expect(
    screen.queryByTestId('prewarehouse-instock-filter-options-error'),
  ).toBeNull());
  await waitFor(() => expect(screen.getByTestId('prewarehouse-instock-filter-import-id-button')).not.toBeDisabled());
  fireEvent.click(screen.getByTestId('prewarehouse-instock-filter-import-id-button'));
  expect(within(screen.getByTestId('prewarehouse-instock-filter-import-id-menu'))
    .getAllByRole('checkbox')).toHaveLength(3);
  expect(screen.getByText('H-168-A')).toBeInTheDocument();
});
test('F231 列多选即时生效、取消某列保持其他筛选与 offset', async () => {
  render(routerTree());
  await waitForInitialLoad();
  toggleOption('ship-no', 'H-168-A');
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).getAll('ship_no')).toEqual(['H-168-A']));
  expect(queryParams(listCalls().at(-1).path).get('offset')).toBe('0');
  fireEvent.click(screen.getByTestId('prewarehouse-instock-filter-ship-no-button'));
  toggleOption('delivery-note', 'DN-168-1');
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).getAll('delivery_note_no')).toEqual(['DN-168-1']));
  let params = queryParams(listCalls().at(-1).path);
  expect(params.getAll('ship_no')).toEqual(['H-168-A']);
  expect(params.get('offset')).toBe('0');
  const chip = Array.from(
    screen.getByTestId('prewarehouse-instock-active-filters').querySelectorAll('.prewarehouse-instock-chip'),
  ).find((node) => node.textContent.includes('DN-168-1'));
  fireEvent.click(within(chip).getByRole('button'));
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).has('delivery_note_no')).toBe(false));
  params = queryParams(listCalls().at(-1).path);
  expect(params.getAll('ship_no')).toEqual(['H-168-A']);
  expect(params.get('offset')).toBe('0');
  expect(screen.getByText('H-168-A')).toBeInTheDocument();
});
test('F231 筛选无匹配显示列表/汇总空态并可清除全部筛选恢复', async () => {
  render(routerTree());
  await waitForInitialLoad();
  toggleOption('drawing-no', 'D-168-A');
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).getAll('drawing_no')).toEqual(['D-168-A']));
  toggleOption('item-name', '手工物资甲');
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).getAll('item_name')).toEqual(['手工物资甲']));
  await waitFor(() => expect(screen.getByText('没有符合条件的在库对象。')).toBeInTheDocument());
  expect(screen.getByText('当前筛选下没有库位情况。')).toBeInTheDocument();
  expect(screen.queryByTestId('prewarehouse-location-grid')).toBeNull();
  expect(screen.queryByText('H-168-A')).toBeNull();
  fireEvent.click(screen.getByTestId('prewarehouse-instock-clear-filters'));
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).has('drawing_no')).toBe(false));
  expect(queryParams(listCalls().at(-1).path).has('item_name')).toBe(false);
  await waitFor(() => expect(screen.getByText('H-168-A')).toBeInTheDocument());
  expect(screen.getByTestId('prewarehouse-location-grid')).toBeInTheDocument();
});
test('F168 has_pallet=true 只保留 PALLET 对象，DRAWING/MANUAL 不冒充托盘', async () => {
  render(routerTree());
  await waitForInitialLoad();
  fireEvent.change(screen.getByLabelText('是否有托盘'), { target: { value: 'true' } });
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).get('has_pallet')).toBe('true'));
  await waitFor(() => expect(screen.queryByText('H-168-N')).toBeNull());
  await waitFor(() => expect(screen.queryByText('H-168-A')).toBeNull());
  expect(screen.queryByText('H-168-B')).toBeNull();
  expect(screen.getByText('H-168-P')).toBeInTheDocument();
  const filteredSummary = callsFor(LOCATIONS_PATH).at(-1);
  expect(queryParams(filteredSummary.path).get('has_pallet')).toBe('true');
  expect(queryParams(filteredSummary.path).has('actual_storage_location')).toBe(false);
});

test('F231 导入ID 选项一次取全量去重，不再逐页翻 200 条在库对象', async () => {
  const many = Array.from({ length: 205 }, (_, index) => ({
    ...OBJECT_LEGACY,
    object_id: `facet-object-${String(index).padStart(3, '0')}`,
    group_id: `facet-group-${index}`,
    ship_no: `H-FACET-${String(index).padStart(3, '0')}`,
    pallet_no: `P-FACET-${String(index).padStart(3, '0')}`,
    pallet_nos: undefined,
    import_ids: [index % 2 === 0 ? IMPORT_3 : IMPORT_2],
    sources: [index % 2 === 0 ? SOURCE_OLD : SOURCE_2],
  }));
  server.objects = many;
  render(routerTree());
  await waitForInitialLoad();
  expect(filterOptionsCalls()).toHaveLength(1);
  expect(callsFor(OBJECTS_PATH).some(({ path }) => queryParams(path).get('limit') === '200')).toBe(false);
  fireEvent.click(screen.getByTestId('prewarehouse-instock-filter-import-id-button'));
  const labels = within(screen.getByTestId('prewarehouse-instock-filter-import-id-menu'))
    .getAllByRole('checkbox').map((node) => node.getAttribute('aria-label'));
  expect(labels).toEqual([IMPORT_2, IMPORT_3]);
  expect(screen.getAllByRole('button', { name: '查看详情' })).toHaveLength(50);
});
test('F231 前一筛选慢响应迟到不覆盖当前结果，且旧清点与旧接口请求不出现', async () => {
  render(routerTree());
  await waitForInitialLoad();
  const pending = deferred();
  let captured = false;
  server.override = (path, url) => {
    if (url.pathname === OBJECTS_PATH
      && url.searchParams.get('limit') === '50'
      && url.searchParams.getAll('ship_no').join(',') === 'H-168-A'
      && !captured) {
      captured = true;
      return pending.promise;
    }
    return null;
  };
  toggleOption('ship-no', 'H-168-A');
  await waitFor(() => expect(captured).toBe(true));
  toggleOption('ship-no', 'H-168-A');
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).has('ship_no')).toBe(false));
  toggleOption('ship-no', 'H-168-B');
  await waitFor(() => expect(queryParams(listCalls().at(-1).path).getAll('ship_no')).toEqual(['H-168-B']));
  fireEvent.click(screen.getByTestId('prewarehouse-instock-filter-ship-no-button'));
  await waitFor(() => expect(screen.getByText('H-168-B')).toBeInTheDocument());
  expect(screen.queryByText('H-168-A')).toBeNull();
  pending.resolve(okJson({
    warehouse_id: 1,
    objects: [OBJECT_DRAWING],
    total: 1,
    limit: 50,
    offset: 0,
  }));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(screen.getByText('H-168-B')).toBeInTheDocument();
  expect(screen.queryByText('H-168-A')).toBeNull();
  expect(getCalls.some(({ path }) => /\/shipyard\/prewarehouse\/(counting|drawing-counting\/sessions|pools|pallet-groups|receipts|exceptions)/.test(path))).toBe(false);
});
test('F168 连续打开不同对象详情时，较早的迟到详情响应不得覆盖后打开的对象', async () => {
  render(routerTree());
  await waitForInitialLoad();
  const pending = deferred();
  server.override = (path, url) => (
    url.pathname === `${OBJECTS_PATH}/${encodeURIComponent(OBJECT_DRAWING_ID)}`
      ? pending.promise
      : null
  );
  fireEvent.click(within(rowFor('H-168-A')).getByRole('button', { name: '查看详情' }));
  await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('正在加载在库对象详情…'));
  fireEvent.click(within(rowFor('H-168-B')).getByRole('button', { name: '查看详情' }));
  await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('物资登记'));
  const manualDialog = screen.getByRole('dialog');
  expect(detailField(manualDialog, '物资名称')).toHaveTextContent(OBJECT_MANUAL.item_name);

  pending.resolve(okJson(DETAIL_DRAWING));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  const visibleDialog = screen.getByRole('dialog');
  expect(visibleDialog).toHaveTextContent('物资登记');
  expect(visibleDialog).not.toHaveTextContent(OBJECT_DRAWING.drawing_no);
  expect(visibleDialog).not.toHaveTextContent('H-168-A');
  expect(detailField(visibleDialog, '物资名称')).toHaveTextContent(OBJECT_MANUAL.item_name);
});

test('F231 在库主表显示剩余/实收与状态，详情保留三项数量与规格明细，库位汇总只有实收', async () => {
  render(routerTree());
  await waitForInitialLoad();
  const drawingRow = rowFor('H-168-A');
  expect(drawingRow).toHaveTextContent('规格甲、未填规格');
  expect(drawingRow).toHaveTextContent('11.5/12.5');
  expect(drawingRow).toHaveTextContent('部分物资已出');
  expect(within(drawingRow).queryByTestId('prewarehouse-instock-summary-spec')).toBeNull();
  const manualRow = rowFor('H-168-B');
  expect(manualRow).toHaveTextContent('4/4');
  expect(manualRow).toHaveTextContent('在库');
  const palletRow = rowFor('H-168-P');
  expect(palletRow).toHaveTextContent('0/5.5');
  expect(palletRow).toHaveTextContent('已出库');
  const locationGrid = screen.getByTestId('prewarehouse-location-grid');
  expect(locationGrid).not.toHaveTextContent(/剩余|已出|部分物资已出|已出库|库存状态/);
  expect(locationCard(LOCATION_A)).toHaveTextContent('实收数量合计 12.5');
  fireEvent.click(within(drawingRow).getByRole('button', { name: '查看详情' }));
  let dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('规格实收（2）');
  expect(detailField(dialog, '实收数量合计')).toHaveTextContent('12.5');
  expect(detailField(dialog, '已出数量合计')).toHaveTextContent('1');
  expect(detailField(dialog, '剩余数量合计')).toHaveTextContent('11.5');
  expect(detailField(dialog, '剩余/实收')).toHaveTextContent('11.5/12.5');
  expect(detailField(dialog, '库存状态')).toHaveTextContent('部分物资已出');
  let specifications = within(dialog).getAllByTestId('prewarehouse-instock-specification');
  expect(detailField(specifications[0], '实收数量')).toHaveTextContent('10');
  expect(detailField(specifications[0], '已出数量')).toHaveTextContent('1');
  expect(detailField(specifications[0], '剩余数量')).toHaveTextContent('9');
  expect(detailField(specifications[0], '剩余/实收')).toHaveTextContent('9/10');
  expect(detailField(specifications[0], '库存状态')).toHaveTextContent('部分物资已出');
  expect(detailField(specifications[1], '剩余/实收')).toHaveTextContent('2.5/2.5');
  expect(detailField(specifications[1], '库存状态')).toHaveTextContent('在库');
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.click(within(palletRow).getByRole('button', { name: '查看详情' }));
  dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('规格实收（2）');
  expect(detailField(dialog, '已出数量合计')).toHaveTextContent('5.5');
  expect(detailField(dialog, '剩余数量合计')).toHaveTextContent('0');
  expect(detailField(dialog, '剩余/实收')).toHaveTextContent('0/5.5');
  expect(detailField(dialog, '库存状态')).toHaveTextContent('已出库');
  specifications = within(dialog).getAllByTestId('prewarehouse-instock-specification');
  expect(detailField(specifications[0], '剩余/实收')).toHaveTextContent('0/3');
  expect(detailField(specifications[0], '库存状态')).toHaveTextContent('已出库');
  expect(detailField(specifications[1], '剩余/实收')).toHaveTextContent('0/2.5');
  expect(detailField(specifications[1], '已出数量')).toHaveTextContent('2.5');
  expect(detailField(specifications[1], '剩余数量')).toHaveTextContent('0');
  expect(api.post).not.toHaveBeenCalled();
});
test('F231 未出库规格按后端值显示 7/7 在库，详情仍显示后端三项数量', async () => {
  const objectSeven = {
    ...OBJECT_MANUAL,
    specification_count: 1,
    specifications: [{
      material_spec: '规格七',
      actual_quantity: '7.0000',
      outbound_quantity: '0.0000',
      remaining_quantity: '7.0000',
      stock_status: 'IN_STOCK',
    }],
    actual_quantity_total: '7.0000',
    outbound_quantity_total: '0.0000',
    remaining_quantity_total: '7.0000',
    stock_status: 'IN_STOCK',
  };
  const detailSeven = {
    ...DETAIL_MANUAL,
    object: objectSeven,
    specifications: [{
      ...DETAIL_MANUAL.specifications[0],
      material_spec: '规格七',
      actual_quantity: '7.0000',
      outbound_quantity: '0.0000',
      remaining_quantity: '7.0000',
      stock_status: 'IN_STOCK',
    }],
  };
  server.objects = [objectSeven];
  server.details = { [objectSeven.object_id]: detailSeven };
  render(routerTree());
  await waitForInitialLoad();
  const row = rowFor('H-168-B');
  expect(row).toHaveTextContent('7/7');
  expect(row).toHaveTextContent('在库');
  expect(row).not.toHaveTextContent('实收 7 · 已出 0 · 剩余 7');
  expect(row).not.toHaveTextContent('POISON');
  expect(locationCard(LOCATION_B)).toHaveTextContent('实收数量合计 7');
  expect(screen.getByTestId('prewarehouse-location-grid')).not.toHaveTextContent(/剩余|已出|库存状态/);
  fireEvent.click(within(row).getByRole('button', { name: '查看详情' }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('规格实收（1）');
  const specification = within(dialog).getByTestId('prewarehouse-instock-specification');
  expect(detailField(specification, '实收数量')).toHaveTextContent('7');
  expect(detailField(specification, '已出数量')).toHaveTextContent('0');
  expect(detailField(specification, '剩余数量')).toHaveTextContent('7');
  expect(detailField(specification, '剩余/实收')).toHaveTextContent('7/7');
});

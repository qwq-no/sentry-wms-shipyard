import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { useEffect } from 'react';
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from 'react-router-dom';
import { beforeEach, expect, test, vi } from 'vitest';

vi.mock('../api.js', () => ({
  api: {
    get: vi.fn(),
    postForm: vi.fn(),
  },
}));

const warehouseState = vi.hoisted(() => ({ warehouseId: 1 }));
vi.mock('../warehouse.jsx', () => ({
  useWarehouse: () => ({ warehouseId: warehouseState.warehouseId }),
}));

const authState = vi.hoisted(() => ({ user: { role: 'ADMIN' } }));
vi.mock('../auth.jsx', () => ({
  useAuth: () => ({ user: authState.user }),
}));

import i18n from '../i18n/index.js';
import { api } from '../api.js';
import Sidebar from '../components/Sidebar.jsx';
import ShipyardPrewarehouseLocations from '../pages/ShipyardPrewarehouseLocations.jsx';

const ROUTE = '/shipyard-prewarehouse/locations';
const OBJECTS_PATH = '/shipyard/prewarehouse/in-stock-objects';
const LOCATIONS_PATH = '/shipyard/prewarehouse/in-stock-locations';

const LOCATION_A = 'A-01 / RACK-1';
const LOCATION_B = 'B-02';
const IMPORT_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const IMPORT_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const IMPORT_3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OBJECT_A_ID = '11111111-1111-4111-8111-111111111111';
const OBJECT_B_ID = '22222222-2222-4222-8222-222222222222';
const OBJECT_C_ID = '33333333-3333-4333-8333-333333333333';

const OBJECT_A = {
  object_type: 'PALLET_GROUP',
  object_id: OBJECT_A_ID,
  group_id: OBJECT_A_ID,
  has_pallet: true,
  ship_no: 'H-144-A',
  pallet_no: 'P-144-A',
  actual_storage_location: LOCATION_A,
  item_count: 2,
  actual_quantity_total: '5.5000',
  item_names: ['钢管甲', '法兰乙'],
  received_at: '2026-12-24T12:00:00',
  received_by: '收货员甲',
  import_id: IMPORT_1,
  source_file_name: '到货清单-甲.xlsx',
  listed_quantity_total: '9876.5432',
  difference_quantity_total: '8765.4321',
  inventory_quantity_total: '7654.3210',
  outbound_quantity_total: '6543.2100',
};

const OBJECT_B = {
  ...OBJECT_A,
  object_id: OBJECT_B_ID,
  group_id: OBJECT_B_ID,
  ship_no: 'H-144-B',
  pallet_no: 'P-144-B',
  actual_storage_location: LOCATION_B,
  item_count: 1,
  actual_quantity_total: '2.2500',
  item_names: ['钢板乙'],
  import_id: IMPORT_2,
  source_file_name: '到货清单-乙.xlsx',
  listed_quantity_total: '0.0000',
  difference_quantity_total: '0.0000',
  inventory_quantity_total: '0.0000',
  outbound_quantity_total: '0.0000',
};

const OBJECT_C = {
  ...OBJECT_A,
  object_id: OBJECT_C_ID,
  group_id: OBJECT_C_ID,
  ship_no: 'H-144-C',
  pallet_no: 'P-144-C',
  actual_storage_location: null,
  item_count: 1,
  actual_quantity_total: '4.1250',
  item_names: ['螺栓丙'],
  import_id: IMPORT_3,
  source_file_name: '到货清单-丙.xlsx',
  listed_storage_location: 'EXCEL-SOURCE-SHOULD-NOT-SHOW',
  listed_quantity_total: '1.0000',
  difference_quantity_total: '0.0000',
  inventory_quantity_total: '0.0000',
  outbound_quantity_total: '0.0000',
};

const LOCATION_ROWS = [
  {
    actual_storage_location: LOCATION_A,
    object_count: 1,
    item_count: 2,
    actual_quantity_total: '5.5000',
    inventory_quantity_total: '7777.0000',
  },
  {
    actual_storage_location: LOCATION_B,
    object_count: 1,
    item_count: 1,
    actual_quantity_total: '2.2500',
    difference_quantity_total: '5555.0000',
  },
  {
    actual_storage_location: null,
    object_count: 1,
    item_count: 1,
    actual_quantity_total: '4.1250',
  },
];

const ITEM_A1 = {
  item_id: 'aaaaaaaa-0000-4000-8000-000000000001',
  group_id: OBJECT_A_ID,
  source_row_no: 2,
  drawing_no: 'D-144-A1',
  item_name: '钢管甲',
  unit: '件',
  actual_quantity: '3.5000',
  delivery_note_no: 'DN-144-1',
  po_no: 'PO-144-1',
  po_line_no: '10',
  change_order_no: 'CO-144-1',
  supplier: '供应商甲',
  receipt_date: '2026-12-23',
  remark: '备注甲',
  listed_quantity: '4321.1234',
  difference_quantity: '888.4321',
  inventory_quantity: '777.4321',
  outbound_quantity: '666.4321',
};

const ITEM_A2 = {
  ...ITEM_A1,
  item_id: 'aaaaaaaa-0000-4000-8000-000000000002',
  source_row_no: 3,
  drawing_no: 'D-144-A2',
  item_name: '法兰乙',
  unit: '套',
  actual_quantity: '2.0000',
  delivery_note_no: 'DN-144-2',
  po_no: 'PO-144-2',
  po_line_no: '20',
  change_order_no: null,
  supplier: '供应商乙',
  receipt_date: '2026-12-22',
  remark: '',
  listed_quantity: '3000.0000',
  difference_quantity: '0.0000',
  inventory_quantity: '0.0000',
  outbound_quantity: '0.0000',
};

const DETAIL_A = {
  object: OBJECT_A,
  receipt: {
    receipt_id: 'aaaaaaaa-1111-4111-8111-111111111111',
    group_id: OBJECT_A_ID,
    warehouse_id: 1,
    received_by: '收货员甲',
    received_at: '2026-12-24T12:00:00',
    note: '已验收',
    actual_storage_location: LOCATION_A,
  },
  source: {
    import_id: IMPORT_1,
    source_file_name: '到货清单-甲.xlsx',
    source_sheet_name: '交货明细',
    imported_by: '导入员甲',
    imported_at: '2026-12-24T09:30:00',
  },
  items: [ITEM_A1, ITEM_A2],
};

const DETAIL_B = {
  object: OBJECT_B,
  receipt: {
    ...DETAIL_A.receipt,
    receipt_id: 'bbbbbbbb-1111-4111-8111-111111111111',
    group_id: OBJECT_B_ID,
    received_by: '收货员乙',
    received_at: '2026-12-24T13:00:00',
    note: '',
    actual_storage_location: LOCATION_B,
  },
  source: {
    import_id: IMPORT_2,
    source_file_name: '到货清单-乙.xlsx',
    source_sheet_name: '交货明细',
    imported_by: '导入员乙',
    imported_at: '2026-12-24T10:00:00',
  },
  items: [{
    ...ITEM_A1,
    item_id: 'bbbbbbbb-0000-4000-8000-000000000001',
    group_id: OBJECT_B_ID,
    drawing_no: 'D-144-B1',
    item_name: '钢板乙',
    unit: '张',
    actual_quantity: '2.2500',
    delivery_note_no: 'DN-144-B',
    po_no: null,
    po_line_no: null,
    change_order_no: null,
    supplier: '供应商乙',
    remark: '',
  }],
};

const DETAIL_C = {
  object: OBJECT_C,
  receipt: {
    ...DETAIL_A.receipt,
    receipt_id: 'cccccccc-1111-4111-8111-111111111111',
    group_id: OBJECT_C_ID,
    received_by: '收货员丙',
    received_at: '2026-12-24T14:00:00',
    note: null,
    actual_storage_location: null,
  },
  source: {
    import_id: IMPORT_3,
    source_file_name: '到货清单-丙.xlsx',
    source_sheet_name: '交货明细',
    imported_by: '导入员丙',
    imported_at: '2026-12-24T11:00:00',
  },
  items: [{
    ...ITEM_A1,
    item_id: 'cccccccc-0000-4000-8000-000000000001',
    group_id: OBJECT_C_ID,
    drawing_no: 'D-144-C1',
    item_name: '螺栓丙',
    unit: '盒',
    actual_quantity: '4.1250',
    delivery_note_no: 'DN-144-C',
    po_no: 'PO-144-C',
    po_line_no: '30',
    change_order_no: null,
    supplier: '供应商丙',
    remark: '',
  }],
};

let currentLocation;
let navigatorRef;
let server;

function RouterProbe() {
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    currentLocation = location;
    navigatorRef = navigate;
  }, [location, navigate]);
  return null;
}

function routerTree(initialEntry = ROUTE) {
  return (
    <MemoryRouter initialEntries={[initialEntry]}>
      <RouterProbe />
      <Routes>
        <Route
          path="/shipyard-prewarehouse/locations"
          element={<ShipyardPrewarehouseLocations />}
        />
        <Route
          path="/shipyard-prewarehouse"
          element={<h1>前置仓到货</h1>}
        />
      </Routes>
    </MemoryRouter>
  );
}

function okJson(data, status = 200) {
  return Promise.resolve({
    ok: true,
    status,
    json: () => Promise.resolve(data),
  });
}

function errorJson(data, status = 500) {
  return Promise.resolve({
    ok: false,
    status,
    json: () => Promise.resolve(data),
  });
}

function urlParts(path) {
  return new URL(path, 'http://localhost');
}

function callsFor(pathname) {
  return server.calls.filter((path) => urlParts(path).pathname === pathname);
}

function listCalls() {
  return callsFor(OBJECTS_PATH).filter((path) => urlParts(path).searchParams.get('limit') === '50');
}

function facetCalls() {
  return callsFor(OBJECTS_PATH).filter((path) => urlParts(path).searchParams.get('limit') === '200');
}

function takeFailure(name) {
  const remaining = server.failures[name] || 0;
  if (remaining <= 0) return false;
  server.failures[name] = remaining - 1;
  return true;
}

function objectsForWarehouse(warehouseId) {
  if (server.objectsByWarehouse && Object.hasOwn(server.objectsByWarehouse, warehouseId)) {
    return server.objectsByWarehouse[warehouseId];
  }
  return warehouseId === '1' ? server.objects : [];
}

function handleDefaultGet(path) {
  const url = urlParts(path);
  const pathname = url.pathname;

  if (pathname === OBJECTS_PATH) {
    const warehouseId = url.searchParams.get('warehouse_id') || '';
    const limit = Number(url.searchParams.get('limit') || '0');
    const offset = Number(url.searchParams.get('offset') || '0');
    if (limit === 200) {
      if (takeFailure('imports')) return errorJson({ error: 'temporary_failure' });
      if (server.importFacetPages) {
        const page = server.importFacetPages[offset];
        if (!page) return errorJson({ error: 'missing_facet_page' });
        return okJson({
          warehouse_id: Number(warehouseId),
          objects: page.objects,
          total: page.total,
          limit,
          offset,
        });
      }
      const allObjects = objectsForWarehouse(warehouseId);
      return okJson({
        warehouse_id: Number(warehouseId),
        objects: allObjects.slice(offset, offset + limit),
        total: allObjects.length,
        limit,
        offset,
      });
    }
    if (takeFailure('list')) return errorJson({ error: 'temporary_failure' });

    let objects = objectsForWarehouse(warehouseId);
    const selectedLocations = url.searchParams.getAll('actual_storage_location');
    const locationMissing = url.searchParams.get('location_missing') === 'true';
    if (selectedLocations.length > 0 || locationMissing) {
      objects = objects.filter((object) => (
        selectedLocations.includes(object.actual_storage_location)
        || (locationMissing && object.actual_storage_location === null)
      ));
    }
    const importIds = url.searchParams.getAll('import_id');
    if (importIds.length > 0) {
      objects = objects.filter((object) => importIds.includes(object.import_id));
    }
    const hasPallet = url.searchParams.get('has_pallet');
    if (hasPallet === 'true') objects = objects.filter((object) => object.has_pallet === true);
    if (hasPallet === 'false') objects = [];
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    if (q) {
      objects = objects.filter((object) => {
        const details = server.details[object.object_id];
        const drawingNos = (details?.items || []).map((item) => item.drawing_no || '');
        return [object.ship_no, object.pallet_no, ...(object.item_names || []), ...drawingNos]
          .some((value) => String(value || '').toLowerCase().includes(q));
      });
    }
    const notes = url.searchParams.getAll('delivery_note_no');
    if (notes.length > 0) {
      const matchingIds = new Set();
      for (const detail of Object.values(server.details)) {
        if (detail.items.some((item) => notes.includes(item.delivery_note_no))) {
          matchingIds.add(detail.object.object_id);
        }
      }
      objects = objects.filter((object) => matchingIds.has(object.object_id));
    }
    return okJson({
      warehouse_id: Number(warehouseId),
      objects: objects.slice(offset, offset + limit),
      total: objects.length,
      limit,
      offset,
    });
  }

  if (pathname === LOCATIONS_PATH) {
    const warehouseId = url.searchParams.get('warehouse_id') || '';
    const hasNonLocationFilter = ['q', 'delivery_note_no', 'import_id', 'has_pallet']
      .some((key) => url.searchParams.has(key));
    if (hasNonLocationFilter) {
      if (takeFailure('summary')) return errorJson({ error: 'temporary_failure' });
      let locations = server.summaryLocations;
      if (url.searchParams.get('has_pallet') === 'false') locations = [];
      return okJson({
        warehouse_id: Number(warehouseId),
        locations,
        total: locations.length,
      });
    }
    if (takeFailure('baseline')) return errorJson({ error: 'temporary_failure' });
    return okJson({
      warehouse_id: Number(warehouseId),
      locations: server.baselineLocations,
      total: server.baselineLocations.length,
    });
  }

  if (pathname.startsWith(`${OBJECTS_PATH}/`)) {
    const objectId = decodeURIComponent(pathname.slice(OBJECTS_PATH.length + 1));
    if ((server.detailFailures[objectId] || 0) > 0) {
      server.detailFailures[objectId] -= 1;
      return errorJson({ error: 'temporary_failure' });
    }
    const detail = server.details[objectId];
    if (!detail) return errorJson({ error: 'prewarehouse_pallet_not_found' }, 404);
    return okJson(detail);
  }

  throw new Error(`Unexpected api.get call: ${path}`);
}

function resetServer() {
  server = {
    objects: [OBJECT_A, OBJECT_B, OBJECT_C],
    summaryLocations: LOCATION_ROWS,
    baselineLocations: LOCATION_ROWS,
    importFacetPages: null,
    details: {
      [OBJECT_A_ID]: DETAIL_A,
      [OBJECT_B_ID]: DETAIL_B,
      [OBJECT_C_ID]: DETAIL_C,
    },
    failures: {},
    detailFailures: {},
    override: null,
    calls: [],
    objectsByWarehouse: null,
  };
  api.get.mockImplementation((path) => {
    server.calls.push(path);
    const url = urlParts(path);
    if (server.override) {
      const result = server.override(path, url);
      if (result !== undefined && result !== null) return result;
    }
    return handleDefaultGet(path);
  });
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

async function navigateTo(to) {
  await act(async () => {
    navigatorRef(to);
  });
}

function queryParams(path) {
  return urlParts(path).searchParams;
}

beforeEach(async () => {
  vi.clearAllMocks();
  warehouseState.warehouseId = 1;
  authState.user = { role: 'ADMIN' };
  currentLocation = null;
  navigatorRef = null;
  resetServer();
  await i18n.changeLanguage('zh-CN');
  api.postForm.mockResolvedValue(okJson({}, 201));
});

test('首屏请求四个 B143 只读视图并显示库位卡、在库对象字段与实收数量', async () => {
  render(routerTree());
  await waitForInitialLoad();

  expect(screen.getByRole('heading', { name: '在库状态' })).toBeInTheDocument();
  await waitFor(() => expect(server.calls).toHaveLength(4));
  expect(server.calls).toEqual([
    `${OBJECTS_PATH}?warehouse_id=1&limit=50&offset=0`,
    `${LOCATIONS_PATH}?warehouse_id=1`,
    `${LOCATIONS_PATH}?warehouse_id=1`,
    `${OBJECTS_PATH}?warehouse_id=1&limit=200&offset=0`,
  ]);
  expect(server.calls.some((path) => path.includes('storage-locations'))).toBe(false);
  expect(server.calls.some((path) => path.includes('/pallet-groups'))).toBe(false);
  expect(api.get).toHaveBeenCalledTimes(4);

  const cards = screen.getAllByTestId('prewarehouse-location-card');
  expect(cards).toHaveLength(3);
  expect(cards[0]).toHaveAttribute('aria-pressed', 'false');
  expect(cards[0]).toHaveTextContent(LOCATION_A);
  expect(cards[0]).toHaveTextContent('有货');
  expect(cards[0]).toHaveTextContent('1 个对象 · 2 条物资');
  expect(cards[0]).toHaveTextContent('实收数量合计 5.5');
  expect(cards[1]).toHaveTextContent('实收数量合计 2.25');
  expect(cards[2]).toHaveTextContent('未记录库位');
  expect(cards[2]).toHaveTextContent('实收数量合计 4.125');
  expect(screen.getByTestId('prewarehouse-location-grid')).not.toHaveTextContent('容量');
  expect(screen.getByTestId('prewarehouse-location-grid')).not.toHaveTextContent('占用率');
  expect(screen.getByTestId('prewarehouse-location-grid')).not.toHaveTextContent('%');

  expect(screen.getAllByRole('columnheader').map((node) => node.textContent)).toEqual([
    '工程号（船号）',
    '托盘号',
    '当前实际库位',
    '物资摘要',
    '物资条数',
    '实收数量合计',
  ]);
  const rowA = screen.getByText('P-144-A').closest('tr');
  expect(rowA).toHaveTextContent('H-144-A');
  expect(rowA).toHaveTextContent(LOCATION_A);
  expect(rowA).toHaveTextContent('钢管甲、法兰乙');
  expect(rowA).toHaveTextContent('5.5');
  expect(within(rowA).getByRole('button', { name: '查看详情' })).toBeInTheDocument();
  expect(screen.getAllByRole('button', { name: '查看详情' })).toHaveLength(3);

  const rowC = screen.getByText('P-144-C').closest('tr');
  expect(rowC).toHaveTextContent('未记录库位');
  expect(rowC).not.toHaveTextContent('EXCEL-SOURCE-SHOULD-NOT-SHOW');
  const pageText = screen.getByTestId('prewarehouse-locations-page').textContent;
  for (const legacy of ['9876.5432', '8765.4321', '7654.321', '6543.21', '7777', '5555']) {
    expect(pageText).not.toContain(legacy);
  }
  expect(pageText).not.toMatch(/应收|差异|库存数量|库存合计|累计出库/);
});

test('库位卡支持多选、取消与 URL 重复参数，库位选择不重取库位汇总', async () => {
  render(routerTree());
  await waitForInitialLoad();
  server.calls = [];

  const allCards = () => screen.getAllByTestId('prewarehouse-location-card');
  const cardA = allCards()[0];
  fireEvent.click(allCards()[0]);
  await waitFor(() => expect(queryParams(server.calls.at(-1)).getAll('actual_storage_location'))
    .toEqual([LOCATION_A]));
  expect(new URLSearchParams(currentLocation.search).getAll('actual_storage_location'))
    .toEqual([LOCATION_A]);
  await waitFor(() => expect(screen.getByText('P-144-A')).toBeInTheDocument());
  expect(screen.queryByText('P-144-B')).toBeNull();
  expect(cardA).toHaveAttribute('aria-pressed', 'true');
  expect(cardA).toHaveClass('is-selected');
  expect(within(cardA).getByText('✓ 已选')).toBeInTheDocument();
  expect(server.calls.filter((path) => path.includes(LOCATIONS_PATH))).toHaveLength(0);
  expect(listCalls()).toHaveLength(1);
  expect(queryParams(listCalls()[0]).getAll('actual_storage_location')).toEqual([LOCATION_A]);

  fireEvent.click(allCards()[1]);
  await waitFor(() => expect(new URLSearchParams(currentLocation.search)
    .getAll('actual_storage_location')).toEqual([LOCATION_A, LOCATION_B]));
  await waitFor(() => expect(screen.getByText('P-144-A')).toBeInTheDocument());
  expect(screen.getByText('P-144-B')).toBeInTheDocument();
  expect(screen.queryByText('P-144-C')).toBeNull();
  const multiCall = listCalls().at(-1);
  expect(urlParts(multiCall).search.match(/actual_storage_location=/g)).toHaveLength(2);
  expect(queryParams(multiCall).getAll('actual_storage_location'))
    .toEqual([LOCATION_A, LOCATION_B]);
  expect(queryParams(multiCall).get('location_missing')).toBeNull();
  expect(server.calls.filter((path) => path.includes(LOCATIONS_PATH))).toHaveLength(0);

  fireEvent.click(allCards()[0]);
  await waitFor(() => expect(new URLSearchParams(currentLocation.search)
    .getAll('actual_storage_location')).toEqual([LOCATION_B]));
  await waitFor(() => expect(screen.getByText('P-144-B')).toBeInTheDocument());
  expect(screen.queryByText('P-144-A')).toBeNull();
  expect(queryParams(listCalls().at(-1)).getAll('actual_storage_location'))
    .toEqual([LOCATION_B]);
  expect(server.calls.some((path) => path.includes(LOCATIONS_PATH))).toBe(false);

  fireEvent.click(allCards().find((node) => node.textContent.includes(LOCATION_B)));
  await waitFor(() => expect(currentLocation.search).toBe(''));
  await waitFor(() => expect(screen.getByText('P-144-A')).toBeInTheDocument());
  expect(screen.getByText('P-144-C')).toBeInTheDocument();
  expect(queryParams(listCalls().at(-1)).getAll('actual_storage_location')).toEqual([]);
});

test('URL 恢复全部有效筛选并忽略非法布尔/UUID，清除后以 offset 0 重取', async () => {
  const params = new URLSearchParams();
  params.set('q', '  H-144  ');
  params.append('actual_storage_location', LOCATION_A);
  params.append('actual_storage_location', LOCATION_B);
  params.set('location_missing', 'true');
  params.append('delivery_note_no', ' DN-144-1 ');
  params.set('import_id', IMPORT_1.toUpperCase());
  params.set('has_pallet', 'true');
  render(routerTree(`${ROUTE}?${params.toString()}`));
  await waitForInitialLoad();

  const restored = listCalls().at(-1);
  const restoredParams = queryParams(restored);
  expect(restoredParams.get('q')).toBe('H-144');
  expect(restoredParams.getAll('actual_storage_location')).toEqual([LOCATION_A, LOCATION_B]);
  expect(restoredParams.get('location_missing')).toBe('true');
  expect(restoredParams.getAll('delivery_note_no')).toEqual(['DN-144-1']);
  expect(restoredParams.getAll('import_id')).toEqual([IMPORT_1]);
  expect(restoredParams.get('has_pallet')).toBe('true');
  expect(restoredParams.get('offset')).toBe('0');
  expect(restoredParams.get('limit')).toBe('50');

  const filteredSummaryCalls = callsFor(LOCATIONS_PATH)
    .filter((path) => urlParts(path).searchParams.has('q'));
  expect(filteredSummaryCalls).toHaveLength(1);
  const summaryParams = queryParams(filteredSummaryCalls[0]);
  expect(summaryParams.get('q')).toBe('H-144');
  expect(summaryParams.getAll('delivery_note_no')).toEqual(['DN-144-1']);
  expect(summaryParams.getAll('import_id')).toEqual([IMPORT_1]);
  expect(summaryParams.get('has_pallet')).toBe('true');
  expect(summaryParams.has('actual_storage_location')).toBe(false);
  expect(summaryParams.has('location_missing')).toBe(false);

  const baselineCall = callsFor(LOCATIONS_PATH).find((path) => (
    [...urlParts(path).searchParams.keys()].length === 1
  ));
  expect(baselineCall).toBe(`${LOCATIONS_PATH}?warehouse_id=1`);
  expect(facetCalls()).toHaveLength(1);
  expect(facetCalls()[0]).toBe(`${OBJECTS_PATH}?warehouse_id=1&limit=200&offset=0`);

  expect(screen.getByLabelText('关键词')).toHaveValue('H-144');
  expect(screen.getByLabelText('是否有托盘')).toHaveValue('true');
  expect(screen.getAllByTestId('prewarehouse-location-option')
    .find((button) => button.textContent.includes(LOCATION_A))).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getAllByTestId('prewarehouse-location-option')
    .find((button) => button.textContent.includes(LOCATION_B))).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getAllByTestId('prewarehouse-location-option')
    .find((button) => button.textContent.includes('未记录库位'))).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByRole('button', { name: '移除送货单 DN-144-1' })).toBeInTheDocument();
  const importOption = screen.getAllByTestId('prewarehouse-import-option')
    .find((button) => button.textContent.includes('到货清单-甲.xlsx'));
  expect(importOption).toHaveAttribute('aria-pressed', 'true');

  server.calls = [];
  await navigateTo(`${ROUTE}?has_pallet=yes&location_missing=TRUE&import_id=not-a-uuid&offset=abc`);
  await waitFor(() => expect(listCalls()).toHaveLength(1));
  const invalidParams = queryParams(listCalls()[0]);
  expect(invalidParams.has('has_pallet')).toBe(false);
  expect(invalidParams.has('location_missing')).toBe(false);
  expect(invalidParams.getAll('import_id')).toEqual([]);
  expect(invalidParams.get('offset')).toBe('0');
  expect(screen.getByLabelText('是否有托盘')).toHaveValue('');

  const clearButtons = await screen.findAllByRole('button', { name: '清除全部筛选' });
  fireEvent.click(clearButtons[0]);
  await waitFor(() => expect(currentLocation.search).toBe(''));
  await waitFor(() => expect(listCalls().at(-1)).toBe(`${OBJECTS_PATH}?warehouse_id=1&limit=50&offset=0`));
  expect(queryParams(listCalls().at(-1)).has('q')).toBe(false);
  expect(queryParams(listCalls().at(-1)).has('has_pallet')).toBe(false);
  expect(queryParams(listCalls().at(-1)).get('offset')).toBe('0');
});

test('关键词提交前 trim，筛选变化同步 URL 并以 offset 0 请求', async () => {
  render(routerTree(ROUTE));
  await waitForInitialLoad();
  server.calls = [];

  const input = screen.getByLabelText('关键词');
  fireEvent.change(input, { target: { value: '  钢管甲  ' } });
  fireEvent.click(screen.getByRole('button', { name: '筛选' }));
  await waitFor(() => expect(queryParams(listCalls().at(-1)).get('q')).toBe('钢管甲'));
  const submitted = queryParams(listCalls().at(-1));
  expect(submitted.get('offset')).toBe('0');
  expect(new URLSearchParams(currentLocation.search).get('q')).toBe('钢管甲');
  expect(new URLSearchParams(currentLocation.search).has('offset')).toBe(false);
  expect(screen.getByLabelText('关键词')).toHaveValue('钢管甲');
});

test('送货单号可添加为多值 chips 并逐个移除，其他筛选保持不变', async () => {
  render(routerTree(`${ROUTE}?q=H-144`));
  await waitForInitialLoad();
  server.calls = [];

  const noteInput = screen.getByLabelText('精确送货单号');
  fireEvent.change(noteInput, { target: { value: '  DN-144-1  ' } });
  fireEvent.click(screen.getByRole('button', { name: '添加送货单' }));
  await waitFor(() => expect(queryParams(listCalls().at(-1)).getAll('delivery_note_no'))
    .toEqual(['DN-144-1']));
  expect(queryParams(listCalls().at(-1)).get('q')).toBe('H-144');
  expect(await screen.findByRole('button', { name: '移除送货单 DN-144-1' })).toBeInTheDocument();
  expect(screen.getByLabelText('精确送货单号')).toHaveValue('');
  expect(screen.getByText('DN-144-1')).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText('精确送货单号'), { target: { value: 'DN-144-2' } });
  fireEvent.click(screen.getByRole('button', { name: '添加送货单' }));
  await waitFor(() => expect(queryParams(listCalls().at(-1)).getAll('delivery_note_no'))
    .toEqual(['DN-144-1', 'DN-144-2']));
  expect(new URLSearchParams(currentLocation.search).getAll('delivery_note_no'))
    .toEqual(['DN-144-1', 'DN-144-2']);
  const chips = screen.getByText('已选送货单').parentElement;
  expect(within(chips).getAllByText(/DN-144-/)).toHaveLength(2);

  fireEvent.click(screen.getByRole('button', { name: '移除送货单 DN-144-1' }));
  await waitFor(() => expect(queryParams(listCalls().at(-1)).getAll('delivery_note_no'))
    .toEqual(['DN-144-2']));
  expect(queryParams(listCalls().at(-1)).get('q')).toBe('H-144');
  expect(screen.queryByRole('button', { name: '移除送货单 DN-144-1' })).toBeNull();
  expect(screen.getByRole('button', { name: '移除送货单 DN-144-2' })).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: '移除送货单 DN-144-2' }));
  await waitFor(() => expect(queryParams(listCalls().at(-1)).getAll('delivery_note_no')).toEqual([]));
  expect(new URLSearchParams(currentLocation.search).get('q')).toBe('H-144');
  expect(new URLSearchParams(currentLocation.search).has('delivery_note_no')).toBe(false);
});

test('来源清单选项按 total 翻完 200 条分页并去重，选择后以重复 import_id 请求', async () => {
  server.importFacetPages = {
    0: {
      objects: [OBJECT_A, OBJECT_B, OBJECT_A],
      total: 201,
    },
    200: {
      objects: [
        OBJECT_C,
        { ...OBJECT_C, import_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', source_file_name: '到货清单-丁.xlsx' },
      ],
      total: 201,
    },
  };
  render(routerTree());
  await waitForInitialLoad();

  await waitFor(() => expect(screen.getAllByTestId('prewarehouse-import-option')).toHaveLength(4));
  expect(facetCalls().map((path) => queryParams(path).get('offset'))).toEqual(['0', '200']);
  expect(facetCalls().every((path) => queryParams(path).get('limit') === '200')).toBe(true);
  expect(facetCalls().every((path) => [...queryParams(path).keys()].length === 3)).toBe(true);
  const options = screen.getAllByTestId('prewarehouse-import-option');
  expect(options.map((node) => node.textContent)).toEqual([
    '到货清单-甲.xlsx', '到货清单-乙.xlsx', '到货清单-丙.xlsx', '到货清单-丁.xlsx',
  ]);
  expect(screen.getAllByTestId('prewarehouse-import-option')
    .filter((node) => node.textContent === '到货清单-甲.xlsx')).toHaveLength(1);

  server.calls = [];
  fireEvent.click(options[0]);
  await waitFor(() => expect(queryParams(listCalls().at(-1)).getAll('import_id'))
    .toEqual([IMPORT_1]));
  const summaryCall = callsFor(LOCATIONS_PATH).find((path) => queryParams(path).has('import_id'));
  expect(queryParams(summaryCall).getAll('import_id')).toEqual([IMPORT_1]);
  expect(options[0]).toHaveAttribute('aria-pressed', 'true');
  expect(facetCalls()).toHaveLength(0);

  fireEvent.click(screen.getByRole('button', { name: '到货清单-乙.xlsx' }));
  await waitFor(() => expect(new URLSearchParams(currentLocation.search).getAll('import_id'))
    .toEqual([IMPORT_1, IMPORT_2]));
  expect(queryParams(listCalls().at(-1)).getAll('import_id')).toEqual([IMPORT_1, IMPORT_2]);
  expect(facetCalls()).toHaveLength(0);
});

test('是否有托盘三态与筛选无匹配：保留筛选、给出清除，汇总同时给空态', async () => {
  render(routerTree());
  await waitForInitialLoad();
  server.calls = [];

  fireEvent.change(screen.getByLabelText('是否有托盘'), { target: { value: 'false' } });
  await waitFor(() => expect(new URLSearchParams(currentLocation.search).get('has_pallet')).toBe('false'));
  await waitFor(() => expect(queryParams(listCalls().at(-1)).get('has_pallet')).toBe('false'));
  expect(queryParams(callsFor(LOCATIONS_PATH).at(-1)).get('has_pallet')).toBe('false');
  const noMatch = await screen.findByTestId('prewarehouse-instock-no-match');
  expect(noMatch).toHaveTextContent('没有符合条件的在库对象。');
  expect(new URLSearchParams(currentLocation.search).get('has_pallet')).toBe('false');
  expect(screen.queryByText('P-144-A')).toBeNull();
  expect(await screen.findByText('当前筛选下没有库位情况。')).toBeInTheDocument();

  fireEvent.click(within(noMatch).getByRole('button', { name: '清除全部筛选' }));
  await waitFor(() => expect(currentLocation.search).toBe(''));
  await waitFor(() => expect(screen.getByText('P-144-A')).toBeInTheDocument());
  expect(queryParams(listCalls().at(-1)).has('has_pallet')).toBe(false);
  expect(queryParams(listCalls().at(-1)).get('offset')).toBe('0');

  fireEvent.change(screen.getByLabelText('是否有托盘'), { target: { value: 'true' } });
  await waitFor(() => expect(queryParams(listCalls().at(-1)).get('has_pallet')).toBe('true'));
  expect(new URLSearchParams(currentLocation.search).get('has_pallet')).toBe('true');
  expect(screen.getByText('P-144-A')).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText('是否有托盘'), { target: { value: '' } });
  await waitFor(() => expect(queryParams(listCalls().at(-1)).has('has_pallet')).toBe(false));
  expect(new URLSearchParams(currentLocation.search).has('has_pallet')).toBe(false);
});

test('仓库无在库对象时显示去前置仓到货的空态，不造行也不造空库位', async () => {
  server.objects = [];
  server.summaryLocations = [];
  server.baselineLocations = [];
  render(routerTree());

  expect(await screen.findByText('当前仓库暂无在库对象 → 请前往前置仓到货完成实收。'))
    .toBeInTheDocument();
  expect(await screen.findByText('当前仓库暂无在库库位情况。')).toBeInTheDocument();
  expect(await screen.findByText('当前仓库暂无可以筛选的实际库位。')).toBeInTheDocument();
  expect(await screen.findByText('当前仓库暂无来源清单可筛选。')).toBeInTheDocument();
  expect(screen.queryByTestId('prewarehouse-location-grid')).toBeNull();
  expect(screen.queryByTestId('prewarehouse-location-card')).toBeNull();
  expect(screen.queryByTestId('prewarehouse-instock-no-match')).toBeNull();
  expect(screen.queryByText('P-144-A')).toBeNull();

  const link = screen.getByRole('link', { name: '前往前置仓到货' });
  fireEvent.click(link);
  await waitFor(() => expect(currentLocation.pathname).toBe('/shipyard-prewarehouse'));
  expect(screen.getByRole('heading', { name: '前置仓到货' })).toBeInTheDocument();
});

test('在库对象加载中显示加载态，不提前显示空态或旧行', async () => {
  let resolveList;
  server.override = (path, url) => {
    if (url.pathname === OBJECTS_PATH
      && url.searchParams.get('limit') === '50') {
      return new Promise((resolve) => {
        resolveList = resolve;
      });
    }
    return null;
  };
  render(routerTree());
  expect(await screen.findByText('正在加载在库对象…')).toBeInTheDocument();
  expect(screen.queryByText('当前仓库暂无在库对象 → 请前往前置仓到货完成实收。')).toBeNull();
  expect(screen.queryByText('P-144-A')).toBeNull();
  await waitFor(() => expect(resolveList).toBeTypeOf('function'));

  await act(async () => {
    resolveList(okJson({
      warehouse_id: 1,
      objects: [OBJECT_A],
      total: 1,
      limit: 50,
      offset: 0,
    }));
  });
  expect(await screen.findByText('P-144-A')).toBeInTheDocument();
  expect(screen.queryByText('正在加载在库对象…')).toBeNull();
});

test('在库对象加载失败给重试，重试成功后恢复列表', async () => {
  server.failures.list = 1;
  render(routerTree());

  expect(await screen.findByText('在库对象加载失败 → 请点击「重试」再试。')).toBeInTheDocument();
  expect(screen.queryByText('P-144-A')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByText('P-144-A')).toBeInTheDocument();
  expect(screen.queryByText('在库对象加载失败 → 请点击「重试」再试。')).toBeNull();
  expect(listCalls()).toHaveLength(2);
  expect(screen.getByText('P-144-A')).toBeInTheDocument();
});

test('汇总、库位选项、来源选项失败互不覆盖，也不阻断列表；重试恢复', async () => {
  server.failures.summary = 1;
  server.failures.baseline = 1;
  server.failures.imports = 1;
  render(routerTree(`${ROUTE}?q=H-144`));

  expect(await screen.findByText('P-144-A')).toBeInTheDocument();
  expect(await screen.findByText('库位情况加载失败 → 请点击「重试」再试。')).toBeInTheDocument();
  expect(await screen.findByText('库位选项加载失败 → 请点击「重试」再试。')).toBeInTheDocument();
  expect(await screen.findByText('来源清单加载失败 → 请点击「重试」再试。')).toBeInTheDocument();
  expect(screen.getAllByRole('button', { name: '重试' })).toHaveLength(3);
  expect(screen.getByText('P-144-B')).toBeInTheDocument();

  const summaryAlert = screen.getByText('库位情况加载失败 → 请点击「重试」再试。').closest('[role="alert"]');
  fireEvent.click(within(summaryAlert).getByRole('button', { name: '重试' }));
  await waitFor(() => {
    expect(screen.queryByText('库位情况加载失败 → 请点击「重试」再试。')).toBeNull();
    expect(screen.queryByText('库位选项加载失败 → 请点击「重试」再试。')).toBeNull();
    expect(screen.queryByText('来源清单加载失败 → 请点击「重试」再试。')).toBeNull();
  });
  expect(screen.getByText('P-144-A')).toBeInTheDocument();
  expect(screen.getByText('P-144-B')).toBeInTheDocument();
  expect(screen.getAllByTestId('prewarehouse-location-card')).toHaveLength(3);
  expect(screen.getAllByTestId('prewarehouse-import-option')).toHaveLength(3);
});

test('翻页按后端 total 生成页码并保留筛选；筛选、刷新、浏览器刷新与切仓后 offset 归零', async () => {
  const objects = [OBJECT_A];
  for (let index = 1; index <= 50; index += 1) {
    objects.push({
      ...OBJECT_A,
      object_id: `11111111-1111-4111-8111-${String(100 + index).padStart(12, '0')}`,
      group_id: `11111111-1111-4111-8111-${String(100 + index).padStart(12, '0')}`,
      pallet_no: `P-144-A-${index}`,
      ship_no: `H-144-PAGE-${index}`,
      item_names: [`分页物资-${index}`],
      actual_quantity_total: '1.0000',
    });
  }
  server.objects = objects;
  const params = new URLSearchParams();
  params.set('q', 'H-144');
  params.set('import_id', IMPORT_1);
  params.set('has_pallet', 'true');
  params.set('actual_storage_location', LOCATION_A);
  let activeView = render(routerTree(`${ROUTE}?${params.toString()}`));
  await screen.findByText('P-144-A');
  await waitFor(() => expect(screen.getByText('第 1 / 2 页（共 51 条）')).toBeInTheDocument());
  server.calls = [];

  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await waitFor(() => expect(screen.getByText('第 2 / 2 页（共 51 条）')).toBeInTheDocument());
  expect(await screen.findByText('P-144-A-50')).toBeInTheDocument();
  expect(screen.queryByText('P-144-A')).toBeNull();

  const pageTwoCall = listCalls().at(-1);
  const pageTwoParams = queryParams(pageTwoCall);
  expect(pageTwoParams.get('limit')).toBe('50');
  expect(pageTwoParams.get('offset')).toBe('50');
  expect(pageTwoParams.get('q')).toBe('H-144');
  expect(pageTwoParams.getAll('import_id')).toEqual([IMPORT_1]);
  expect(pageTwoParams.get('has_pallet')).toBe('true');
  expect(pageTwoParams.getAll('actual_storage_location')).toEqual([LOCATION_A]);
  expect(new URLSearchParams(currentLocation.search).has('offset')).toBe(false);
  expect(new URLSearchParams(currentLocation.search).get('q')).toBe('H-144');
  expect(new URLSearchParams(currentLocation.search).get('has_pallet')).toBe('true');
  expect(new URLSearchParams(currentLocation.search).getAll('import_id')).toEqual([IMPORT_1]);
  expect(facetCalls()).toHaveLength(0);

  server.calls = [];
  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  await waitFor(() => expect(screen.getByText('第 1 / 2 页（共 51 条）')).toBeInTheDocument());
  await waitFor(() => expect(listCalls()).toHaveLength(1));
  let lastCall = queryParams(listCalls().at(-1));
  expect(lastCall.get('offset')).toBe('0');
  expect(lastCall.get('q')).toBe('H-144');
  expect(lastCall.getAll('import_id')).toEqual([IMPORT_1]);
  expect(lastCall.get('has_pallet')).toBe('true');
  expect(lastCall.getAll('actual_storage_location')).toEqual([LOCATION_A]);

  server.calls = [];
  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await waitFor(() => expect(screen.getByText('第 2 / 2 页（共 51 条）')).toBeInTheDocument());
  fireEvent.change(screen.getByLabelText('关键词'), { target: { value: '-144-' } });
  fireEvent.click(screen.getByRole('button', { name: '筛选' }));
  await waitFor(() => expect(queryParams(listCalls().at(-1)).get('q')).toBe('-144-'));
  lastCall = queryParams(listCalls().at(-1));
  expect(lastCall.get('offset')).toBe('0');
  expect(lastCall.getAll('import_id')).toEqual([IMPORT_1]);
  expect(lastCall.get('has_pallet')).toBe('true');
  expect(lastCall.getAll('actual_storage_location')).toEqual([LOCATION_A]);
  await waitFor(() => expect(screen.getByText('第 1 / 2 页（共 51 条）')).toBeInTheDocument());
  expect(new URLSearchParams(currentLocation.search).get('q')).toBe('-144-');
  expect(new URLSearchParams(currentLocation.search).has('offset')).toBe(false);

  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await waitFor(() => expect(screen.getByText('第 2 / 2 页（共 51 条）')).toBeInTheDocument());
  const refreshUrl = `${currentLocation.pathname}${currentLocation.search}`;
  activeView.unmount();
  server.calls = [];
  activeView = render(routerTree(refreshUrl));
  await waitFor(() => expect(screen.getByText('第 1 / 2 页（共 51 条）')).toBeInTheDocument());
  lastCall = queryParams(listCalls().at(-1));
  expect(lastCall.get('offset')).toBe('0');
  expect(lastCall.get('q')).toBe('-144-');
  expect(lastCall.getAll('import_id')).toEqual([IMPORT_1]);
  expect(lastCall.get('has_pallet')).toBe('true');
  expect(lastCall.getAll('actual_storage_location')).toEqual([LOCATION_A]);

  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await waitFor(() => expect(screen.getByText('第 2 / 2 页（共 51 条）')).toBeInTheDocument());
  server.calls = [];
  server.objectsByWarehouse = {
    2: [{
      ...OBJECT_A,
      object_id: '44444444-4444-4444-8444-444444444444',
      group_id: '44444444-4444-4444-8444-444444444444',
      ship_no: 'H-144-PAGE-WH2',
      pallet_no: 'P-144-PAGE-WH2',
      item_names: ['分页物资-WH2'],
      actual_quantity_total: '1.0000',
    }],
  };
  warehouseState.warehouseId = 2;
  activeView.rerender(routerTree());
  expect(await screen.findByText('P-144-PAGE-WH2')).toBeInTheDocument();
  lastCall = queryParams(listCalls().at(-1));
  expect(lastCall.get('warehouse_id')).toBe('2');
  expect(lastCall.get('offset')).toBe('0');
  expect(lastCall.get('q')).toBe('-144-');
  expect(new URLSearchParams(currentLocation.search).has('offset')).toBe(false);
});

test('切换仓库后旧仓库慢响应被忽略，不覆盖新仓库的卡片与列表', async () => {
  const pending = [];
  const objectWh2 = {
    ...OBJECT_A,
    object_id: '44444444-4444-4444-8444-444444444444',
    group_id: '44444444-4444-4444-8444-444444444444',
    ship_no: 'H-144-WH2',
    pallet_no: 'P-144-WH2',
    item_names: ['WH2物资'],
  };
  const objectWh1 = {
    ...OBJECT_A,
    ship_no: 'H-144-WH1-OLD',
    pallet_no: 'P-144-WH1-OLD',
  };
  const locationWh2 = {
    actual_storage_location: 'WH2-库位',
    object_count: 1,
    item_count: 1,
    actual_quantity_total: '9.5000',
  };
  const locationWh1 = {
    actual_storage_location: 'WH1-OLD-LOCATION',
    object_count: 1,
    item_count: 1,
    actual_quantity_total: '1.0000',
  };
  server.override = (path, url) => {
    if (url.searchParams.get('warehouse_id') === '1'
      && (url.pathname === OBJECTS_PATH || url.pathname === LOCATIONS_PATH)) {
      return new Promise((resolve) => pending.push({ path, resolve }));
    }
    if (url.searchParams.get('warehouse_id') === '2' && url.pathname === OBJECTS_PATH) {
      return okJson({
        warehouse_id: 2,
        objects: [objectWh2],
        total: 1,
        limit: Number(url.searchParams.get('limit')),
        offset: 0,
      });
    }
    if (url.searchParams.get('warehouse_id') === '2' && url.pathname === LOCATIONS_PATH) {
      return okJson({
        warehouse_id: 2,
        locations: [locationWh2],
        total: 1,
      });
    }
    return null;
  };

  const view = render(routerTree());
  await waitFor(() => expect(pending.length).toBeGreaterThanOrEqual(2));
  warehouseState.warehouseId = 2;
  view.rerender(routerTree());

  expect(await screen.findByText('P-144-WH2')).toBeInTheDocument();
  expect(screen.getByTestId('prewarehouse-location-grid')).toHaveTextContent('WH2-库位');
  expect(screen.queryByText('P-144-A')).toBeNull();

  await act(async () => {
    for (const pendingRequest of pending) {
      const url = urlParts(pendingRequest.path);
      if (url.pathname === OBJECTS_PATH) {
        pendingRequest.resolve(okJson({
          warehouse_id: 1,
          objects: [objectWh1],
          total: 1,
          limit: Number(url.searchParams.get('limit')),
          offset: 0,
        }));
      } else {
        pendingRequest.resolve(okJson({
          warehouse_id: 1,
          locations: [locationWh1],
          total: 1,
        }));
      }
    }
  });
  await waitFor(() => {
    expect(screen.queryByText('H-144-WH1-OLD')).toBeNull();
    expect(screen.queryByText('WH1-OLD-LOCATION')).toBeNull();
  });
  expect(screen.queryByText('P-144-WH1-OLD')).toBeNull();
  expect(screen.getByText('P-144-WH2')).toBeInTheDocument();
  expect(screen.getByTestId('prewarehouse-location-grid')).toHaveTextContent('WH2-库位');
});

test('筛选变化后，旧关键词的慢响应迟到不会覆盖当前筛选结果', async () => {
  const pendingSlow = [];
  const objectFast = {
    ...OBJECT_B,
    ship_no: 'H-144-FAST',
    pallet_no: 'P-144-FAST',
  };
  server.override = (path, url) => {
    if (url.pathname !== OBJECTS_PATH || url.searchParams.get('limit') !== '50') return null;
    const q = url.searchParams.get('q');
    if (q === 'SLOW') {
      return new Promise((resolve) => pendingSlow.push(resolve));
    }
    if (q === 'FAST') {
      return okJson({ warehouse_id: 1, objects: [objectFast], total: 1, limit: 50, offset: 0 });
    }
    return null;
  };
  render(routerTree());
  await waitForInitialLoad();
  server.calls = [];

  await navigateTo(`${ROUTE}?q=SLOW`);
  await waitFor(() => expect(pendingSlow).toHaveLength(1));
  await navigateTo(`${ROUTE}?q=FAST`);
  expect(await screen.findByText('P-144-FAST')).toBeInTheDocument();
  expect(screen.queryByText('P-144-A')).toBeNull();

  await act(async () => {
    pendingSlow[0](okJson({
      warehouse_id: 1,
      objects: [OBJECT_A],
      total: 1,
      limit: 50,
      offset: 0,
    }));
  });
  expect(screen.getByText('P-144-FAST')).toBeInTheDocument();
  expect(screen.queryByText('P-144-A')).toBeNull();
  expect(new URLSearchParams(currentLocation.search).get('q')).toBe('FAST');
});

test('切换筛选后，已过期的翻页响应不得覆盖当前结果', async () => {
  const pendingPage = [];
  const objectFast = {
    ...OBJECT_B,
    ship_no: 'H-144-B',
    pallet_no: 'P-144-FAST',
  };
  server.override = (path, url) => {
    if (url.pathname !== OBJECTS_PATH || url.searchParams.get('limit') !== '50') return null;
    if (url.searchParams.get('q') === 'H-144-B') {
      return okJson({ warehouse_id: 1, objects: [objectFast], total: 1, limit: 50, offset: 0 });
    }
    const offset = url.searchParams.get('offset');
    if (offset === '0') {
      return okJson({ warehouse_id: 1, objects: [OBJECT_A], total: 51, limit: 50, offset: 0 });
    }
    if (offset === '50') {
      return new Promise((resolve) => pendingPage.push(resolve));
    }
    return null;
  };
  render(routerTree());
  expect(await screen.findByText('P-144-A')).toBeInTheDocument();
  await waitFor(() => expect(screen.getByText('第 1 / 2 页（共 51 条）')).toBeInTheDocument());

  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await waitFor(() => expect(pendingPage).toHaveLength(1));
  fireEvent.change(screen.getByLabelText('关键词'), { target: { value: 'H-144-B' } });
  fireEvent.click(screen.getByRole('button', { name: '筛选' }));
  expect(await screen.findByText('P-144-FAST')).toBeInTheDocument();
  expect(screen.queryByText('P-144-A')).toBeNull();

  await act(async () => {
    pendingPage[0](okJson({
      warehouse_id: 1,
      objects: [{ ...OBJECT_A, pallet_no: 'P-144-STALE-PAGE' }],
      total: 51,
      limit: 50,
      offset: 50,
    }));
  });
  expect(screen.getByText('P-144-FAST')).toBeInTheDocument();
  expect(screen.queryByText('P-144-STALE-PAGE')).toBeNull();
  expect(new URLSearchParams(currentLocation.search).get('q')).toBe('H-144-B');
});

test('行点击打开详情，展示对象、实收、来源、物资四段及全部只读字段，不展示旧数量', async () => {
  render(routerTree());
  await waitForInitialLoad();

  fireEvent.click(screen.getByText('P-144-A').closest('tr'));
  const dialog = await screen.findByRole('dialog');
  expect(await within(dialog).findByText('对象定位')).toBeInTheDocument();
  expect(within(dialog).getByRole('heading', { name: '在库对象详情' })).toBeInTheDocument();
  expect(within(dialog).getAllByRole('heading', { level: 3 }).map((node) => node.textContent))
    .toEqual(['对象定位', '实收信息', '来源信息', '物资明细']);

  expect(within(dialog).getByText('H-144-A')).toBeInTheDocument();
  expect(within(dialog).getByText('P-144-A')).toBeInTheDocument();
  expect(within(dialog).getAllByText(LOCATION_A)).toHaveLength(2);
  expect(within(dialog).getByText('5.5')).toBeInTheDocument();
  expect(within(dialog).getAllByText('2').length).toBeGreaterThan(0);
  expect(within(dialog).getByText('收货员甲')).toBeInTheDocument();
  expect(within(dialog).getByText('2026-12-24 12:00')).toBeInTheDocument();
  expect(within(dialog).getByText('已验收')).toBeInTheDocument();
  expect(within(dialog).getByText('到货清单-甲.xlsx')).toBeInTheDocument();
  expect(within(dialog).getByText('交货明细')).toBeInTheDocument();
  expect(within(dialog).getByText('导入员甲')).toBeInTheDocument();
  expect(within(dialog).getByText('2026-12-24 09:30')).toBeInTheDocument();

  const itemsTable = within(dialog).getByTestId('prewarehouse-instock-items-table');
  expect(within(itemsTable).getAllByRole('columnheader').map((node) => node.textContent)).toEqual([
    '图号', '物资名称', '单位', '实收数量', '送货单号', 'PO号 / PO行号',
    '改单号', '供应商', '收货日期', '备注',
  ]);
  const rows = within(itemsTable).getAllByRole('row');
  expect(rows).toHaveLength(3);
  expect(rows[1]).toHaveTextContent('D-144-A1');
  expect(rows[1]).toHaveTextContent('钢管甲');
  expect(rows[1]).toHaveTextContent('件');
  expect(rows[1]).toHaveTextContent('3.5');
  expect(rows[1]).toHaveTextContent('DN-144-1');
  expect(rows[1]).toHaveTextContent('PO-144-1 / 10');
  expect(rows[1]).toHaveTextContent('CO-144-1');
  expect(rows[1]).toHaveTextContent('供应商甲');
  expect(rows[1]).toHaveTextContent('2026-12-23');
  expect(rows[1]).toHaveTextContent('备注甲');
  expect(rows[2]).toHaveTextContent('D-144-A2');
  expect(rows[2]).toHaveTextContent('法兰乙');
  expect(rows[2]).toHaveTextContent('2');
  expect(rows[2]).toHaveTextContent('PO-144-2 / 20');
  expect(rows[2]).toHaveTextContent('—');

  const text = dialog.textContent;
  expect(text).not.toMatch(/4321\.1234|888\.4321|777\.4321|666\.4321/);
  expect(text).not.toMatch(/应收|差异|库存数量|累计出库/);
  expect(within(dialog).queryByRole('button', { name: /编辑|出库|移库|删除/ })).toBeNull();
});

test('NULL 库位在列表、卡片与详情中均显示未记录库位，不用来源库位替代', async () => {
  render(routerTree(`${ROUTE}?location_missing=true`));
  await waitForInitialLoad();

  const card = screen.getAllByTestId('prewarehouse-location-card')
    .find((node) => node.textContent.includes('未记录库位'));
  expect(card).toHaveTextContent('未记录库位');
  expect(card).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByText('P-144-C').closest('tr')).toHaveTextContent('未记录库位');

  fireEvent.click(screen.getByText('P-144-C').closest('tr'));
  const dialog = await screen.findByRole('dialog');
  expect(await within(dialog).findByText('对象定位')).toBeInTheDocument();
  expect(within(dialog).getAllByText('未记录库位')).toHaveLength(2);
  expect(within(dialog).queryByText('EXCEL-SOURCE-SHOULD-NOT-SHOW')).toBeNull();
  expect(within(dialog).getByText('收货员丙')).toBeInTheDocument();
  expect(within(dialog).getByText('D-144-C1')).toBeInTheDocument();
});

test('详情请求失败显示弹窗内重试，验证查看详情按钮可再次成功打开', async () => {
  render(routerTree());
  await waitForInitialLoad();
  server.detailFailures[OBJECT_A_ID] = 1;

  fireEvent.click(screen.getAllByRole('button', { name: '查看详情' })[0]);
  const dialog = await screen.findByRole('dialog');
  expect(await within(dialog).findByText('在库对象详情加载失败 → 请重试。')).toBeInTheDocument();
  fireEvent.click(within(dialog).getByRole('button', { name: '重试' }));
  expect(await within(dialog).findByText('对象定位')).toBeInTheDocument();
  expect(within(dialog).getByText('D-144-A1')).toBeInTheDocument();
  expect(callsFor(`${OBJECTS_PATH}/${OBJECT_A_ID}`)).toHaveLength(2);

  fireEvent.click(within(dialog).getByRole('button', { name: '关闭', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.click(screen.getByText('P-144-B').closest('tr'));
  const dialogB = await screen.findByRole('dialog');
  expect(await within(dialogB).findByText('H-144-B')).toBeInTheDocument();
  expect(within(dialogB).getByText('D-144-B1')).toBeInTheDocument();
});

test('详情重复点击与筛选变化后，旧响应不得覆盖当前详情或继续显示弹窗', async () => {
  const pendingDetail = [];
  server.override = (path, url) => {
    if (url.pathname === `${OBJECTS_PATH}/${OBJECT_A_ID}`) {
      return new Promise((resolve) => pendingDetail.push(resolve));
    }
    return null;
  };
  render(routerTree());
  await waitForInitialLoad();

  const row = screen.getByText('P-144-A').closest('tr');
  const viewButton = within(row).getByRole('button', { name: '查看详情' });
  fireEvent.click(viewButton);
  fireEvent.click(viewButton);
  await waitFor(() => expect(pendingDetail).toHaveLength(2));
  const detailSecond = {
    ...DETAIL_A,
    object: { ...OBJECT_A, ship_no: 'H-144-SECOND' },
  };
  const detailFirst = {
    ...DETAIL_A,
    object: { ...OBJECT_A, ship_no: 'H-144-FIRST-STALE' },
  };
  await act(async () => {
    pendingDetail[1](okJson(detailSecond));
  });
  expect(await screen.findByText('H-144-SECOND')).toBeInTheDocument();
  await act(async () => {
    pendingDetail[0](okJson(detailFirst));
  });
  expect(screen.getByText('H-144-SECOND')).toBeInTheDocument();
  expect(screen.queryByText('H-144-FIRST-STALE')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: '关闭', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

  pendingDetail.length = 0;
  server.override = (path, url) => {
    if (url.pathname === `${OBJECTS_PATH}/${OBJECT_A_ID}`) {
      return new Promise((resolve) => pendingDetail.push(resolve));
    }
    return null;
  };
  fireEvent.click(screen.getByText('P-144-A').closest('tr'));
  await waitFor(() => expect(pendingDetail).toHaveLength(1));
  await navigateTo(`${ROUTE}?q=H-144-B`);
  expect(await screen.findByText('P-144-B')).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByText('P-144-A')).toBeNull());
  expect(screen.queryByRole('dialog')).toBeNull();

  await act(async () => {
    pendingDetail[0](okJson(DETAIL_A));
  });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByText('P-144-B')).toBeInTheDocument();
  expect(screen.queryByText('P-144-A')).toBeNull();
});

test('未选择仓库时保留在库状态标题并提示先选仓，不发送请求', () => {
  warehouseState.warehouseId = null;
  render(routerTree());

  expect(screen.getByRole('heading', { name: '在库状态' })).toBeInTheDocument();
  expect(screen.getByText('未选择仓库 → 请先在顶部选择仓库。')).toBeInTheDocument();
  expect(api.get).not.toHaveBeenCalled();
  expect(screen.queryByTestId('prewarehouse-location-grid')).toBeNull();
});

test('英文语言包使用 In-stock status 命名并渲染英文空态与导航', async () => {
  server.objects = [];
  server.summaryLocations = [];
  server.baselineLocations = [];
  const view = render(routerTree());
  expect(await screen.findByText('当前仓库暂无在库对象 → 请前往前置仓到货完成实收。'))
    .toBeInTheDocument();

  await act(async () => {
    await i18n.changeLanguage('en');
  });
  expect(screen.getByRole('heading', { name: 'In-stock status' })).toBeInTheDocument();
  expect(screen.getByText(
    'No in-stock objects in this warehouse → go to Pre-warehouse Arrivals to complete receiving.',
  )).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Go to Pre-warehouse Arrivals' }))
    .toBeInTheDocument();
  expect(screen.getByLabelText('Has pallet')).toBeInTheDocument();
  view.unmount();

  render(
    <MemoryRouter initialEntries={[ROUTE]}>
      <Sidebar />
    </MemoryRouter>,
  );
  expect(screen.getByRole('link', { name: 'In-stock status' })).toHaveClass('active');
});

test('在库状态路由只高亮在库状态，不同时高亮前置仓到货', () => {
  render(
    <MemoryRouter initialEntries={[ROUTE]}>
      <Sidebar />
    </MemoryRouter>,
  );

  expect(screen.getByRole('link', { name: '在库状态' })).toHaveClass('active');
  expect(screen.getByRole('link', { name: '前置仓到货' })).not.toHaveClass('active');
});

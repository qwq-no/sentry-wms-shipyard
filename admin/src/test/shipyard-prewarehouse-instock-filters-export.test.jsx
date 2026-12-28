import { useEffect } from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from 'react-router-dom';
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
const LOCATIONS_PATH = `${BASE}/in-stock-locations`;
const EXPORT_PATH = `${OBJECTS_PATH}/export`;
const LOCATION_A = 'A-01';
const LOCATION_B = 'B-02';
const LOCATION_C = 'C-03';
const IMPORT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const IMPORT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const IMPORT_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function spec(materialSpec, stockStatus, quantities = {}) {
  return {
    material_spec: materialSpec,
    actual_quantity: quantities.actual ?? '5.0000',
    outbound_quantity: quantities.outbound ?? '0.0000',
    withdrawn_quantity: '0.0000',
    remaining_quantity: quantities.remaining ?? '5.0000',
    stock_status: stockStatus,
  };
}

function objectFixture(overrides) {
  return {
    object_id: 'pallet:1:00000000000000000000000000000000',
    object_type: 'PALLET',
    has_pallet: true,
    ship_no: 'SHIP-0',
    pallet_no: 'PAL-0',
    pallet_nos: ['PAL-0'],
    drawing_no: null,
    drawing_nos: [],
    item_name: null,
    item_names: [],
    specification_count: 1,
    specifications: [spec('SPEC-0', 'IN_STOCK')],
    actual_storage_location: LOCATION_A,
    actual_storage_locations: [LOCATION_A],
    item_count: 1,
    actual_quantity_total: '5.0000',
    outbound_quantity_total: '0.0000',
    remaining_quantity_total: '5.0000',
    stock_status: 'IN_STOCK',
    delivery_note_nos: ['DN-0'],
    import_ids: [IMPORT_A],
    sources: [{ import_id: IMPORT_A, source_file_name: '来源甲.xlsx', source_sheet_name: 'Sheet1' }],
    received_by: 'receiver',
    received_at: '2026-12-27T10:00:00',
    storage_moves: [],
    withdrawals: [],
    ...overrides,
  };
}

const OBJECT_PALLET = objectFixture({
  object_id: 'pallet:1:11111111111111111111111111111111',
  ship_no: 'SHIP-A',
  pallet_no: 'PAL-A',
  pallet_nos: ['PAL-A'],
  specifications: [
    spec('SPEC-A', 'PARTIAL_OUT', { actual: '5.0000', outbound: '1.0000', remaining: '4.0000' }),
  ],
  stock_status: 'PARTIAL_OUT',
  actual_quantity_total: '5.0000',
  outbound_quantity_total: '1.0000',
  remaining_quantity_total: '4.0000',
  delivery_note_nos: ['DN-A'],
  import_ids: [IMPORT_A],
  sources: [{ import_id: IMPORT_A, source_file_name: '来源甲.xlsx', source_sheet_name: 'Sheet1' }],
});

const OBJECT_DRAWING = objectFixture({
  object_id: 'drawing:1:22222222222222222222222222222222',
  object_type: 'DRAWING',
  has_pallet: false,
  ship_no: 'SHIP-B',
  pallet_no: null,
  pallet_nos: [],
  drawing_no: 'DRAW-B',
  drawing_nos: ['DRAW-B'],
  specifications: [spec('SPEC-B', 'IN_STOCK')],
  actual_storage_location: LOCATION_B,
  actual_storage_locations: [LOCATION_B],
  stock_status: 'IN_STOCK',
  delivery_note_nos: ['DN-B'],
  import_ids: [IMPORT_B],
  sources: [{ import_id: IMPORT_B, source_file_name: '来源乙.xlsx', source_sheet_name: 'Sheet2' }],
});

const OBJECT_MANUAL = objectFixture({
  object_id: 'drawing:1:33333333333333333333333333333333',
  object_type: 'MANUAL',
  has_pallet: false,
  ship_no: 'SHIP-C',
  pallet_no: null,
  pallet_nos: [],
  drawing_no: null,
  drawing_nos: [],
  item_name: 'ITEM-C',
  item_names: ['ITEM-C'],
  specifications: [
    spec('SPEC-C', 'OUTBOUND', { actual: '3.0000', outbound: '3.0000', remaining: '0.0000' }),
  ],
  actual_storage_location: LOCATION_C,
  actual_storage_locations: [LOCATION_C],
  stock_status: 'OUTBOUND',
  actual_quantity_total: '3.0000',
  outbound_quantity_total: '3.0000',
  remaining_quantity_total: '0.0000',
  delivery_note_nos: ['DN-C'],
  import_ids: [IMPORT_C],
  sources: [{ import_id: IMPORT_C, source_file_name: '来源丙.xlsx', source_sheet_name: 'Sheet3' }],
});

function okJson(data) {
  return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
}

function errorJson(data, status = 500) {
  return Promise.resolve({ ok: false, status, json: () => Promise.resolve(data) });
}

function responseHeaders(values = {}) {
  const normalized = new Map(
    Object.entries(values).map(([name, value]) => [String(name).toLowerCase(), String(value)]),
  );
  return { get: (name) => normalized.get(String(name).toLowerCase()) ?? null };
}

function okBlob(blob, headers = {}) {
  return Promise.resolve({
    ok: true,
    status: 200,
    blob: () => Promise.resolve(blob),
    headers: responseHeaders(headers),
  });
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

function lower(value) {
  return String(value ?? '').toLowerCase();
}

function matchesFilters(object, url, ignoreLocation = false) {
  const params = url.searchParams;
  if (!ignoreLocation) {
    const locations = params.getAll('actual_storage_location');
    const missing = params.get('location_missing') === 'true';
    if (locations.length > 0 || missing) {
      const actual = Array.isArray(object.actual_storage_locations)
        ? object.actual_storage_locations
        : [];
      const locationMatch = locations.some((location) => actual.includes(location));
      const missingMatch = missing && actual.length === 0;
      if (!locationMatch && !missingMatch) return false;
    }
  }
  const importIds = params.getAll('import_id');
  if (importIds.length > 0) {
    const ids = Array.isArray(object.import_ids) ? object.import_ids : [];
    if (!importIds.some((id) => ids.includes(id))) return false;
  }
  const notes = params.getAll('delivery_note_no');
  if (notes.length > 0) {
    const values = Array.isArray(object.delivery_note_nos) ? object.delivery_note_nos : [];
    if (!notes.some((note) => values.includes(note))) return false;
  }
  const hasPallet = params.get('has_pallet');
  if (hasPallet === 'true' && object.has_pallet !== true) return false;
  if (hasPallet === 'false' && object.has_pallet !== false) return false;
  const objectTypes = params.getAll('object_type');
  if (objectTypes.length > 0 && !objectTypes.includes(object.object_type)) return false;
  const stockStatuses = params.getAll('stock_status');
  if (stockStatuses.length > 0 && !stockStatuses.includes(object.stock_status)) return false;

  const shipNo = lower((params.get('ship_no') || '').trim());
  if (shipNo && !lower(object.ship_no).includes(shipNo)) return false;
  const palletNo = lower((params.get('pallet_no') || '').trim());
  if (palletNo) {
    const values = [object.pallet_no, ...(Array.isArray(object.pallet_nos) ? object.pallet_nos : [])];
    if (object.object_type !== 'PALLET' || !values.some((value) => lower(value).includes(palletNo))) {
      return false;
    }
  }
  const drawingNo = lower((params.get('drawing_no') || '').trim());
  if (drawingNo) {
    const values = [object.drawing_no, ...(Array.isArray(object.drawing_nos) ? object.drawing_nos : [])];
    if (object.object_type !== 'DRAWING' || !values.some((value) => lower(value).includes(drawingNo))) {
      return false;
    }
  }
  const itemName = lower((params.get('item_name') || '').trim());
  if (itemName) {
    const values = [object.item_name, ...(Array.isArray(object.item_names) ? object.item_names : [])];
    if (object.object_type !== 'MANUAL' || !values.some((value) => lower(value).includes(itemName))) {
      return false;
    }
  }
  const materialSpec = lower((params.get('material_spec') || '').trim());
  if (materialSpec) {
    const specs = Array.isArray(object.specifications) ? object.specifications : [];
    if (!specs.some((entry) => lower(entry.material_spec).includes(materialSpec))) return false;
  }
  const q = lower((params.get('q') || '').trim());
  if (q) {
    const haystack = [
      object.ship_no,
      object.pallet_no,
      ...(Array.isArray(object.pallet_nos) ? object.pallet_nos : []),
      object.drawing_no,
      ...(Array.isArray(object.drawing_nos) ? object.drawing_nos : []),
      object.item_name,
      ...(Array.isArray(object.item_names) ? object.item_names : []),
      ...(Array.isArray(object.sources)
        ? object.sources.map((source) => source.source_file_name)
        : []),
    ];
    if (!haystack.some((value) => lower(value).includes(q))) return false;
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

function objectsForWarehouse(warehouseId) {
  if (server.objectsByWarehouse && Object.hasOwn(server.objectsByWarehouse, warehouseId)) {
    return server.objectsByWarehouse[warehouseId];
  }
  return String(warehouseId) === '1' ? server.objects : [];
}

function handleGet(path, options) {
  const url = urlParts(path);
  if (url.pathname === EXPORT_PATH) {
    if (server.exportHandler) return server.exportHandler(url, options);
    throw new Error(`Unexpected export call: ${path}`);
  }
  if (url.pathname === OBJECTS_PATH) {
    const warehouseId = url.searchParams.get('warehouse_id') || '';
    const limit = Number(url.searchParams.get('limit') || '0');
    const offset = Number(url.searchParams.get('offset') || '0');
    const all = objectsForWarehouse(warehouseId);
    if (limit === 200) {
      return okJson({
        warehouse_id: Number(warehouseId),
        objects: all.slice(offset, offset + limit),
        total: all.length,
        limit,
        offset,
      });
    }
    if (server.listErrors.length > 0) {
      return errorJson(server.listErrors.shift(), 422);
    }
    const filtered = all.filter((object) => matchesFilters(object, url));
    return okJson({
      warehouse_id: Number(warehouseId),
      objects: filtered.slice(offset, offset + limit),
      total: filtered.length,
      limit,
      offset,
    });
  }
  if (url.pathname === LOCATIONS_PATH) {
    const warehouseId = url.searchParams.get('warehouse_id') || '';
    if (server.summaryErrors.length > 0) {
      return errorJson(server.summaryErrors.shift(), 422);
    }
    const filtered = objectsForWarehouse(warehouseId)
      .filter((object) => matchesFilters(object, url, true));
    const locations = summaryFor(filtered);
    return okJson({
      warehouse_id: Number(warehouseId),
      locations,
      total: locations.length,
    });
  }
  throw new Error(`Unexpected api.get call: ${path}`);
}

let server;
let getCalls = [];

function resetServer() {
  server = {
    objects: [OBJECT_PALLET, OBJECT_DRAWING, OBJECT_MANUAL],
    objectsByWarehouse: null,
    listErrors: [],
    summaryErrors: [],
    exportHandler: null,
    errorBody: {
      error: 'prewarehouse_in_stock_invalid',
      message: '服务端原文不应显示',
      field: 'ship_no',
    },
  };
  getCalls = [];
  api.get.mockImplementation((path, options) => {
    getCalls.push({ path, options });
    return handleGet(path, options);
  });
}

const nav = { current: null };

function LocationProbe() {
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    nav.current = navigate;
  }, [navigate]);
  return <div data-testid="location-search">{location.search}</div>;
}

function routerTree(initialEntry = ROUTE) {
  return (
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route
          path={ROUTE}
          element={(
            <>
              <ShipyardPrewarehouseLocations />
              <LocationProbe />
            </>
          )}
        />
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

function summaryCalls() {
  return callsFor(LOCATIONS_PATH).filter(({ path }) => {
    const keys = [...queryParams(path).keys()];
    return keys.some((key) => key !== 'warehouse_id');
  });
}

function exportCalls() {
  return callsFor(EXPORT_PATH);
}

function lastListParams() {
  return queryParams(listCalls().at(-1).path);
}

function lastSummaryParams() {
  return queryParams(summaryCalls().at(-1).path);
}

function locationSearch() {
  return screen.getByTestId('location-search').textContent;
}

function locationParams() {
  return new URLSearchParams(locationSearch());
}

async function waitForInitialLoad() {
  await waitFor(() => {
    expect(screen.queryByText('正在加载在库对象…')).toBeNull();
    expect(screen.queryByText('正在加载库位情况…')).toBeNull();
    expect(screen.queryByText('正在加载库位选项…')).toBeNull();
    expect(screen.queryByText('正在加载来源清单…')).toBeNull();
  });
  await waitFor(() => expect(listCalls().length).toBeGreaterThan(0));
}

function typeColumn(label, value) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

function applyColumns() {
  fireEvent.click(screen.getByTestId('prewarehouse-instock-column-apply'));
}

function installAnchorClickSpy() {
  const clicks = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function record() {
    clicks.push(this);
  });
  return clicks;
}

let originalCreateObjectURL;
let originalRevokeObjectURL;

beforeEach(async () => {
  vi.clearAllMocks();
  warehouseState.warehouseId = 1;
  authState.user = { role: 'ADMIN', allowed_pages: ['inbound'] };
  nav.current = null;
  resetServer();
  originalCreateObjectURL = URL.createObjectURL;
  originalRevokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = vi.fn(() => 'blob:instock-export');
  URL.revokeObjectURL = vi.fn();
  await i18n.changeLanguage('zh-CN');
});

afterEach(() => {
  cleanup();
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
  vi.restoreAllMocks();
});

test('F215 五个文本列与两个枚举同既有条件 AND：trim、URL 同步、列表与汇总同 filters', async () => {
  render(routerTree());
  await waitForInitialLoad();

  fireEvent.change(screen.getByLabelText('是否有托盘'), { target: { value: 'true' } });
  await waitFor(() => expect(lastListParams().get('has_pallet')).toBe('true'));
  fireEvent.change(screen.getByLabelText('关键词'), { target: { value: '  SHIP  ' } });
  fireEvent.click(screen.getByRole('button', { name: '筛选', exact: true }));
  await waitFor(() => expect(lastListParams().get('q')).toBe('SHIP'));
  fireEvent.change(screen.getByLabelText('对象类型'), { target: { value: 'PALLET' } });
  await waitFor(() => expect(lastListParams().get('object_type')).toBe('PALLET'));
  fireEvent.change(screen.getByLabelText('库存状态'), { target: { value: 'PARTIAL_OUT' } });
  await waitFor(() => expect(lastListParams().get('stock_status')).toBe('PARTIAL_OUT'));

  const baseListCount = listCalls().length;
  typeColumn('船号', '  SHIP-A  ');
  typeColumn('托盘号', '  PAL-A  ');
  typeColumn('图号', '  DRAW-B  ');
  typeColumn('物资名称', '  ITEM-C  ');
  typeColumn('物资规格', '  SPEC-B  ');
  applyColumns();

  await waitFor(() => expect(listCalls().length).toBe(baseListCount + 1));
  const listParams = lastListParams();
  expect(listParams.get('ship_no')).toBe('SHIP-A');
  expect(listParams.get('pallet_no')).toBe('PAL-A');
  expect(listParams.get('drawing_no')).toBe('DRAW-B');
  expect(listParams.get('item_name')).toBe('ITEM-C');
  expect(listParams.get('material_spec')).toBe('SPEC-B');
  expect(listParams.get('object_type')).toBe('PALLET');
  expect(listParams.get('stock_status')).toBe('PARTIAL_OUT');
  expect(listParams.get('q')).toBe('SHIP');
  expect(listParams.get('has_pallet')).toBe('true');
  expect(listParams.get('offset')).toBe('0');
  expect(listParams.get('limit')).toBe('50');

  const summaryParams = lastSummaryParams();
  for (const [key, value] of [
    ['ship_no', 'SHIP-A'],
    ['pallet_no', 'PAL-A'],
    ['drawing_no', 'DRAW-B'],
    ['item_name', 'ITEM-C'],
    ['material_spec', 'SPEC-B'],
    ['object_type', 'PALLET'],
    ['stock_status', 'PARTIAL_OUT'],
    ['q', 'SHIP'],
    ['has_pallet', 'true'],
  ]) {
    expect(summaryParams.get(key)).toBe(value);
  }
  expect(summaryParams.has('actual_storage_location')).toBe(false);
  expect(summaryParams.has('location_missing')).toBe(false);
  expect(summaryParams.has('limit')).toBe(false);
  expect(summaryParams.has('offset')).toBe(false);

  const url = locationParams();
  expect(url.get('ship_no')).toBe('SHIP-A');
  expect(url.get('pallet_no')).toBe('PAL-A');
  expect(url.get('drawing_no')).toBe('DRAW-B');
  expect(url.get('item_name')).toBe('ITEM-C');
  expect(url.get('material_spec')).toBe('SPEC-B');
  expect(url.get('object_type')).toBe('PALLET');
  expect(url.get('stock_status')).toBe('PARTIAL_OUT');
  expect(url.get('q')).toBe('SHIP');
  expect(url.get('has_pallet')).toBe('true');
  expect(screen.getByLabelText('船号')).toHaveValue('SHIP-A');
  expect(screen.getByTestId('prewarehouse-instock-no-match')).toBeInTheDocument();
});

test('F215 空白文本不提交、本地超长拦截不发送；枚举即时生效并回到 offset 0', async () => {
  server.objects = Array.from({ length: 60 }, (_, index) => objectFixture({
    object_id: `pallet:1:${String(index).padStart(32, '0')}`,
    ship_no: `SHIP-${String(index).padStart(2, '0')}`,
    pallet_no: `PAL-${String(index).padStart(2, '0')}`,
    pallet_nos: [`PAL-${String(index).padStart(2, '0')}`],
  }));
  render(routerTree());
  await waitForInitialLoad();
  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await waitFor(() => expect(lastListParams().get('offset')).toBe('50'));

  const beforeBlank = listCalls().length;
  typeColumn('船号', '    ');
  fireEvent.submit(screen.getByLabelText('船号').closest('form'));
  await act(async () => { await Promise.resolve(); });
  expect(listCalls()).toHaveLength(beforeBlank);
  expect(lastListParams().has('ship_no')).toBe(false);
  expect(locationSearch()).toBe('');

  typeColumn('船号', 'X'.repeat(256));
  applyColumns();
  expect(await screen.findByTestId('prewarehouse-instock-column-error'))
    .toHaveTextContent('船号最多 255 个字符，未应用。');
  expect(listCalls()).toHaveLength(beforeBlank);
  expect(locationSearch()).toBe('');

  typeColumn('船号', '  SHIP-0  ');
  applyColumns();
  await waitFor(() => expect(lastListParams().get('ship_no')).toBe('SHIP-0'));
  expect(lastListParams().get('offset')).toBe('0');
  expect(locationParams().get('ship_no')).toBe('SHIP-0');
  expect(listCalls()).toHaveLength(beforeBlank + 1);

  fireEvent.change(screen.getByLabelText('对象类型'), { target: { value: 'DRAWING' } });
  await waitFor(() => expect(lastListParams().get('object_type')).toBe('DRAWING'));
  expect(lastListParams().get('offset')).toBe('0');
  expect(lastListParams().get('ship_no')).toBe('SHIP-0');
  fireEvent.change(screen.getByLabelText('库存状态'), { target: { value: 'IN_STOCK' } });
  await waitFor(() => expect(lastListParams().get('stock_status')).toBe('IN_STOCK'));
  expect(locationParams().get('object_type')).toBe('DRAWING');
  expect(locationParams().get('stock_status')).toBe('IN_STOCK');

  fireEvent.change(screen.getByLabelText('对象类型'), { target: { value: '' } });
  await waitFor(() => expect(lastListParams().has('object_type')).toBe(false));
  expect(locationParams().has('object_type')).toBe(false);
});

test('F215 URL 恢复/刷新/前进后退保留新筛选并复位 offset；非法 URL 值丢弃', async () => {
  const params = new URLSearchParams();
  params.set('ship_no', '  SHIP-A  ');
  params.set('pallet_no', 'PAL-A');
  params.set('drawing_no', 'DRAW-B');
  params.set('item_name', 'ITEM-C');
  params.set('material_spec', 'SPEC-B');
  params.set('object_type', 'PALLET');
  params.set('stock_status', 'PARTIAL_OUT');
  params.set('offset', '50');
  render(routerTree(`${ROUTE}?${params.toString()}`));
  await waitForInitialLoad();

  const restored = lastListParams();
  expect(restored.get('ship_no')).toBe('SHIP-A');
  expect(restored.get('pallet_no')).toBe('PAL-A');
  expect(restored.get('drawing_no')).toBe('DRAW-B');
  expect(restored.get('item_name')).toBe('ITEM-C');
  expect(restored.get('material_spec')).toBe('SPEC-B');
  expect(restored.get('object_type')).toBe('PALLET');
  expect(restored.get('stock_status')).toBe('PARTIAL_OUT');
  expect(restored.get('offset')).toBe('0');
  expect(screen.getByLabelText('船号')).toHaveValue('SHIP-A');
  expect(screen.getByLabelText('物资规格')).toHaveValue('SPEC-B');
  expect(screen.getByLabelText('对象类型')).toHaveValue('PALLET');
  expect(screen.getByLabelText('库存状态')).toHaveValue('PARTIAL_OUT');
  expect(lastSummaryParams().get('ship_no')).toBe('SHIP-A');
  expect(lastSummaryParams().get('stock_status')).toBe('PARTIAL_OUT');

  const searchAfterLoad = locationSearch();
  cleanup();
  render(routerTree(`${ROUTE}${searchAfterLoad}`));
  await waitForInitialLoad();
  expect(lastListParams().get('ship_no')).toBe('SHIP-A');
  expect(lastListParams().get('offset')).toBe('0');
  expect(screen.getByLabelText('船号')).toHaveValue('SHIP-A');

  fireEvent.change(screen.getByLabelText('库存状态'), { target: { value: 'IN_STOCK' } });
  await waitFor(() => expect(lastListParams().get('stock_status')).toBe('IN_STOCK'));
  typeColumn('船号', 'SHIP-B');
  applyColumns();
  await waitFor(() => expect(lastListParams().get('ship_no')).toBe('SHIP-B'));

  await act(async () => { nav.current(-1); });
  await waitFor(() => expect(lastListParams().get('stock_status')).toBe('IN_STOCK'));
  await waitFor(() => expect(lastListParams().get('ship_no')).toBe('SHIP-A'));
  expect(screen.getByLabelText('船号')).toHaveValue('SHIP-A');
  expect(screen.getByLabelText('库存状态')).toHaveValue('IN_STOCK');

  await act(async () => { nav.current(1); });
  await waitFor(() => expect(lastListParams().get('ship_no')).toBe('SHIP-B'));
  expect(lastListParams().get('stock_status')).toBe('IN_STOCK');
  expect(screen.getByLabelText('船号')).toHaveValue('SHIP-B');

  cleanup();
  const invalid = new URLSearchParams();
  invalid.set('object_type', 'UNKNOWN');
  invalid.set('stock_status', 'BAD');
  invalid.set('ship_no', 'X'.repeat(256));
  invalid.set('pallet_no', 'Y'.repeat(129));
  invalid.set('drawing_no', 'Z'.repeat(256));
  invalid.set('item_name', 'I'.repeat(501));
  invalid.set('material_spec', 'M'.repeat(501));
  render(routerTree(`${ROUTE}?${invalid.toString()}`));
  await waitForInitialLoad();
  const invalidList = lastListParams();
  for (const key of [
    'object_type',
    'stock_status',
    'ship_no',
    'pallet_no',
    'drawing_no',
    'item_name',
    'material_spec',
  ]) {
    expect(invalidList.has(key)).toBe(false);
  }
  expect(invalidList.get('limit')).toBe('50');
  expect(screen.getByLabelText('对象类型')).toHaveValue('');
  expect(screen.getByLabelText('库存状态')).toHaveValue('');
  expect(screen.getByLabelText('船号')).toHaveValue('');
});

test('F215 切仓重建时 offset 归零、未应用草稿清空，已应用筛选仍随 URL 发送', async () => {
  server.objects = Array.from({ length: 60 }, (_, index) => objectFixture({
    object_id: `pallet:1:${String(index).padStart(32, '0')}`,
    ship_no: 'SHIP-W',
    pallet_no: `PAL-${String(index).padStart(2, '0')}`,
  }));
  const view = render(routerTree(`${ROUTE}?ship_no=SHIP-W&stock_status=IN_STOCK`));
  await waitForInitialLoad();
  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await waitFor(() => expect(lastListParams().get('offset')).toBe('50'));
  typeColumn('图号', 'DRAFT-NOT-APPLIED');

  warehouseState.warehouseId = 2;
  server.objectsByWarehouse = { 2: [] };
  view.rerender(routerTree());
  await waitFor(() => expect(lastListParams().get('warehouse_id')).toBe('2'));
  await waitFor(() => expect(screen.getByTestId('prewarehouse-instock-no-match')).toBeInTheDocument());
  const switched = lastListParams();
  expect(switched.get('offset')).toBe('0');
  expect(switched.get('ship_no')).toBe('SHIP-W');
  expect(switched.get('stock_status')).toBe('IN_STOCK');
  expect(screen.getByLabelText('船号')).toHaveValue('SHIP-W');
  expect(screen.getByLabelText('图号')).toHaveValue('');
});

test('F215 新列筛选与实际库位/送货单/来源/has_pallet 并存 AND；汇总不带库位维度', async () => {
  render(routerTree());
  await waitForInitialLoad();
  const cardA = screen.getAllByTestId('prewarehouse-location-card')
    .find((node) => node.textContent.includes(LOCATION_A));
  fireEvent.click(cardA);
  await waitFor(() => expect(lastListParams().getAll('actual_storage_location')).toEqual([LOCATION_A]));

  fireEvent.change(screen.getByLabelText('是否有托盘'), { target: { value: 'false' } });
  await waitFor(() => expect(lastListParams().get('has_pallet')).toBe('false'));
  fireEvent.change(screen.getByLabelText('精确送货单号'), { target: { value: ' DN-A ' } });
  fireEvent.click(screen.getByRole('button', { name: '添加送货单' }));
  await waitFor(() => expect(lastListParams().getAll('delivery_note_no')).toEqual(['DN-A']));
  typeColumn('物资规格', 'SPEC-B');
  fireEvent.change(screen.getByLabelText('库存状态'), { target: { value: 'IN_STOCK' } });
  await waitFor(() => expect(lastListParams().get('stock_status')).toBe('IN_STOCK'));
  applyColumns();
  await waitFor(() => expect(lastListParams().get('material_spec')).toBe('SPEC-B'));

  const listParams = lastListParams();
  expect(listParams.getAll('actual_storage_location')).toEqual([LOCATION_A]);
  expect(listParams.get('has_pallet')).toBe('false');
  expect(listParams.getAll('delivery_note_no')).toEqual(['DN-A']);
  expect(listParams.get('material_spec')).toBe('SPEC-B');
  expect(listParams.get('stock_status')).toBe('IN_STOCK');

  const summaryParams = lastSummaryParams();
  expect(summaryParams.get('has_pallet')).toBe('false');
  expect(summaryParams.getAll('delivery_note_no')).toEqual(['DN-A']);
  expect(summaryParams.get('material_spec')).toBe('SPEC-B');
  expect(summaryParams.get('stock_status')).toBe('IN_STOCK');
  expect(summaryParams.has('actual_storage_location')).toBe(false);
  expect(summaryParams.has('location_missing')).toBe(false);
  expect(screen.getByTestId('prewarehouse-instock-no-match')).toBeInTheDocument();
});

test('F215 导出按钮按 inbound 读权限显示：所有可读角色可用，无权限不显示且不请求', async () => {
  const readableRoles = ['ADMIN', 'SHIPYARD_MANAGER', 'OUTBOUND', 'VIEWER', 'RECEIVER', 'USER'];
  for (const role of readableRoles) {
    cleanup();
    authState.user = { role, allowed_pages: role === 'ADMIN' ? [] : ['inbound'] };
    render(routerTree());
    await waitForInitialLoad();
    expect(screen.getByTestId('prewarehouse-instock-export')).toBeEnabled();
    expect(screen.queryByTestId('prewarehouse-locations-no-access')).toBeNull();
  }

  cleanup();
  authState.user = { role: 'VIEWER', allowed_pages: [] };
  const before = exportCalls().length;
  render(routerTree());
  await waitFor(() => expect(
    screen.getByTestId('prewarehouse-locations-no-access'),
  ).toBeInTheDocument());
  expect(screen.queryByTestId('prewarehouse-instock-export')).toBeNull();
  expect(exportCalls()).toHaveLength(before);
});

test('F215 导出只带当前已应用筛选、无 limit/offset；Blob/filename*/revoke 正常且不渲染 CSV', async () => {
  const clickedLinks = installAnchorClickSpy();
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  const csvMarker = 'CSV_SECRET_MARKER_215';
  const csvBlob = new Blob([`仓库ID,对象ID\n${csvMarker},row\n`], { type: 'text/csv;charset=utf-8' });
  const exportFile = 'prewarehouse-in-stock-20261228-221500.csv';
  server.exportHandler = (url) => {
    expect(url.searchParams.get('ship_no')).toBe('SHIP-A');
    expect(url.searchParams.getAll('delivery_note_no')).toEqual(['DN-A']);
    return okBlob(csvBlob, {
      'Content-Disposition': `attachment; filename="fallback.csv"; filename*=UTF-8''${encodeURIComponent(exportFile)}`,
      'Content-Type': 'text/csv; charset=utf-8',
    });
  };

  render(routerTree());
  await waitForInitialLoad();
  fireEvent.change(screen.getByLabelText('关键词'), { target: { value: 'SHIP-A' } });
  fireEvent.click(screen.getByRole('button', { name: '筛选', exact: true }));
  await waitFor(() => expect(lastListParams().get('q')).toBe('SHIP-A'));
  fireEvent.change(screen.getByLabelText('精确送货单号'), { target: { value: ' DN-A ' } });
  fireEvent.click(screen.getByRole('button', { name: '添加送货单' }));
  await waitFor(() => expect(lastListParams().getAll('delivery_note_no')).toEqual(['DN-A']));
  typeColumn('船号', 'SHIP-A');
  typeColumn('物资规格', 'SPEC-A');
  fireEvent.change(screen.getByLabelText('对象类型'), { target: { value: 'PALLET' } });
  await waitFor(() => expect(lastListParams().get('object_type')).toBe('PALLET'));
  applyColumns();
  await waitFor(() => expect(lastListParams().get('ship_no')).toBe('SHIP-A'));
  await waitFor(() => expect(lastListParams().get('material_spec')).toBe('SPEC-A'));

  typeColumn('图号', 'UNCOMMITTED-DRAWING');
  const listBefore = listCalls().length;
  const summaryBefore = summaryCalls().length;

  fireEvent.click(screen.getByTestId('prewarehouse-instock-export'));
  const feedback = await screen.findByTestId('prewarehouse-instock-export-feedback');
  await waitFor(() => expect(feedback).toHaveTextContent(`已开始下载导出文件：${exportFile}`));
  await waitFor(() => expect(clickedLinks).toHaveLength(1));

  expect(exportCalls()).toHaveLength(1);
  const exportCall = exportCalls()[0];
  const params = queryParams(exportCall.path);
  expect(params.get('warehouse_id')).toBe('1');
  expect(params.get('q')).toBe('SHIP-A');
  expect(params.getAll('delivery_note_no')).toEqual(['DN-A']);
  expect(params.get('ship_no')).toBe('SHIP-A');
  expect(params.get('material_spec')).toBe('SPEC-A');
  expect(params.get('object_type')).toBe('PALLET');
  expect(params.has('drawing_no')).toBe(false);
  expect(params.has('limit')).toBe(false);
  expect(params.has('offset')).toBe(false);
  expect(exportCall.options.signal).toBeInstanceOf(AbortSignal);
  expect(exportCall.options.signal.aborted).toBe(false);
  expect(exportCall.options.cache).toBe('no-store');
  expect(exportCall.options.silentPermissionDenied).toBe(true);
  expect(exportCall.options.skipAuthRedirect).toBe(true);

  expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  expect(URL.createObjectURL.mock.calls[0][0]).toBe(csvBlob);
  expect(clickedLinks[0].download).toBe(exportFile);
  expect(clickedLinks[0].getAttribute('href')).toBe('blob:instock-export');
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:instock-export');
  expect(document.body.textContent).not.toContain(csvMarker);
  expect(logSpy).not.toHaveBeenCalled();
  expect(errorSpy).not.toHaveBeenCalled();
  expect(listCalls()).toHaveLength(listBefore);
  expect(summaryCalls()).toHaveLength(summaryBefore);
});

test('F215 导出文件名优先 Content-Disposition，缺失/非法回退稳定名；空表头仍下载并提示', async () => {
  const clickedLinks = installAnchorClickSpy();
  const cases = [
    { headers: {}, expected: 'prewarehouse-in-stock.csv' },
    {
      headers: { 'Content-Disposition': 'attachment; filename="plain-name.csv"' },
      expected: 'plain-name.csv',
    },
    {
      headers: { 'Content-Disposition': 'attachment; filename="../../evil.csv"' },
      expected: 'evil.csv',
    },
    {
      headers: { 'Content-Disposition': 'attachment; filename="not-csv.txt"' },
      expected: 'prewarehouse-in-stock.csv',
    },
    {
      headers: {
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent('在库明细.csv')}`,
      },
      expected: '在库明细.csv',
    },
    {
      headers: { 'Content-Disposition': 'attachment; filename="empty-header.csv"' },
      expected: 'empty-header.csv',
      blobText: '仓库ID,对象ID\n',
    },
  ];

  for (const [index, item] of cases.entries()) {
    cleanup();
    resetServer();
    URL.createObjectURL.mockClear();
    URL.revokeObjectURL.mockClear();
    clickedLinks.length = 0;
    const blob = new Blob([item.blobText ?? `header-${index}\nrow-${index}\n`], {
      type: 'text/csv; charset=utf-8',
    });
    server.exportHandler = () => okBlob(blob, item.headers);
    render(routerTree());
    await waitForInitialLoad();
    const button = screen.getByTestId('prewarehouse-instock-export');
    fireEvent.click(button);
    await waitFor(() => expect(clickedLinks).toHaveLength(1));
    expect(clickedLinks[0].download).toBe(item.expected);
    const feedback = screen.getByTestId('prewarehouse-instock-export-feedback');
    await waitFor(() => expect(feedback).toHaveTextContent(
      `已开始下载导出文件：${item.expected}`,
    ));
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    expect(URL.createObjectURL.mock.calls[0][0]).toBe(blob);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(button).toBeEnabled());
  }
});

test('F215 导出 loading 时按钮禁用，重复点击只发一次；完成后恢复可点', async () => {
  const clickedLinks = installAnchorClickSpy();
  const pending = deferred();
  const bodyReady = deferred();
  server.exportHandler = () => pending.promise.then((response) => ({
    ...response,
    blob: () => bodyReady.promise,
  }));

  render(routerTree());
  await waitForInitialLoad();
  const button = screen.getByTestId('prewarehouse-instock-export');
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() => expect(button).toBeDisabled());
  expect(button).toHaveTextContent('正在导出 CSV…');
  fireEvent.click(button);
  expect(exportCalls()).toHaveLength(1);

  pending.resolve({
    ok: true,
    status: 200,
    headers: responseHeaders({ 'Content-Disposition': 'attachment; filename="once.csv"' }),
  });
  await act(async () => { await Promise.resolve(); });
  fireEvent.click(button);
  expect(exportCalls()).toHaveLength(1);

  const blob = new Blob(['header\n'], { type: 'text/csv' });
  await act(async () => { bodyReady.resolve(blob); await Promise.resolve(); });
  await waitFor(() => expect(clickedLinks).toHaveLength(1));
  await waitFor(() => expect(button).toBeEnabled());
  expect(button).toHaveTextContent('导出 CSV');
  expect(exportCalls()).toHaveLength(1);
});

test('F215 导出 401/403 本地权限文案，不下载、不回显服务端原文、不自动重试', async () => {
  const clickedLinks = installAnchorClickSpy();
  const cases = [
    ['登录状态已失效或当前账号无权导出在库 CSV → 请重新登录后再试。', 401],
    ['当前账号无权导出在库 CSV → 请联系管理员。', 403],
  ];
  for (const [expected, status] of cases) {
    cleanup();
    resetServer();
    URL.createObjectURL.mockClear();
    URL.revokeObjectURL.mockClear();
    clickedLinks.length = 0;
    server.exportHandler = () => errorJson(
      { error: 'forbidden', message: '服务端原文不应显示' },
      status,
    );
    render(routerTree());
    await waitForInitialLoad();
    fireEvent.click(screen.getByTestId('prewarehouse-instock-export'));
    const feedback = await screen.findByTestId('prewarehouse-instock-export-feedback');
    await waitFor(() => expect(feedback).toHaveTextContent(expected));
    expect(feedback).toHaveAttribute('role', 'alert');
    expect(feedback).not.toHaveTextContent('服务端原文');
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(exportCalls()).toHaveLength(1);
    expect(clickedLinks).toHaveLength(0);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(screen.getByTestId('prewarehouse-instock-export')).toBeEnabled();
  }
});

test('F215 导出 409/422/5xx/网络失败本地文案、不自动重发，手动重试成功', async () => {
  const clickedLinks = installAnchorClickSpy();
  const cases = [
    { status: 409, expected: '当前状态无法导出在库 CSV → 请刷新后重试。' },
    { status: 422, expected: '当前筛选条件无法导出在库 CSV → 请检查筛选条件后重试。' },
    { status: 500, expected: '导出服务暂时不可用 → 请稍后手动重试。' },
    { status: 503, expected: '导出服务暂时不可用 → 请稍后手动重试。' },
    { network: true, expected: '网络异常，CSV 未导出 → 请检查网络后稍后手动重试。' },
  ];
  for (const testCase of cases) {
    cleanup();
    resetServer();
    URL.createObjectURL.mockClear();
    URL.revokeObjectURL.mockClear();
    clickedLinks.length = 0;
    let attempts = 0;
    const blob = new Blob(['ok\n'], { type: 'text/csv' });
    server.exportHandler = () => {
      attempts += 1;
      if (attempts === 1) {
        if (testCase.network) return Promise.reject(new Error('offline'));
        return errorJson({ error: 'x', message: '服务端原文不应显示' }, testCase.status);
      }
      return okBlob(blob, { 'Content-Disposition': 'attachment; filename="retry-ok.csv"' });
    };
    render(routerTree());
    await waitForInitialLoad();
    fireEvent.click(screen.getByTestId('prewarehouse-instock-export'));
    const feedback = await screen.findByTestId('prewarehouse-instock-export-feedback');
    await waitFor(() => expect(feedback).toHaveTextContent(testCase.expected));
    expect(feedback).not.toHaveTextContent('服务端原文');
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(exportCalls()).toHaveLength(1);
    expect(clickedLinks).toHaveLength(0);
    const button = screen.getByTestId('prewarehouse-instock-export');
    expect(button).toBeEnabled();
    fireEvent.click(button);
    await waitFor(() => expect(clickedLinks).toHaveLength(1));
    expect(exportCalls()).toHaveLength(2);
    expect(clickedLinks[0].download).toBe('retry-ok.csv');
    await waitFor(() => expect(feedback).toHaveTextContent(
      '已开始下载导出文件：retry-ok.csv',
    ));
  }
});

test('F215 切仓/卸载中断导出并隔离迟到响应；新仓导出独立成功', async () => {
  const clickedLinks = installAnchorClickSpy();
  const pending = deferred();
  server.exportHandler = () => pending.promise;
  const view = render(routerTree());
  await waitForInitialLoad();
  fireEvent.click(screen.getByTestId('prewarehouse-instock-export'));
  await waitFor(() => expect(exportCalls()).toHaveLength(1));
  expect(screen.getByTestId('prewarehouse-instock-export')).toBeDisabled();
  const oldSignal = exportCalls()[0].options.signal;

  const newUrls = [];
  server.objectsByWarehouse = { 2: [] };
  server.exportHandler = (url) => {
    newUrls.push(url);
    return okBlob(new Blob(['warehouse-2\n'], { type: 'text/csv' }), {
      'Content-Disposition': 'attachment; filename="warehouse-2.csv"',
    });
  };
  warehouseState.warehouseId = 2;
  view.rerender(routerTree());
  await waitFor(() => expect(oldSignal.aborted).toBe(true));
  await waitFor(() => expect(
    screen.getByTestId('prewarehouse-instock-export'),
  ).toBeEnabled());
  expect(screen.queryByTestId('prewarehouse-instock-export-feedback')).toBeNull();

  pending.resolve({
    ok: true,
    status: 200,
    headers: responseHeaders({ 'Content-Disposition': 'attachment; filename="stale.csv"' }),
    blob: () => Promise.resolve(new Blob(['stale\n'], { type: 'text/csv' })),
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(clickedLinks).toHaveLength(0);
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  expect(screen.queryByTestId('prewarehouse-instock-export-feedback')).toBeNull();

  fireEvent.click(screen.getByTestId('prewarehouse-instock-export'));
  await waitFor(() => expect(clickedLinks).toHaveLength(1));
  expect(clickedLinks[0].download).toBe('warehouse-2.csv');
  expect(newUrls).toHaveLength(1);
  expect(newUrls[0].searchParams.get('warehouse_id')).toBe('2');
  await waitFor(() => expect(
    screen.getByTestId('prewarehouse-instock-export-feedback'),
  ).toHaveTextContent('已开始下载导出文件：warehouse-2.csv'));

  clickedLinks.length = 0;
  URL.createObjectURL.mockClear();
  URL.revokeObjectURL.mockClear();
  cleanup();
  resetServer();
  warehouseState.warehouseId = 1;
  const pendingTwo = deferred();
  server.exportHandler = () => pendingTwo.promise;
  const unmountedView = render(routerTree());
  await waitForInitialLoad();
  fireEvent.click(screen.getByTestId('prewarehouse-instock-export'));
  await waitFor(() => expect(exportCalls()).toHaveLength(1));
  const signalTwo = exportCalls()[0].options.signal;
  unmountedView.unmount();
  expect(signalTwo.aborted).toBe(true);
  pendingTwo.resolve({
    ok: true,
    status: 200,
    headers: responseHeaders({ 'Content-Disposition': 'attachment; filename="late.csv"' }),
    blob: () => Promise.resolve(new Blob(['late\n'], { type: 'text/csv' })),
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(clickedLinks).toHaveLength(0);
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  expect(URL.revokeObjectURL).not.toHaveBeenCalled();
});

test('F215 列表/汇总 422 显示本地可读筛选错误并可重试，不回显服务端原文', async () => {
  server.listErrors = [server.errorBody];
  render(routerTree());
  await waitForInitialLoad();
  const listAlert = (await screen.findByText(
    '筛选条件无效或超出长度限制 → 请调整筛选后重试。',
  )).closest('[role="alert"]');
  expect(listAlert).not.toBeNull();
  expect(screen.queryByText('服务端原文不应显示')).toBeNull();
  const listBefore = listCalls().length;
  fireEvent.click(within(listAlert).getByRole('button', { name: '重试' }));
  await waitFor(() => expect(listCalls().length).toBeGreaterThan(listBefore));
  await waitFor(() => expect(screen.queryByText(
    '筛选条件无效或超出长度限制 → 请调整筛选后重试。',
  )).toBeNull());
  await waitFor(() => expect(screen.getByText('SHIP-A')).toBeInTheDocument());

  cleanup();
  resetServer();
  server.summaryErrors = [server.errorBody];
  render(routerTree());
  await waitForInitialLoad();
  const summaryAlert = (await screen.findByText(
    '筛选条件无效或超出长度限制 → 请调整筛选后重试。',
  )).closest('[role="alert"]');
  expect(summaryAlert).not.toBeNull();
  expect(screen.queryByText('服务端原文不应显示')).toBeNull();
  const summaryBefore = callsFor(LOCATIONS_PATH).length;
  fireEvent.click(within(summaryAlert).getByRole('button', { name: '重试' }));
  await waitFor(() => expect(callsFor(LOCATIONS_PATH).length).toBeGreaterThan(summaryBefore));
  await waitFor(() => expect(screen.queryByText(
    '筛选条件无效或超出长度限制 → 请调整筛选后重试。',
  )).toBeNull());
  await waitFor(() => expect(screen.getByTestId('prewarehouse-location-grid')).toBeInTheDocument());
});

test('F215 导出与列表/汇总相互独立：列表失败仍可导出，导出失败不丢当前列表', async () => {
  const clickedLinks = installAnchorClickSpy();
  server.listErrors = [server.errorBody];
  server.exportHandler = () => okBlob(new Blob(['independent\n'], { type: 'text/csv' }), {
    'Content-Disposition': 'attachment; filename="independent.csv"',
  });
  render(routerTree());
  await waitForInitialLoad();
  expect(screen.getByText('筛选条件无效或超出长度限制 → 请调整筛选后重试。'))
    .toBeInTheDocument();
  fireEvent.click(screen.getByTestId('prewarehouse-instock-export'));
  await waitFor(() => expect(clickedLinks).toHaveLength(1));
  expect(clickedLinks[0].download).toBe('independent.csv');

  cleanup();
  resetServer();
  clickedLinks.length = 0;
  URL.createObjectURL.mockClear();
  URL.revokeObjectURL.mockClear();
  server.exportHandler = () => errorJson({ error: 'x' }, 500);
  render(routerTree());
  await waitForInitialLoad();
  expect(screen.getByText('SHIP-A')).toBeInTheDocument();
  const listBefore = listCalls().length;
  fireEvent.click(screen.getByTestId('prewarehouse-instock-export'));
  const feedback = await screen.findByTestId('prewarehouse-instock-export-feedback');
  await waitFor(() => expect(feedback).toHaveTextContent('导出服务暂时不可用'));
  expect(screen.getByText('SHIP-A')).toBeInTheDocument();
  expect(listCalls()).toHaveLength(listBefore);
});

test('F215 英文界面同步列筛选、导出按钮与本地错误/成功反馈', async () => {
  await i18n.changeLanguage('en');
  const clickedLinks = installAnchorClickSpy();
  server.exportHandler = () => okBlob(new Blob(['a\n'], { type: 'text/csv' }), {
    'Content-Disposition': 'attachment; filename="en-export.csv"',
  });
  render(routerTree());
  await waitForInitialLoad();
  expect(screen.getByLabelText('Ship no.')).toBeInTheDocument();
  expect(screen.getByLabelText('Pallet no.')).toBeInTheDocument();
  expect(screen.getByLabelText('Drawing no.')).toBeInTheDocument();
  expect(screen.getByLabelText('Item name')).toBeInTheDocument();
  expect(screen.getByLabelText('Material specification')).toBeInTheDocument();
  expect(screen.getByLabelText('Object type')).toBeInTheDocument();
  expect(screen.getByLabelText('Stock status')).toBeInTheDocument();
  expect(screen.getByTestId('prewarehouse-instock-column-apply'))
    .toHaveTextContent('Apply column filters');
  expect(screen.getByTestId('prewarehouse-instock-export')).toHaveTextContent('Export CSV');
  expect(screen.getByRole('option', { name: 'Pallet' })).toBeInTheDocument();
  expect(screen.getByRole('option', { name: 'Drawing' })).toBeInTheDocument();
  expect(screen.getByRole('option', { name: 'Partially shipped' })).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText('Ship no.'), { target: { value: 'SHIP-A' } });
  fireEvent.click(screen.getByTestId('prewarehouse-instock-column-apply'));
  await waitFor(() => expect(lastListParams().get('ship_no')).toBe('SHIP-A'));

  fireEvent.change(screen.getByLabelText('Ship no.'), { target: { value: 'X'.repeat(256) } });
  fireEvent.click(screen.getByTestId('prewarehouse-instock-column-apply'));
  expect(await screen.findByTestId('prewarehouse-instock-column-error'))
    .toHaveTextContent('Ship no. must be at most 255 characters; not applied.');

  fireEvent.click(screen.getByTestId('prewarehouse-instock-export'));
  const feedback = await screen.findByTestId('prewarehouse-instock-export-feedback');
  await waitFor(() => expect(feedback).toHaveTextContent(
    'Export download started: en-export.csv',
  ));
  expect(clickedLinks).toHaveLength(1);

  cleanup();
  resetServer();
  server.exportHandler = () => errorJson({ error: 'forbidden', message: 'server text' }, 403);
  render(routerTree());
  await waitForInitialLoad();
  fireEvent.click(screen.getByTestId('prewarehouse-instock-export'));
  const error = await screen.findByTestId('prewarehouse-instock-export-feedback');
  await waitFor(() => expect(error).toHaveTextContent(
    'This account cannot export in-stock CSV → contact an administrator.',
  ));
  expect(error).not.toHaveTextContent('server text');
});

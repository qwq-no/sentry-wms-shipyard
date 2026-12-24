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
import ShipyardPrewarehouse from '../pages/ShipyardPrewarehouse.jsx';

const LOCATION_A = 'A-01 / RACK-1';
const LOCATION_B = 'B-02';
const LOCATION_EMPTY = 'C-EMPTY';

const GROUP = {
  group_id: '44444444-4444-4444-4444-444444444444',
  ship_no: 'H137-OVERVIEW',
  pallet_no: 'P137-OVERVIEW',
  item_count: 1,
  listed_quantity_total: '4.0000',
  actual_quantity_total: '4.0000',
  difference_quantity_total: '0.0000',
  inventory_quantity_total: '4.0000',
  actual_storage_location: LOCATION_A,
  storage_location: 'EXCEL-SOURCE',
};

const DETAIL = {
  pallet_group: GROUP,
  items: [{
    item_id: 'item-137',
    drawing_no: 'D137-1',
    item_name: '已收物资',
    unit: '件',
    listed_quantity: '4.0000',
    actual_quantity: '4.0000',
    difference_quantity: '0.0000',
    inventory_quantity: '4.0000',
  }],
  receipt: {
    receipt_id: 'receipt-137',
    received_by: 'receiver-137',
    received_at: '2026-12-24T12:00:00',
    note: '',
    actual_storage_location: LOCATION_A,
  },
};

const LOCATION_ROWS = [
  {
    actual_storage_location: LOCATION_A,
    pallet_count: 2,
    item_count: 3,
    actual_quantity_total: '14.0000',
    inventory_quantity_total: '11.0000',
    difference_quantity_total: '2.0000',
  },
  {
    actual_storage_location: LOCATION_B,
    pallet_count: 1,
    item_count: 4,
    actual_quantity_total: '9.0000',
    inventory_quantity_total: '9.0000',
    difference_quantity_total: '0.0000',
  },
];

let locationsPayload;
let currentLocation;

function LocationProbe() {
  const location = useLocation();
  useEffect(() => {
    currentLocation = location;
  }, [location]);
  return null;
}

function routerTree(initialEntry = '/shipyard-prewarehouse/locations') {
  return (
    <MemoryRouter initialEntries={[initialEntry]}>
      <LocationProbe />
      <Routes>
        <Route
          path="/shipyard-prewarehouse/locations"
          element={<ShipyardPrewarehouseLocations />}
        />
        <Route
          path="/shipyard-prewarehouse"
          element={<ShipyardPrewarehouse />}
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

function errorJson(data, status = 400) {
  return Promise.resolve({
    ok: false,
    status,
    json: () => Promise.resolve(data),
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  warehouseState.warehouseId = 1;
  authState.user = { role: 'ADMIN' };
  currentLocation = null;
  locationsPayload = {
    warehouse_id: 1,
    storage_locations: LOCATION_ROWS,
    total: LOCATION_ROWS.length,
  };
  await i18n.changeLanguage('zh-CN');

  api.get.mockImplementation((path) => {
    if (path === '/shipyard/prewarehouse/storage-locations?warehouse_id=1') {
      return okJson(locationsPayload);
    }
    if (path.startsWith('/shipyard/prewarehouse/pallet-groups?')) {
      const params = new URLSearchParams(path.split('?')[1]);
      const offset = Number(params.get('offset') || 0);
      const location = params.get('actual_storage_location');
      const rows = (!location || location === GROUP.actual_storage_location) && offset === 0
        ? [GROUP]
        : [];
      return okJson({
        pallet_groups: rows,
        total: rows.length,
        limit: 50,
        offset,
      });
    }
    if (path === `/shipyard/prewarehouse/pallet-groups/${GROUP.group_id}`) {
      return okJson(DETAIL);
    }
    return okJson({});
  });
  api.postForm.mockResolvedValue(okJson({
    pallet_group_count: 0,
    item_count: 0,
    skipped_no_pallet: { count: 0, rows: [] },
  }, 201));
});

test('按当前仓库加载两列卡片，显示实际库位名称、托盘数、物资条数与有货状态', async () => {
  render(routerTree());

  const grid = await screen.findByTestId('prewarehouse-location-grid');
  expect(grid).toHaveClass('prewarehouse-location-grid');
  expect(api.get).toHaveBeenCalledWith(
    '/shipyard/prewarehouse/storage-locations?warehouse_id=1',
  );
  expect(screen.getByRole('heading', { name: '库位总览' })).toBeInTheDocument();
  expect(screen.getByText(
    '仅展示已实收托盘所在的实际库位；点击卡片查看该库位的托盘。',
  )).toBeInTheDocument();

  const cards = within(grid).getAllByTestId('prewarehouse-location-card');
  expect(cards).toHaveLength(2);
  expect(cards[0]).toHaveAttribute(
    'href',
    '/shipyard-prewarehouse?actual_storage_location=A-01+%2F+RACK-1',
  );
  expect(cards[0]).toHaveClass('is-occupied');
  expect(cards[0]).toHaveAttribute('data-state', 'occupied');
  expect(cards[0]).toHaveTextContent(LOCATION_A);
  expect(cards[0]).toHaveTextContent('有货');
  expect(cards[0]).toHaveTextContent('2 托 · 3 条物资');

  expect(cards[1]).toHaveAttribute(
    'href',
    '/shipyard-prewarehouse?actual_storage_location=B-02',
  );
  expect(cards[1]).toHaveClass('is-occupied');
  expect(cards[1]).toHaveTextContent(LOCATION_B);
  expect(cards[1]).toHaveTextContent('1 托 · 4 条物资');

  expect(grid).not.toHaveTextContent('容量');
  expect(grid).not.toHaveTextContent('占用率');
  expect(grid).not.toHaveTextContent('%');
  expect(grid).not.toHaveTextContent('14.0000');
  expect(grid).not.toHaveTextContent('11.0000');
  expect(grid).not.toHaveTextContent('EXCEL-SOURCE');
});

test('pallet_count 为 0 的库位使用蓝色空状态并显示 0 托 · 0 条物资', async () => {
  locationsPayload = {
    warehouse_id: 1,
    storage_locations: [{
      actual_storage_location: LOCATION_EMPTY,
      pallet_count: 0,
      item_count: 0,
      actual_quantity_total: '7.0000',
      inventory_quantity_total: '7.0000',
      difference_quantity_total: '1.0000',
    }],
    total: 1,
  };
  render(routerTree());

  const card = await screen.findByTestId('prewarehouse-location-card');
  expect(card).toHaveClass('is-empty');
  expect(card).not.toHaveClass('is-occupied');
  expect(card).toHaveAttribute('data-state', 'empty');
  expect(card).toHaveTextContent(LOCATION_EMPTY);
  expect(card).toHaveTextContent('空库位');
  expect(card).toHaveTextContent('0 托 · 0 条物资');
  expect(card).not.toHaveTextContent('7.0000');
  expect(card).not.toHaveTextContent('容量');
  expect(card).not.toHaveTextContent('%');
});

test('加载中显示加载态，不提前显示空态或卡片', async () => {
  api.get.mockReturnValueOnce(new Promise(() => {}));
  const view = render(routerTree());

  expect(await screen.findByText('正在加载库位总览…')).toBeInTheDocument();
  expect(screen.queryByTestId('prewarehouse-location-grid')).toBeNull();
  expect(screen.queryAllByTestId('prewarehouse-location-card')).toHaveLength(0);
  expect(screen.queryByText(
    '当前仓库还没有已实收的实际库位 → 请前往前置仓到货导入交货明细并完成实收。',
  )).toBeNull();
  view.unmount();
});

test('空态不渲染卡片，可点击提示前往前置仓到货', async () => {
  locationsPayload = { warehouse_id: 1, storage_locations: [], total: 0 };
  render(routerTree());

  expect(await screen.findByText(
    '当前仓库还没有已实收的实际库位 → 请前往前置仓到货导入交货明细并完成实收。',
  )).toBeInTheDocument();
  expect(screen.queryByTestId('prewarehouse-location-grid')).toBeNull();
  expect(screen.queryAllByTestId('prewarehouse-location-card')).toHaveLength(0);
  const link = screen.getByRole('link', { name: '前往前置仓到货' });
  expect(link).toHaveAttribute('href', '/shipyard-prewarehouse');
  fireEvent.click(link);
  await waitFor(() => expect(currentLocation.pathname).toBe('/shipyard-prewarehouse'));
  expect(await screen.findByText('P137-OVERVIEW')).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: '前置仓到货' })).toBeInTheDocument();
});

test('库位总览加载失败显示重试，重试成功后恢复卡片', async () => {
  api.get.mockResolvedValueOnce(errorJson({ error: 'temporary_failure' }, 500));
  render(routerTree());

  expect(await screen.findByText(
    '库位总览加载失败 → 请点击「重试」再试。',
  )).toBeInTheDocument();
  expect(screen.queryByText('正在加载库位总览…')).toBeNull();
  expect(screen.queryByTestId('prewarehouse-location-grid')).toBeNull();
  expect(screen.queryByText(
    '当前仓库还没有已实收的实际库位 → 请前往前置仓到货导入交货明细并完成实收。',
  )).toBeNull();

  api.get.mockResolvedValueOnce(okJson(locationsPayload));
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByText(LOCATION_A)).toBeInTheDocument();
  expect(screen.queryByText('库位总览加载失败 → 请点击「重试」再试。')).toBeNull();
  expect(api.get).toHaveBeenCalledTimes(2);
});

test('切换仓库重新加载，旧仓库慢响应不会覆盖新仓库卡片', async () => {
  let resolveWarehouseOne;
  let resolveWarehouseTwo;
  api.get.mockImplementation((path) => {
    if (path === '/shipyard/prewarehouse/storage-locations?warehouse_id=1') {
      return new Promise((resolve) => {
        resolveWarehouseOne = resolve;
      });
    }
    if (path === '/shipyard/prewarehouse/storage-locations?warehouse_id=2') {
      return new Promise((resolve) => {
        resolveWarehouseTwo = resolve;
      });
    }
    return okJson({});
  });

  const view = render(routerTree());
  await waitFor(() => expect(resolveWarehouseOne).toBeTypeOf('function'));
  warehouseState.warehouseId = 2;
  view.rerender(routerTree());
  await waitFor(() => expect(resolveWarehouseTwo).toBeTypeOf('function'));
  await act(async () => {
    resolveWarehouseTwo(okJson({
      warehouse_id: 2,
      storage_locations: [{
        actual_storage_location: 'WH2-库位',
        pallet_count: 1,
        item_count: 2,
      }],
      total: 1,
    }));
  });
  expect(await screen.findByText('WH2-库位')).toBeInTheDocument();

  await act(async () => {
    resolveWarehouseOne(okJson({
      warehouse_id: 1,
      storage_locations: [{
        actual_storage_location: 'WH1-库位',
        pallet_count: 1,
        item_count: 2,
      }],
      total: 1,
    }));
  });
  expect(screen.getByText('WH2-库位')).toBeInTheDocument();
  expect(screen.queryByText('WH1-库位')).toBeNull();
  expect(api.get).toHaveBeenCalledWith(
    '/shipyard/prewarehouse/storage-locations?warehouse_id=2',
  );
});

test('未选择仓库时提示先选仓且不请求库位总览', () => {
  warehouseState.warehouseId = null;
  render(routerTree());

  expect(screen.getByRole('heading', { name: '库位总览' })).toBeInTheDocument();
  expect(screen.getByText('未选择仓库 → 请先在顶部选择仓库。')).toBeInTheDocument();
  expect(api.get).not.toHaveBeenCalled();
  expect(screen.queryByTestId('prewarehouse-location-grid')).toBeNull();
});

test('点击库位卡片进入前置仓到货页，URL 带编码后的实际库位筛选并可打开托盘详情', async () => {
  render(routerTree());

  const card = await screen.findByRole('link', { name: /A-01 \/ RACK-1/ });
  expect(card).toHaveAttribute(
    'href',
    '/shipyard-prewarehouse?actual_storage_location=A-01+%2F+RACK-1',
  );
  fireEvent.click(card);

  await waitFor(() => expect(currentLocation.pathname).toBe('/shipyard-prewarehouse'));
  expect(currentLocation.search).toBe(
    '?actual_storage_location=A-01+%2F+RACK-1',
  );
  expect(await screen.findByText('P137-OVERVIEW')).toBeInTheDocument();
  expect(api.get).toHaveBeenCalledWith(
    '/shipyard/prewarehouse/pallet-groups?warehouse_id=1&limit=50&offset=0&actual_storage_location=A-01+%2F+RACK-1',
  );
  expect(screen.getByLabelText('实际库位')).toHaveValue(LOCATION_A);

  fireEvent.click(screen.getByText('P137-OVERVIEW').closest('tr'));
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByRole('heading', { name: '前置仓托盘组详情' }))
    .toBeInTheDocument();
  expect(within(dialog).getByText('D137-1')).toBeInTheDocument();
});

test('库位总览路由只高亮库位总览，不同时高亮前置仓到货', () => {
  render(
    <MemoryRouter initialEntries={['/shipyard-prewarehouse/locations']}>
      <Sidebar />
    </MemoryRouter>,
  );

  expect(screen.getByRole('link', { name: '库位总览' })).toHaveClass('active');
  expect(screen.getByRole('link', { name: '前置仓到货' })).not.toHaveClass('active');
});

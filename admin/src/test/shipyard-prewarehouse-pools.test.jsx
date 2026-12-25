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
import ShipyardPrewarehousePools from '../pages/ShipyardPrewarehousePools.jsx';

const ROUTE = '/shipyard-prewarehouse/pools';
const POOLS_PATH = '/shipyard/prewarehouse/pools';
const POOL_A_ID = '11111111-1111-4111-8111-111111111111';
const POOL_B_ID = '22222222-2222-4222-8222-222222222222';
const POOL_W2_ID = '33333333-3333-4333-8333-333333333333';
const IMPORT_A_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const IMPORT_B_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const POOL_A = {
  pool_id: POOL_A_ID,
  warehouse_id: 1,
  ship_no: 'H-147-A',
  item_name: '钢管甲',
  specification: '规格甲',
  line_count: 2,
  listed_quantity_total: '5.7500',
  import_count: 2,
  created_at: '2026-12-24T09:05:00',
  updated_at: '2026-12-25T10:30:00',
  // These are deliberately poisoned to prove the view consumes only B146's pool shape.
  actual_quantity_total: '9876.5432',
  actual_storage_location: 'LEGACY-ACTUAL-SHOULD-NOT-SHOW',
  pallet_no: 'LEGACY-PALLET-SHOULD-NOT-SHOW',
  difference_quantity_total: '8765.4321',
  inventory_quantity_total: '7654.3210',
  outbound_quantity_total: '6543.2100',
};

const POOL_B = {
  pool_id: POOL_B_ID,
  warehouse_id: 1,
  ship_no: 'H-147-B',
  item_name: '法兰乙',
  specification: '',
  line_count: 1,
  listed_quantity_total: '2.0000',
  import_count: 1,
  created_at: '2026-12-24T11:00:00',
  updated_at: '2026-12-24T11:00:00',
};

const POOL_W2 = {
  ...POOL_B,
  pool_id: POOL_W2_ID,
  warehouse_id: 2,
  ship_no: 'H-147-W2',
  item_name: '西仓物资',
  specification: '西仓规格',
  listed_quantity_total: '8.1250',
};

const LINE_A1 = {
  line_id: 'aaaaaaaa-0000-4000-8000-000000000001',
  pool_id: POOL_A_ID,
  import_id: IMPORT_A_ID,
  source_row_no: 2,
  drawing_no: 'D-147-A1',
  item_name: '钢管甲',
  unit: '件',
  weight_kg: '12.5000',
  listed_quantity: '2.5000',
  delivery_note_no: 'DN-147-A1',
  po_no: 'PO-147-A1',
  po_line_no: '10',
  change_order_no: 'CO-147-A1',
  supplier: '供应商甲',
  receipt_date: '2026-12-23',
  storage_location: '来源-A1',
  remark: '备注甲一',
  raw_data: {
    托盘号: 'RAW-PALLET-SHOULD-NOT-SHOW',
    托盘描述: 'RAW-DESCRIPTION-SHOULD-NOT-SHOW',
  },
  created_at: '2026-12-24T09:05:00',
  actual_quantity: '9001.0000',
  difference_quantity: '9002.0000',
  inventory_quantity: '9003.0000',
  outbound_quantity: '9004.0000',
  actual_storage_location: 'LEGACY-ACTUAL-LINE-SHOULD-NOT-SHOW',
};

const LINE_A2 = {
  ...LINE_A1,
  line_id: 'aaaaaaaa-0000-4000-8000-000000000002',
  source_row_no: 3,
  drawing_no: null,
  unit: '件',
  weight_kg: null,
  listed_quantity: '3.2500',
  delivery_note_no: '',
  po_no: null,
  po_line_no: null,
  change_order_no: null,
  supplier: null,
  receipt_date: null,
  storage_location: null,
  remark: '',
  import_id: IMPORT_B_ID,
  raw_data: {
    托盘号: '／',
    托盘描述: '规格甲',
  },
};

const LINE_B1 = {
  ...LINE_A1,
  line_id: 'bbbbbbbb-0000-4000-8000-000000000001',
  pool_id: POOL_B_ID,
  import_id: IMPORT_B_ID,
  source_row_no: 4,
  drawing_no: 'D-147-B1',
  item_name: '法兰乙',
  unit: '套',
  weight_kg: '3.5000',
  listed_quantity: '2.0000',
  delivery_note_no: 'DN-147-B1',
  po_no: 'PO-147-B1',
  po_line_no: '20',
  change_order_no: 'CO-147-B1',
  supplier: '供应商乙',
  receipt_date: '2026-12-22',
  storage_location: '来源-B1',
  remark: '备注乙一',
};

const DETAIL_A = { pool: POOL_A, lines: [LINE_A1, LINE_A2] };
const DETAIL_B = { pool: POOL_B, lines: [LINE_B1] };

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
          path="/shipyard-prewarehouse/pools"
          element={<ShipyardPrewarehousePools />}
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

function queryParams(path) {
  return urlParts(path).searchParams;
}

function listCalls() {
  return server.calls.filter((path) => urlParts(path).pathname === POOLS_PATH);
}

function detailCalls() {
  return server.calls.filter((path) => {
    const { pathname } = urlParts(path);
    return pathname.startsWith(`${POOLS_PATH}/`);
  });
}

function takeFailure(name) {
  const remaining = server.failures[name] || 0;
  if (remaining <= 0) return false;
  server.failures[name] = remaining - 1;
  return true;
}

function poolsForWarehouse(warehouseId) {
  if (server.poolsByWarehouse && Object.hasOwn(server.poolsByWarehouse, warehouseId)) {
    return server.poolsByWarehouse[warehouseId];
  }
  return warehouseId === '1' ? server.pools : [];
}

function handleDefaultGet(path) {
  const url = urlParts(path);
  const pathname = url.pathname;

  if (pathname === POOLS_PATH) {
    if (takeFailure('list')) return errorJson({ error: 'temporary_failure' });
    const warehouseId = url.searchParams.get('warehouse_id') || '';
    const limit = Number(url.searchParams.get('limit') || '0');
    const offset = Number(url.searchParams.get('offset') || '0');
    let pools = poolsForWarehouse(warehouseId);
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    if (q) {
      pools = pools.filter((pool) => [pool.ship_no, pool.item_name, pool.specification]
        .some((value) => String(value || '').toLowerCase().includes(q)));
    }
    return okJson({
      warehouse_id: Number(warehouseId),
      pools: pools.slice(offset, offset + limit),
      total: server.totalOverride ?? pools.length,
      limit,
      offset,
    });
  }

  if (pathname.startsWith(`${POOLS_PATH}/`)) {
    const poolId = decodeURIComponent(pathname.slice(POOLS_PATH.length + 1));
    if ((server.detailFailures[poolId] || 0) > 0) {
      server.detailFailures[poolId] -= 1;
      return errorJson({ error: 'temporary_failure' });
    }
    const detail = server.details[poolId];
    if (!detail) return errorJson({ error: 'prewarehouse_pool_not_found' }, 404);
    return okJson(detail);
  }

  throw new Error(`Unexpected api.get call: ${path}`);
}

function resetServer() {
  server = {
    pools: [POOL_A, POOL_B],
    poolsByWarehouse: null,
    details: {
      [POOL_A_ID]: DETAIL_A,
      [POOL_B_ID]: DETAIL_B,
    },
    totalOverride: null,
    failures: {},
    detailFailures: {},
    override: null,
    calls: [],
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

function makePagedPools(count = 52) {
  return Array.from({ length: count }, (_, index) => ({
    ...POOL_A,
    pool_id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    ship_no: 'H-147-PAGE',
    item_name: `物资-${index}`,
    specification: '规格分页',
    listed_quantity_total: `${index + 1}.0000`,
    line_count: index + 1,
    import_count: 1,
    actual_quantity_total: undefined,
  }));
}

function renderPage(initialEntry = ROUTE) {
  return render(routerTree(initialEntry));
}

beforeEach(async () => {
  vi.clearAllMocks();
  warehouseState.warehouseId = 1;
  authState.user = { role: 'ADMIN' };
  currentLocation = null;
  navigatorRef = null;
  resetServer();
  await i18n.changeLanguage('zh-CN');
});

test('首屏仅请求 B146 池列表，展示显著说明、六列、Decimal 与空规格且无旧库存字段', async () => {
  renderPage();

  expect(await screen.findByText('H-147-A')).toBeInTheDocument();
  await waitFor(() => expect(api.get).toHaveBeenCalledTimes(1));
  expect(server.calls).toEqual([
    `${POOLS_PATH}?warehouse_id=1&limit=50&offset=0`,
  ]);
  expect(server.calls.some((path) => path.includes('/pallet-groups'))).toBe(false);
  expect(server.calls.some((path) => path.includes('in-stock'))).toBe(false);
  expect(screen.getByRole('heading', { name: '待实收同名货池' })).toBeInTheDocument();
  expect(screen.getByTestId('prewarehouse-pool-disclaimer')).toHaveTextContent(
    '这些是已导入、尚未实收的货池，不是当前在库。',
  );

  expect(screen.getAllByRole('columnheader').map((node) => node.textContent)).toEqual([
    '工程号（船号）',
    '物资名称',
    '物资规格（托盘描述）',
    '来源行数',
    '来源清单数',
    '应收数量合计',
  ]);

  const rowA = screen.getByText('H-147-A').closest('tr');
  expect(rowA).toHaveTextContent('钢管甲');
  expect(rowA).toHaveTextContent('规格甲');
  expect(rowA).toHaveTextContent('2');
  expect(rowA).toHaveTextContent('5.75');
  expect(rowA).not.toHaveTextContent('5.7500');
  expect(rowA).not.toHaveTextContent('9876.5432');
  expect(rowA).not.toHaveTextContent('LEGACY-ACTUAL-SHOULD-NOT-SHOW');
  expect(within(rowA).getByRole('button', { name: '查看详情' })).toBeInTheDocument();

  const rowB = screen.getByText('H-147-B').closest('tr');
  expect(rowB).toHaveTextContent('法兰乙');
  expect(rowB).toHaveTextContent('未填规格');
  expect(rowB).toHaveTextContent('2');
  expect(rowB).not.toHaveTextContent('null');
  expect(screen.getAllByRole('button', { name: '查看详情' })).toHaveLength(2);

  const pageText = screen.getByTestId('prewarehouse-pools-page').textContent;
  for (const legacy of [
    '9876.5432', '8765.4321', '7654.321', '6543.21',
    'LEGACY-ACTUAL-SHOULD-NOT-SHOW', 'LEGACY-PALLET-SHOULD-NOT-SHOW',
  ]) {
    expect(pageText).not.toContain(legacy);
  }
  expect(pageText).not.toMatch(/差异|库存|累计出库|实际库位|在库状态|实收数量/);
  expect(pageText).not.toMatch(/undefined|null|NaN/);
  expect(screen.getByText('第 1 / 1 页（共 2 条）')).toBeInTheDocument();
});

test('q 从 URL 恢复并 trim 后查询，提交新关键词会规范化 URL 并按大小写不敏感结果展示', async () => {
  renderPage(`${ROUTE}?q=${encodeURIComponent('  规格甲  ')}`);
  const input = screen.getByLabelText('关键词');

  expect(await screen.findByText('H-147-A')).toBeInTheDocument();
  expect(input).toHaveValue('规格甲');
  expect(screen.queryByText('H-147-B')).toBeNull();
  expect(queryParams(server.calls[0]).get('q')).toBe('规格甲');
  expect(queryParams(server.calls[0]).get('offset')).toBe('0');

  fireEvent.change(input, { target: { value: '  h-147-b  ' } });
  fireEvent.click(screen.getByRole('button', { name: '查询' }));

  await waitFor(() => {
    expect(queryParams(server.calls.at(-1)).get('q')).toBe('h-147-b');
  });
  expect(new URLSearchParams(currentLocation.search).get('q')).toBe('h-147-b');
  expect(currentLocation.search).not.toContain('offset');
  expect(await screen.findByText('H-147-B')).toBeInTheDocument();
  expect(screen.queryByText('H-147-A')).toBeNull();
});

test('翻页保留 q 且 offset 不写 URL；顶部刷新和筛选变化都把 offset 归零', async () => {
  server.pools = makePagedPools();
  renderPage(`${ROUTE}?q=H-147-PAGE`);

  expect(await screen.findByText('物资-0')).toBeInTheDocument();
  expect(screen.getByText('第 1 / 2 页（共 52 条）')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '下一页' }));

  await waitFor(() => {
    const params = queryParams(server.calls.at(-1));
    expect(params.get('offset')).toBe('50');
    expect(params.get('q')).toBe('H-147-PAGE');
  });
  expect(await screen.findByText('物资-50')).toBeInTheDocument();
  expect(screen.getByText('第 2 / 2 页（共 52 条）')).toBeInTheDocument();
  expect(currentLocation.search).toBe('?q=H-147-PAGE');

  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  await waitFor(() => {
    const params = queryParams(server.calls.at(-1));
    expect(params.get('offset')).toBe('0');
    expect(params.get('q')).toBe('H-147-PAGE');
  });
  expect(await screen.findByText('物资-0')).toBeInTheDocument();
  expect(currentLocation.search).toBe('?q=H-147-PAGE');

  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await screen.findByText('物资-50');
  fireEvent.change(screen.getByLabelText('关键词'), { target: { value: '  物资-1  ' } });
  fireEvent.click(screen.getByRole('button', { name: '查询' }));

  await waitFor(() => {
    const params = queryParams(server.calls.at(-1));
    expect(params.get('q')).toBe('物资-1');
    expect(params.get('offset')).toBe('0');
  });
  expect(await screen.findByText('物资-1')).toBeInTheDocument();
  expect(new URLSearchParams(currentLocation.search).get('q')).toBe('物资-1');
  expect(currentLocation.search).not.toContain('offset');
  expect(screen.getByLabelText('关键词')).toHaveValue('物资-1');
});

test('浏览器重新挂载后恢复 URL q 并从 offset 0 重新加载', async () => {
  server.pools = makePagedPools();
  const first = renderPage(`${ROUTE}?q=H-147-PAGE`);
  await screen.findByText('物资-0');
  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await screen.findByText('物资-50');
  expect(queryParams(server.calls.at(-1)).get('offset')).toBe('50');

  first.unmount();
  server.calls = [];
  renderPage(`${ROUTE}?q=H-147-PAGE`);

  expect(await screen.findByText('物资-0')).toBeInTheDocument();
  const params = queryParams(server.calls[0]);
  expect(params.get('warehouse_id')).toBe('1');
  expect(params.get('q')).toBe('H-147-PAGE');
  expect(params.get('offset')).toBe('0');
  expect(currentLocation.search).toBe('?q=H-147-PAGE');
});

test('切仓保留 q、把 offset 归零且展示新仓数据，不沿用旧仓结果', async () => {
  server.pools = makePagedPools();
  server.poolsByWarehouse = {
    2: [{
      ...POOL_W2,
      ship_no: 'H-147-PAGE-W2',
      item_name: '西仓分页物资',
    }],
  };
  const view = renderPage(`${ROUTE}?q=H-147-PAGE`);
  await screen.findByText('物资-0');
  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await screen.findByText('物资-50');

  warehouseState.warehouseId = 2;
  view.rerender(routerTree(`${ROUTE}?q=H-147-PAGE`));

  expect(await screen.findByText('H-147-PAGE-W2')).toBeInTheDocument();
  const params = queryParams(server.calls.at(-1));
  expect(params.get('warehouse_id')).toBe('2');
  expect(params.get('q')).toBe('H-147-PAGE');
  expect(params.get('offset')).toBe('0');
  expect(screen.queryByText('物资-50')).toBeNull();
  expect(screen.getByText('第 1 / 1 页（共 1 条）')).toBeInTheDocument();
});

test('浏览器返回另一个 q 后再次回到旧 q，offset 仍归零而不会恢复旧页', async () => {
  server.pools = makePagedPools();
  renderPage(`${ROUTE}?q=H-147-PAGE`);
  await screen.findByText('物资-0');
  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await screen.findByText('物资-50');

  await act(async () => {
    navigatorRef(`${ROUTE}?q=${encodeURIComponent('物资-1')}`);
  });
  await waitFor(() => expect(queryParams(server.calls.at(-1)).get('q')).toBe('物资-1'));
  expect(queryParams(server.calls.at(-1)).get('offset')).toBe('0');
  await screen.findByText('物资-1');

  await act(async () => {
    navigatorRef(`${ROUTE}?q=H-147-PAGE`);
  });
  await waitFor(() => expect(queryParams(server.calls.at(-1)).get('q')).toBe('H-147-PAGE'));
  expect(queryParams(server.calls.at(-1)).get('offset')).toBe('0');
  expect(await screen.findByText('物资-0')).toBeInTheDocument();
  expect(screen.getByText('第 1 / 2 页（共 52 条）')).toBeInTheDocument();
});

test('页码与总数以后端返回的 total 为准，不用当前页条数推算', async () => {
  server.totalOverride = 101;
  renderPage();

  expect(await screen.findByText('H-147-A')).toBeInTheDocument();
  expect(screen.getByText('第 1 / 3 页（共 101 条）')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '上一页' })).toBeDisabled();
  expect(screen.getByRole('button', { name: '下一页' })).toBeEnabled();
});

test('列表加载中显示独立提示，加载失败可重试恢复', async () => {
  server.failures.list = 1;
  renderPage();

  expect(await screen.findByText(
    '同名货池加载失败 → 请点击「重试」再试。',
  )).toBeInTheDocument();
  expect(screen.queryByText('H-147-A')).toBeNull();
  expect(listCalls()).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '重试' }));

  expect(await screen.findByText('H-147-A')).toBeInTheDocument();
  expect(screen.queryByText('同名货池加载失败 → 请点击「重试」再试。')).toBeNull();
  expect(listCalls()).toHaveLength(2);
  expect(queryParams(listCalls()[1]).get('offset')).toBe('0');
});

test('首次加载中的空表不冒充空仓，完成后才展示同名货池', async () => {
  let resolveList;
  server.override = (path, url) => {
    if (url.pathname === POOLS_PATH) {
      return new Promise((resolve) => {
        resolveList = resolve;
      });
    }
    return undefined;
  };
  renderPage();

  expect(screen.getByText('正在加载同名货池…')).toBeInTheDocument();
  expect(screen.queryByTestId('prewarehouse-pool-empty')).toBeNull();
  expect(screen.queryByTestId('prewarehouse-pool-no-match')).toBeNull();
  await waitFor(() => expect(resolveList).toBeTypeOf('function'));
  resolveList(await okJson({
    warehouse_id: 1,
    pools: [POOL_A, POOL_B],
    total: 2,
    limit: 50,
    offset: 0,
  }));

  expect(await screen.findByText('H-147-A')).toBeInTheDocument();
  expect(screen.queryByText('正在加载同名货池…')).toBeNull();
});

test('无仓不请求；无筛选空仓给出前往到货入口，无匹配保留筛选并允许清除', async () => {
  warehouseState.warehouseId = null;
  const noWarehouse = renderPage();
  expect(screen.getByRole('heading', { name: '待实收同名货池' })).toBeInTheDocument();
  expect(screen.getByText('未选择仓库 → 请先在顶部选择仓库。')).toBeInTheDocument();
  expect(api.get).not.toHaveBeenCalled();
  noWarehouse.unmount();

  warehouseState.warehouseId = 1;
  server.pools = [];
  const empty = renderPage();
  expect(await screen.findByTestId('prewarehouse-pool-empty')).toHaveTextContent(
    '当前仓库暂无待实收同名货池 → 请前往前置仓到货导入交货明细。',
  );
  expect(within(screen.getByTestId('prewarehouse-pool-empty'))
    .getByRole('link', { name: '前往前置仓到货' }))
    .toHaveAttribute('href', '/shipyard-prewarehouse');
  expect(screen.queryByText(/^第 \d+ \/ \d+ 页/)).toBeNull();
  empty.unmount();

  resetServer();
  server.calls = [];
  renderPage(`${ROUTE}?q=${encodeURIComponent('不存在的规格')}`);
  const noMatch = await screen.findByTestId('prewarehouse-pool-no-match');
  expect(noMatch).toHaveTextContent('没有符合条件的同名货池。');
  expect(screen.getByLabelText('关键词')).toHaveValue('不存在的规格');
  fireEvent.click(within(noMatch).getByRole('button', { name: '清除筛选' }));

  expect(await screen.findByText('H-147-A')).toBeInTheDocument();
  expect(currentLocation.search).toBe('');
  expect(screen.getByLabelText('关键词')).toHaveValue('');
  const params = queryParams(listCalls().at(-1));
  expect(params.has('q')).toBe(false);
  expect(params.get('offset')).toBe('0');
});

test('详情展示完整池摘要与全部来源列、格式化 Decimal、空值横线与追加时间', async () => {
  renderPage();
  await screen.findByText('H-147-A');
  const rowA = screen.getByText('H-147-A').closest('tr');
  fireEvent.click(within(rowA).getByRole('button', { name: '查看详情' }));

  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByRole('heading', { name: '同名货池详情' }))
    .toBeInTheDocument();
  const table = await within(dialog).findByTestId('prewarehouse-pool-lines-table');
  expect(detailCalls()).toEqual([`${POOLS_PATH}/${POOL_A_ID}`]);

  expect(within(dialog).getByRole('heading', { name: '货池摘要' })).toBeInTheDocument();
  const summary = within(dialog)
    .getByRole('heading', { name: '货池摘要' })
    .closest('section');
  const field = (label) => within(summary).getByText(label)
    .closest('.prewarehouse-detail-field');
  expect(field('工程号（船号）')).toHaveTextContent('H-147-A');
  expect(field('物资名称')).toHaveTextContent('钢管甲');
  expect(field('物资规格（托盘描述）')).toHaveTextContent('规格甲');
  expect(field('来源行数')).toHaveTextContent('2');
  expect(field('来源清单数')).toHaveTextContent('2');
  expect(field('应收数量合计')).toHaveTextContent('5.75');
  expect(field('首次入池时间')).toHaveTextContent('2026-12-24 09:05');
  expect(field('追加时间')).toHaveTextContent('2026-12-25 10:30');
  expect(field('追加时间')).not.toHaveTextContent('Invalid');

  expect(within(table).getAllByRole('columnheader').map((node) => node.textContent))
    .toEqual([
      '来源行号',
      '图号',
      '物资名称',
      '单位',
      '重量',
      '应收数量',
      '送货单号',
      'PO号/行号',
      '改单号',
      '供应商',
      '收货日期',
      '清单来源存放位置',
      '备注',
    ]);
  const rows = within(table).getAllByRole('row');
  expect(rows).toHaveLength(3);
  expect(within(rows[1]).getAllByRole('cell').map((cell) => cell.textContent)).toEqual([
    '2',
    'D-147-A1',
    '钢管甲',
    '件',
    '12.5',
    '2.5',
    'DN-147-A1',
    'PO-147-A1 / 10',
    'CO-147-A1',
    '供应商甲',
    '2026-12-23',
    '来源-A1',
    '备注甲一',
  ]);
  expect(within(rows[2]).getAllByRole('cell').map((cell) => cell.textContent)).toEqual([
    '3',
    '—',
    '钢管甲',
    '件',
    '—',
    '3.25',
    '—',
    '—',
    '—',
    '—',
    '—',
    '—',
    '—',
  ]);

  const detailText = dialog.textContent;
  for (const forbidden of [
    'RAW-PALLET-SHOULD-NOT-SHOW', 'RAW-DESCRIPTION-SHOULD-NOT-SHOW',
    'LEGACY-ACTUAL-SHOULD-NOT-SHOW', 'LEGACY-PALLET-SHOULD-NOT-SHOW',
    'LEGACY-ACTUAL-LINE-SHOULD-NOT-SHOW',
    '9001', '9002', '9003', '9004', '9876.5432', '8765.4321',
    '7654.321', '6543.21', 'raw_data',
  ]) {
    expect(detailText).not.toContain(forbidden);
  }
  expect(detailText).not.toMatch(/差异|库存|累计出库|实际库位|在库状态|实收数量/);
  expect(within(dialog).queryByRole('button', { name: /编辑|删除|实收|出库|移库/ }))
    .toBeNull();
  expect(within(dialog).getByRole('button', { name: '关闭' })).toBeInTheDocument();
});

test('详情加载失败保留浮窗并可重试，重试成功展示完整池行', async () => {
  server.detailFailures[POOL_A_ID] = 1;
  renderPage();
  await screen.findByText('H-147-A');
  fireEvent.click(within(screen.getByText('H-147-A').closest('tr'))
    .getByRole('button', { name: '查看详情' }));

  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByText('正在加载同名货池详情…')).toBeInTheDocument();
  expect(await within(dialog).findByText(
    '同名货池详情加载失败 → 请点击「重试」再试。',
  )).toBeInTheDocument();
  expect(detailCalls()).toHaveLength(1);
  fireEvent.click(within(dialog).getByRole('button', { name: '重试' }));

  expect(await within(dialog).findByTestId('prewarehouse-pool-lines-table'))
    .toHaveTextContent('D-147-A1');
  expect(within(dialog).queryByText('同名货池详情加载失败 → 请点击「重试」再试。'))
    .toBeNull();
  expect(detailCalls()).toHaveLength(2);
});

test('快速点另一行时，先发后到的旧详情响应不会覆盖当前打开的池', async () => {
  let resolveA;
  server.override = (path, url) => {
    if (url.pathname === `${POOLS_PATH}/${POOL_A_ID}`) {
      return new Promise((resolve) => {
        resolveA = resolve;
      });
    }
    return undefined;
  };
  renderPage();
  await screen.findByText('H-147-A');
  const detailButtons = screen.getAllByRole('button', { name: '查看详情' });
  fireEvent.click(detailButtons[0]);
  expect(screen.getByText('正在加载同名货池详情…')).toBeInTheDocument();
  expect(resolveA).toBeTypeOf('function');

  fireEvent.click(detailButtons[1]);
  const dialog = screen.getByRole('dialog');
  expect(await within(dialog).findByText('H-147-B')).toBeInTheDocument();
  expect(within(dialog).getByText('D-147-B1')).toBeInTheDocument();
  expect(within(dialog).getAllByText('法兰乙').length).toBeGreaterThan(0);
  expect(within(dialog).getByText('未填规格')).toBeInTheDocument();

  resolveA(await okJson(DETAIL_A));
  await act(async () => {});
  expect(screen.getByRole('dialog')).toBe(dialog);
  expect(within(dialog).getByText('H-147-B')).toBeInTheDocument();
  expect(within(dialog).getByText('D-147-B1')).toBeInTheDocument();
  expect(within(dialog).queryByText('H-147-A')).toBeNull();
  expect(within(dialog).queryByText('D-147-A1')).toBeNull();
});

test('切仓会取消旧详情并关闭浮窗，旧仓详情迟到也不覆盖新仓列表', async () => {
  let resolveA;
  server.override = (path, url) => {
    if (url.pathname === `${POOLS_PATH}/${POOL_A_ID}`) {
      return new Promise((resolve) => {
        resolveA = resolve;
      });
    }
    return undefined;
  };
  server.poolsByWarehouse = { 2: [POOL_W2] };
  const view = renderPage();
  await screen.findByText('H-147-A');
  fireEvent.click(within(screen.getByText('H-147-A').closest('tr'))
    .getByRole('button', { name: '查看详情' }));
  expect(screen.getByText('正在加载同名货池详情…')).toBeInTheDocument();
  expect(resolveA).toBeTypeOf('function');

  warehouseState.warehouseId = 2;
  view.rerender(routerTree());
  expect(await screen.findByText('H-147-W2')).toBeInTheDocument();
  expect(screen.queryByRole('dialog')).toBeNull();

  resolveA(await okJson(DETAIL_A));
  await act(async () => {});
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByText('H-147-W2')).toBeInTheDocument();
  expect(screen.queryByText('H-147-A')).toBeNull();
  expect(screen.getByText('第 1 / 1 页（共 1 条）')).toBeInTheDocument();
});

test('切仓时旧仓列表迟到会被忽略，不覆盖新仓加载结果', async () => {
  let resolveOld;
  server.override = (path, url) => {
    if (url.pathname === POOLS_PATH && url.searchParams.get('warehouse_id') === '1') {
      return new Promise((resolve) => {
        resolveOld = resolve;
      });
    }
    return undefined;
  };
  server.poolsByWarehouse = { 2: [POOL_W2] };
  const view = renderPage();
  expect(screen.getByText('正在加载同名货池…')).toBeInTheDocument();
  await waitFor(() => expect(resolveOld).toBeTypeOf('function'));

  warehouseState.warehouseId = 2;
  view.rerender(routerTree());
  expect(await screen.findByText('H-147-W2')).toBeInTheDocument();
  expect(screen.queryByText('H-147-A')).toBeNull();

  resolveOld(await okJson({
    warehouse_id: 1,
    pools: [POOL_A],
    total: 1,
    limit: 50,
    offset: 0,
  }));
  await act(async () => {});
  expect(screen.getByText('H-147-W2')).toBeInTheDocument();
  expect(screen.queryByText('H-147-A')).toBeNull();
  expect(queryParams(server.calls.at(-1)).get('warehouse_id')).toBe('2');
});

test('重复关闭详情后迟到的响应不会重新打开浮窗', async () => {
  let resolveA;
  server.override = (path, url) => {
    if (url.pathname === `${POOLS_PATH}/${POOL_A_ID}`) {
      return new Promise((resolve) => {
        resolveA = resolve;
      });
    }
    return undefined;
  };
  renderPage();
  await screen.findByText('H-147-A');
  fireEvent.click(within(screen.getByText('H-147-A').closest('tr'))
    .getByRole('button', { name: '查看详情' }));
  const dialog = screen.getByRole('dialog');
  expect(resolveA).toBeTypeOf('function');
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
  expect(screen.queryByRole('dialog')).toBeNull();

  resolveA(await okJson(DETAIL_A));
  await act(async () => {});
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('英文界面使用同名货池的独立英文文案、六列表头与空规格兜底', async () => {
  await i18n.changeLanguage('en');
  renderPage();

  expect(await screen.findByText('H-147-A')).toBeInTheDocument();
  expect(screen.getByRole('heading', {
    name: 'Pending-receipt same-name pools',
  })).toBeInTheDocument();
  expect(screen.getByTestId('prewarehouse-pool-disclaimer')).toHaveTextContent(
    'These pools were imported but have not yet been physically received; they are not current stock.',
  );
  expect(screen.getAllByRole('columnheader').map((node) => node.textContent)).toEqual([
    'Project / ship no.',
    'Item name',
    'Item specification (pallet description)',
    'Source rows',
    'Source imports',
    'Receivable quantity total',
  ]);
  expect(screen.getByText('H-147-B').closest('tr')).toHaveTextContent(
    'Specification not filled',
  );
  expect(screen.getByRole('button', { name: 'Search' })).toBeInTheDocument();
  expect(screen.getAllByRole('button', { name: 'View details' })).toHaveLength(2);
});

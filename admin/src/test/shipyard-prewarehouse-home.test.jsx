import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

const runtime = vi.hoisted(() => ({
  user: { role: 'ADMIN' },
  warehouseId: 1,
  warehouse: { warehouse_id: 1, warehouse_name: '甲仓' },
  warehouses: [{ warehouse_id: 1, warehouse_name: '甲仓' }],
}));

vi.mock('../auth.jsx', () => ({
  useAuth: () => ({ user: runtime.user }),
}));

vi.mock('../warehouse.jsx', () => ({
  useWarehouse: () => ({
    warehouseId: runtime.warehouseId,
    warehouse: runtime.warehouse,
    warehouses: runtime.warehouses,
  }),
}));

import i18n, { changeLocale } from '../i18n/index.js';
import { api } from '../api.js';
import { canAccessPath, getLandingPath, visibleNavGroups } from '../navigation.js';
import ShipyardPrewarehouseHome from '../pages/ShipyardPrewarehouseHome.jsx';

const HOME = '/shipyard-prewarehouse/home';
const PREWAREHOUSE = '/shipyard/prewarehouse';
const STOCK_PATH = `${PREWAREHOUSE}/in-stock-objects`;
const NOTES_PATH = `${PREWAREHOUSE}/drawing-counting/delivery-notes`;
const EXCEPTIONS_PATH = `${PREWAREHOUSE}/inbound-exceptions`;
const OUTBOUND_PATH = `${PREWAREHOUSE}/outbound-orders`;

const EXCEPTION_TYPES = ['NOT_ARRIVED', 'SHORT', 'OVER', 'UNEXPECTED'];
const LOGISTICS_STATUSES = ['NOT_LOADED', 'LOADED', 'SHIPPED', 'HANDED_OVER', 'SIGNED'];
const DEFAULT_EXCEPTIONS = {
  NOT_ARRIVED: 7,
  SHORT: 3,
  OVER: 4,
  UNEXPECTED: 9,
};

function makeStockObjects() {
  const firstPage = Array.from({ length: 200 }, (_, index) => ({
    object_id: `object-${index}`,
    actual_quantity_total: '1.2000',
    remaining_quantity_total: '0.2000',
    specifications: [{ material_spec: 'S-01', remaining_quantity: '0.2000' }],
    inventory_quantity_total: 'POISON-LEGACY-INVENTORY',
  }));
  firstPage.push({
    object_id: 'object-last',
    actual_quantity_total: '9007199254740993.1234',
    remaining_quantity_total: '0.0001',
    specifications: [{}, {}, {}],
    inventory_quantity_total: 'POISON-LEGACY-INVENTORY',
  });
  return firstPage;
}

function makeDeliveryNotes() {
  return Array.from({ length: 205 }, (_, index) => ({
    delivery_note_no: `D-${index}`,
    status: index < 122 ? 'NOT_STARTED' : index < 193 ? 'OPEN' : 'CLOSED',
    checklist: 'POISON-OLD-CHECKLIST',
  }));
}

function makeCompletedOrders() {
  const counts = {
    NOT_LOADED: 31,
    LOADED: 27,
    SHIPPED: 23,
    HANDED_OVER: 19,
    SIGNED: 101,
  };
  const orders = [];
  for (const status of LOGISTICS_STATUSES) {
    for (let index = 0; index < counts[status]; index += 1) {
      orders.push({
        order_id: `${status}-${index}`,
        status: 'COMPLETED',
        logistics_status: status,
        // Deliberately disagree with logistics_status for the two truck
        // statuses. The home must use logistics_status, never this field.
        loading_status: status === 'NOT_LOADED' ? 'LOADED' : 'NOT_LOADED',
      });
    }
  }
  return orders;
}

function defaultConfig() {
  return {
    objects: makeStockObjects(),
    notes: makeDeliveryNotes(),
    exceptionTotals: { ...DEFAULT_EXCEPTIONS },
    pendingTotal: 11,
    partialTotal: 6,
    completedOrders: makeCompletedOrders(),
    failures: {},
    onCall: null,
  };
}

function jsonResponse(payload, ok = true, status = 200) {
  return {
    ok,
    status,
    json: () => Promise.resolve(payload),
  };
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

function pageOf(items, url) {
  const limit = Number(url.searchParams.get('limit'));
  const offset = Number(url.searchParams.get('offset'));
  return {
    limit,
    offset,
    items: items.slice(offset, offset + limit),
    total: items.length,
  };
}

function buildResponse(ctx, config = ctx.config) {
  const { url } = ctx;
  if (url.pathname === STOCK_PATH) {
    const page = pageOf(config.objects, url);
    return jsonResponse({
      warehouse_id: Number(url.searchParams.get('warehouse_id')),
      objects: page.items,
      total: page.total,
      limit: page.limit,
      offset: page.offset,
    });
  }
  if (url.pathname === NOTES_PATH) {
    const page = pageOf(config.notes, url);
    return jsonResponse({
      warehouse_id: Number(url.searchParams.get('warehouse_id')),
      delivery_notes: page.items,
      total: page.total,
      limit: page.limit,
      offset: page.offset,
    });
  }
  if (url.pathname === EXCEPTIONS_PATH) {
    const type = url.searchParams.get('type');
    if (url.searchParams.get('status') !== 'OPEN'
      || !EXCEPTION_TYPES.includes(type)
      || url.searchParams.get('limit') !== '1') {
      throw new Error(`Unexpected exception query: ${url.toString()}`);
    }
    return jsonResponse({
      items: [],
      total: config.exceptionTotals[type],
    });
  }
  if (url.pathname === OUTBOUND_PATH) {
    const status = url.searchParams.get('status');
    if (status === 'PENDING') {
      return jsonResponse({ orders: [], total: config.pendingTotal });
    }
    if (status === 'PARTIAL') {
      return jsonResponse({ orders: [], total: config.partialTotal });
    }
    if (status === 'COMPLETED') {
      const page = pageOf(config.completedOrders, url);
      return jsonResponse({
        warehouse_id: Number(url.searchParams.get('warehouse_id')),
        orders: page.items,
        total: page.total,
        limit: page.limit,
        offset: page.offset,
      });
    }
  }
  throw new Error(`Unexpected home API request: ${url.toString()}`);
}

function installServer(overrides = {}) {
  const config = { ...defaultConfig(), ...overrides };
  const failureCounts = { ...(config.failures || {}) };
  const calls = [];
  api.get.mockImplementation((path, options = {}) => {
    const url = new URL(path, 'http://home.test');
    let key = '';
    if (url.pathname === STOCK_PATH) key = 'stock';
    else if (url.pathname === NOTES_PATH) key = 'notes';
    else if (url.pathname === EXCEPTIONS_PATH) key = `exception:${url.searchParams.get('type')}`;
    else if (url.pathname === OUTBOUND_PATH) key = 'outbound';
    const ctx = { path, url, options, key, config };
    calls.push(ctx);

    if (config.onCall) {
      const custom = config.onCall(ctx, calls);
      if (custom !== undefined) return custom;
    }
    if ((failureCounts[key] || 0) > 0) {
      failureCounts[key] -= 1;
      return Promise.resolve(jsonResponse({ error: 'SHOULD-NOT-BE-DISPLAYED' }, false, 500));
    }
    return Promise.resolve(buildResponse(ctx));
  });
  return { config, calls, failureCounts };
}

function homeTree() {
  return (
    <MemoryRouter initialEntries={[HOME]}>
      <ShipyardPrewarehouseHome />
    </MemoryRouter>
  );
}

function renderHome() {
  return render(homeTree());
}

function callsFor(calls, key) {
  return calls.filter((call) => call.key === key);
}

async function waitForInboundLoaded() {
  await waitFor(() => {
    expect(screen.getByTestId('home-stock-objects-value')).toBeInTheDocument();
    expect(screen.getByTestId('home-inbound-pending-value')).toBeInTheDocument();
    for (const type of EXCEPTION_TYPES) {
      expect(screen.getByTestId(`home-exception-${type}`).tagName).toBe('A');
    }
  });
}

async function waitForOutboundLoaded() {
  await waitFor(() => {
    expect(screen.getByTestId('home-outbound-PENDING-value')).toBeInTheDocument();
    expect(screen.getByTestId('home-outbound-logistics-SIGNED-value')).toBeInTheDocument();
  });
}

async function waitForAllLoaded() {
  await waitForInboundLoaded();
  await waitForOutboundLoaded();
}

beforeEach(() => {
  runtime.user = { role: 'ADMIN' };
  runtime.warehouseId = 1;
  runtime.warehouse = { warehouse_id: 1, warehouse_name: '甲仓' };
  runtime.warehouses = [{ warehouse_id: 1, warehouse_name: '甲仓' }];
  for (const mock of Object.values(api)) mock.mockReset();
});

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  await changeLocale('zh-CN');
});

describe('F192 前置仓首页：汇总、权限与链接', () => {
  it('默认落地为独立首页且导航首项是新首页，旧权限不代替前置仓授权', () => {
    expect(HOME).toBe('/shipyard-prewarehouse/home');
    expect(getLandingPath({ role: 'ADMIN' })).toBe(HOME);
    expect(getLandingPath({ role: 'USER', allowed_pages: ['inbound'] })).toBe(HOME);
    expect(getLandingPath({ role: 'USER', allowed_pages: ['shipyard-outbound'] })).toBe(HOME);
    expect(getLandingPath({ role: 'USER', allowed_pages: ['inventory'] })).toBeNull();
    expect(canAccessPath({ role: 'USER', allowed_pages: ['inventory'] }, HOME)).toBe(false);
    expect(canAccessPath({ role: 'USER', allowed_pages: ['inbound'] }, HOME)).toBe(true);
    expect(canAccessPath({ role: 'USER', allowed_pages: ['shipyard-outbound'] }, HOME)).toBe(true);
    expect(canAccessPath({ role: 'USER', allowed_pages: ['inbound'] }, '/shipyard-prewarehouse'))
      .toBe(true);

    const firstItem = visibleNavGroups({ role: 'ADMIN' })[0].items[0];
    expect(firstItem).toMatchObject({
      to: HOME,
      labelKey: 'nav.shipyard-prewarehouse-home',
    });
    expect(i18n.t('nav.shipyard-prewarehouse-home')).toBe('前置仓首页');
  });

  it('ADMIN 全量汇总：库存跨页精确十进制、清点、四类异常、出库五状态与快捷入口', async () => {
    const server = installServer();
    const view = renderHome();
    await waitForAllLoaded();

    expect(screen.getByTestId('home-warehouse-name')).toHaveTextContent('甲仓');
    expect(screen.getByTestId('home-last-updated'))
      .toHaveTextContent(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

    expect(screen.getByTestId('home-stock-objects-value')).toHaveTextContent('201');
    expect(screen.getByTestId('home-stock-buckets-value')).toHaveTextContent('203');
    expect(screen.getByTestId('home-stock-remaining-value')).toHaveTextContent('40.0001');
    expect(screen.getByTestId('home-stock-actual-value')).toHaveTextContent('9007199254741233.1234');
    expect(screen.getByTestId('home-inbound-pending-value')).toHaveTextContent('193');
    expect(screen.getByTestId('home-inbound-pending'))
      .toHaveTextContent('未开始 122 · 登记中 71');
    for (const [type, total] of Object.entries(DEFAULT_EXCEPTIONS)) {
      expect(screen.getByTestId(`home-exception-${type}`)).toHaveTextContent(String(total));
    }
    expect(screen.getByTestId('home-outbound-PENDING-value')).toHaveTextContent('11');
    expect(screen.getByTestId('home-outbound-PARTIAL-value')).toHaveTextContent('6');
    for (const status of LOGISTICS_STATUSES) {
      const expected = {
        NOT_LOADED: '31',
        LOADED: '27',
        SHIPPED: '23',
        HANDED_OVER: '19',
        SIGNED: '101',
      }[status];
      expect(screen.getByTestId(`home-outbound-logistics-${status}-value`))
        .toHaveTextContent(expected);
    }

    const stockCalls = callsFor(server.calls, 'stock');
    expect(stockCalls.map(({ url }) => url.searchParams.get('offset'))).toEqual(['0', '200']);
    expect(stockCalls.every(({ url }) => url.searchParams.get('limit') === '200')).toBe(true);
    const noteCalls = callsFor(server.calls, 'notes');
    expect(noteCalls.map(({ url }) => url.searchParams.get('offset'))).toEqual(['0', '200']);
    const exceptionCalls = EXCEPTION_TYPES.map((type) => callsFor(server.calls, `exception:${type}`));
    expect(exceptionCalls.map((calls) => calls.length)).toEqual([1, 1, 1, 1]);
    expect(exceptionCalls.map((calls) => calls[0].url.searchParams.get('status')))
      .toEqual(['OPEN', 'OPEN', 'OPEN', 'OPEN']);
    const completedCalls = callsFor(server.calls, 'outbound')
      .filter(({ url }) => url.searchParams.get('status') === 'COMPLETED');
    expect(completedCalls.map(({ url }) => url.searchParams.get('offset'))).toEqual(['0', '200']);
    expect(completedCalls.every(({ url }) => url.searchParams.get('limit') === '200')).toBe(true);
    for (const status of ['PENDING', 'PARTIAL']) {
      const statusCalls = callsFor(server.calls, 'outbound')
        .filter(({ url }) => url.searchParams.get('status') === status);
      expect(statusCalls).toHaveLength(1);
      expect(statusCalls[0].url.searchParams.get('limit')).toBe('1');
    }
    expect(server.calls.every(({ options }) => options.signal instanceof AbortSignal)).toBe(true);

    const quick = screen.getByRole('heading', { name: '快捷入口' }).closest('section');
    expect(within(quick).getAllByRole('link').map((link) => [
      link.textContent,
      link.getAttribute('href'),
    ])).toEqual([
      ['到货', '/shipyard-prewarehouse'],
      ['在库 / 库位', '/shipyard-prewarehouse/locations'],
      ['清点进度', '/shipyard-prewarehouse/counting'],
      ['入库异常', '/shipyard-prewarehouse/inbound-exceptions'],
      ['整单出库', '/shipyard-prewarehouse/outbound'],
      ['日需表', '/shipyard-prewarehouse/daily-needs'],
    ]);
    expect(within(quick).getByRole('link', { name: '日需表' })).toHaveTextContent(/^日需表$/);
    const future = screen.getByTestId('home-future-note');
    expect(future).toHaveTextContent('日需待办数与最近操作暂未接入');
    expect(within(future).queryByRole('link')).toBeNull();

    const links = within(view.container).getAllByRole('link');
    for (const link of links) {
      expect(link.getAttribute('href')).toMatch(/^\/shipyard-prewarehouse(?:\/|$)/);
      expect(link.getAttribute('href')).not.toContain('logistics_status');
      expect(link.getAttribute('href')).not.toContain('?');
    }
    expect(view.container).not.toHaveTextContent(/旧票货|盘点|质量|POISON|SHOULD-NOT-BE-DISPLAYED/);

    for (const mock of [api.post, api.postForm, api.put, api.patch, api.delete]) {
      expect(mock).not.toHaveBeenCalled();
    }
  });

  it('仅 inbound：只请求库存/清点/异常并显示对应入口，不出库', async () => {
    runtime.user = { role: 'RECEIVER', allowed_pages: ['inbound'] };
    const server = installServer();
    renderHome();
    await waitForInboundLoaded();

    expect(screen.queryByTestId('home-outbound-section')).toBeNull();
    expect(callsFor(server.calls, 'outbound')).toHaveLength(0);
    expect(within(screen.getByTestId('home-stock-section')).getByTestId('home-stock-objects-value'))
      .toHaveTextContent('201');
    expect(within(screen.getByTestId('home-inbound-waiting-section'))
      .getByTestId('home-inbound-pending-value')).toHaveTextContent('193');
    const quick = screen.getByRole('heading', { name: '快捷入口' }).closest('section');
    expect(within(quick).getAllByRole('link').map((link) => link.textContent)).toEqual([
      '到货', '在库 / 库位', '清点进度', '入库异常',
    ]);
    expect(screen.queryByRole('link', { name: '整单出库' })).toBeNull();
  });

  it('仅 shipyard-outbound：只请求出库，不借 inventory 或 inbound 取数', async () => {
    runtime.user = { role: 'OUTBOUND', allowed_pages: ['inventory', 'shipyard-outbound'] };
    const server = installServer();
    renderHome();
    await waitForOutboundLoaded();

    expect(screen.queryByTestId('home-stock-section')).toBeNull();
    expect(screen.queryByTestId('home-inbound-waiting-section')).toBeNull();
    expect(screen.queryByTestId('home-exceptions-section')).toBeNull();
    expect(server.calls.length).toBeGreaterThan(0);
    expect(server.calls.every(({ key }) => key === 'outbound')).toBe(true);
    expect(screen.getByTestId('home-outbound-logistics-NOT_LOADED-value')).toHaveTextContent('31');
    expect(screen.getByRole('link', { name: '整单出库' }))
      .toHaveAttribute('href', '/shipyard-prewarehouse/outbound');
    expect(screen.getByRole('link', { name: '日需表' }))
      .toHaveAttribute('href', '/shipyard-prewarehouse/daily-needs');
    expect(screen.queryByRole('link', { name: '到货' })).toBeNull();
  });

  it('无任何前置仓页面权限：显示空态引导，不发任何业务请求', () => {
    runtime.user = { role: 'USER', allowed_pages: ['inventory', 'audit-log'] };
    runtime.warehouses = [{ warehouse_id: 1, warehouse_name: '甲仓' }];
    renderHome();

    expect(screen.getByTestId('home-no-access')).toHaveTextContent('没有前置仓首页权限');
    expect(screen.queryByTestId('home-refresh')).toBeNull();
    expect(screen.queryByTestId('home-stock-section')).toBeNull();
    expect(api.get).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('无可用仓库：显示空态引导，刷新禁用且不请求', () => {
    runtime.warehouseId = null;
    runtime.warehouse = null;
    runtime.warehouses = [];
    renderHome();

    expect(screen.getByTestId('home-no-warehouse')).toHaveTextContent('请先在顶部选择仓库');
    expect(screen.getByTestId('home-refresh')).toBeDisabled();
    expect(screen.queryByTestId('home-stock-section')).toBeNull();
    expect(screen.queryByRole('link', { name: '到货' })).toBeNull();
    expect(api.get).not.toHaveBeenCalled();
  });
});

describe('F192 前置仓首页：失败隔离、刷新与竞态', () => {
  it('部分模块失败只在本区显示—与重试，其他数字保留；各模块独立重试', async () => {
    const server = installServer({
      failures: { stock: 1, outbound: 1, 'exception:OVER': 1 },
    });
    renderHome();

    await waitFor(() => {
      expect(within(screen.getByTestId('home-stock-section')).getByRole('alert'))
        .toHaveTextContent('—');
      expect(within(screen.getByTestId('home-outbound-section')).getByRole('alert'))
        .toHaveTextContent('—');
      expect(screen.getByTestId('home-exception-OVER')).toHaveTextContent('—');
      expect(screen.getByTestId('home-inbound-pending-value')).toHaveTextContent('193');
      for (const type of ['NOT_ARRIVED', 'SHORT', 'UNEXPECTED']) {
        expect(screen.getByTestId(`home-exception-${type}`).tagName).toBe('A');
        expect(screen.getByTestId(`home-exception-${type}`))
          .toHaveTextContent(String(DEFAULT_EXCEPTIONS[type]));
      }
    });

    expect(screen.queryByTestId('home-stock-objects-value')).toBeNull();
    expect(screen.queryByTestId('home-outbound-SIGNED-value')).toBeNull();
    expect(screen.getByTestId('home-stock-section')).not.toHaveTextContent('0');
    expect(screen.getByTestId('home-outbound-section')).not.toHaveTextContent('0');
    expect(screen.getByTestId('home-exception-OVER')).not.toHaveTextContent('0');
    for (const alert of [
      within(screen.getByTestId('home-stock-section')).getByRole('alert'),
      within(screen.getByTestId('home-outbound-section')).getByRole('alert'),
      screen.getByTestId('home-exception-OVER'),
    ]) {
      expect(alert).not.toHaveTextContent('SHOULD-NOT-BE-DISPLAYED');
      expect(alert).toHaveTextContent('—');
    }

    const counts = () => ({
      stock: callsFor(server.calls, 'stock').length,
      notes: callsFor(server.calls, 'notes').length,
      notArrived: callsFor(server.calls, 'exception:NOT_ARRIVED').length,
      short: callsFor(server.calls, 'exception:SHORT').length,
      over: callsFor(server.calls, 'exception:OVER').length,
      unexpected: callsFor(server.calls, 'exception:UNEXPECTED').length,
      outbound: callsFor(server.calls, 'outbound').length,
    });

    const beforeStock = counts();
    fireEvent.click(within(screen.getByTestId('home-stock-section'))
      .getByRole('button', { name: '重试' }));
    await waitFor(() => {
      expect(screen.getByTestId('home-stock-objects-value')).toHaveTextContent('201');
    });
    const afterStock = counts();
    expect(afterStock.stock).toBe(beforeStock.stock + 2);
    expect(afterStock.notes).toBe(beforeStock.notes);
    expect(afterStock.over).toBe(beforeStock.over);
    expect(afterStock.outbound).toBe(beforeStock.outbound);

    fireEvent.click(within(screen.getByTestId('home-exception-OVER'))
      .getByRole('button', { name: '重试' }));
    await waitFor(() => {
      expect(screen.getByTestId('home-exception-OVER').tagName).toBe('A');
      expect(screen.getByTestId('home-exception-OVER')).toHaveTextContent('4');
    });
    const afterOver = counts();
    expect(afterOver.over).toBe(afterStock.over + 1);
    expect(afterOver.stock).toBe(afterStock.stock);
    expect(afterOver.notes).toBe(afterStock.notes);
    expect(afterOver.outbound).toBe(afterStock.outbound);

    fireEvent.click(within(screen.getByTestId('home-outbound-section'))
      .getByRole('button', { name: '重试' }));
    await waitForOutboundLoaded();
    expect(screen.getByTestId('home-outbound-PENDING-value')).toHaveTextContent('11');
    expect(screen.getByTestId('home-outbound-logistics-SIGNED-value')).toHaveTextContent('101');
    const afterOutbound = counts();
    expect(afterOutbound.outbound).toBeGreaterThan(afterOver.outbound);
    expect(afterOutbound.stock).toBe(afterOver.stock);
    expect(afterOutbound.notes).toBe(afterOver.notes);
    expect(afterOutbound.over).toBe(afterOver.over);
    expect(api.post).not.toHaveBeenCalled();
  });

  it('刷新重新请求当前仓库的所有有权限模块，更新数字且保持角色与仓库', async () => {
    const server = installServer();
    renderHome();
    await waitForAllLoaded();
    const beforeCalls = server.calls.length;
    const beforeUpdated = screen.getByTestId('home-last-updated').textContent;

    server.config.objects = [];
    server.config.notes = [];
    server.config.exceptionTotals = Object.fromEntries(
      EXCEPTION_TYPES.map((type) => [type, 0]),
    );
    server.config.pendingTotal = 0;
    server.config.partialTotal = 0;
    server.config.completedOrders = [];
    fireEvent.click(screen.getByTestId('home-refresh'));

    await waitFor(() => {
      expect(screen.getByTestId('home-stock-objects-value')).toHaveTextContent('0');
      expect(screen.getByTestId('home-inbound-pending-value')).toHaveTextContent('0');
      expect(screen.getByTestId('home-outbound-logistics-SIGNED-value')).toHaveTextContent('0');
      for (const type of EXCEPTION_TYPES) {
        expect(screen.getByTestId(`home-exception-${type}`)).toHaveTextContent('0');
        expect(screen.getByTestId(`home-exception-${type}`).tagName).toBe('A');
      }
    });
    expect(server.calls.length).toBeGreaterThan(beforeCalls);
    expect(screen.getByTestId('home-warehouse-name')).toHaveTextContent('甲仓');
    expect(screen.getByTestId('home-last-updated')).toHaveTextContent(/\d{2}:\d{2}:\d{2}/);
    expect(screen.getByTestId('home-last-updated').textContent).not.toBe('—');
    expect(screen.getByTestId('home-last-updated').textContent >= beforeUpdated).toBe(true);
    expect(screen.getByTestId('home-inbound-pending'))
      .toHaveTextContent('未开始 0 · 登记中 0');
    expect(api.post).not.toHaveBeenCalled();
  });

  it('切仓立即清旧数据并重取；旧仓迟到响应被忽略，旧请求被 abort', async () => {
    const oldWarehouseCalls = [];
    const staleConfig = {
      objects: [{
        actual_quantity_total: '999',
        remaining_quantity_total: '999',
        specifications: [{}, {}],
      }],
      notes: [{ status: 'NOT_STARTED' }],
      exceptionTotals: Object.fromEntries(EXCEPTION_TYPES.map((type) => [type, 999])),
      pendingTotal: 999,
      partialTotal: 999,
      completedOrders: [{ logistics_status: 'SIGNED' }],
    };
    const server = installServer({
      onCall(ctx) {
        if (ctx.url.searchParams.get('warehouse_id') !== '1') return undefined;
        const pending = deferred();
        pending.ctx = ctx;
        oldWarehouseCalls.push(pending);
        return pending.promise;
      },
    });
    const view = renderHome();
    await waitFor(() => expect(oldWarehouseCalls.length).toBeGreaterThanOrEqual(9));

    runtime.warehouseId = 2;
    runtime.warehouse = { warehouse_id: 2, warehouse_name: '乙仓' };
    runtime.warehouses = [
      { warehouse_id: 1, warehouse_name: '甲仓' },
      { warehouse_id: 2, warehouse_name: '乙仓' },
    ];
    view.rerender(homeTree());
    await waitForAllLoaded();
    expect(screen.getByTestId('home-warehouse-name')).toHaveTextContent('乙仓');
    expect(screen.getByTestId('home-stock-objects-value')).toHaveTextContent('201');
    expect(oldWarehouseCalls.every(({ ctx }) => ctx.options.signal.aborted)).toBe(true);
    expect(server.calls
      .filter(({ options }) => !options.signal.aborted)
      .every(({ url }) => url.searchParams.get('warehouse_id') === '2')).toBe(true);

    await act(async () => {
      for (const pending of oldWarehouseCalls) {
        pending.resolve(jsonResponse(buildResponse(pending.ctx, staleConfig)));
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(screen.getByTestId('home-warehouse-name')).toHaveTextContent('乙仓');
    expect(screen.getByTestId('home-stock-objects-value')).toHaveTextContent('201');
    expect(screen.getByTestId('home-stock-actual-value')).toHaveTextContent('9007199254741233.1234');
    expect(screen.getByTestId('home-inbound-pending-value')).toHaveTextContent('193');
    expect(screen.getByTestId('home-exception-OVER')).toHaveTextContent('4');
    expect(screen.getByTestId('home-outbound-PENDING-value')).toHaveTextContent('11');
    expect(screen.getByTestId('home-outbound-logistics-SIGNED-value')).toHaveTextContent('101');
  });

  it('组件卸载时 abort 未完成请求，迟到响应不会产生更新或异常', async () => {
    const pendingCalls = [];
    installServer({
      onCall(ctx) {
        const pending = deferred();
        pending.ctx = ctx;
        pendingCalls.push(pending);
        return pending.promise;
      },
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const view = renderHome();
    await waitFor(() => expect(pendingCalls.length).toBeGreaterThanOrEqual(9));
    view.unmount();
    expect(pendingCalls.every(({ ctx }) => ctx.options.signal.aborted)).toBe(true);

    await act(async () => {
      for (const pending of pendingCalls) {
        pending.resolve(jsonResponse(buildResponse(pending.ctx)));
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(errors).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
  });
});

describe('F192 前置仓首页：空态与中英文', () => {
  it('空数据是成功加载后的真实 0 与空态提示，不保留加载占位', async () => {
    installServer({
      objects: [],
      notes: [],
      exceptionTotals: Object.fromEntries(EXCEPTION_TYPES.map((type) => [type, 0])),
      pendingTotal: 0,
      partialTotal: 0,
      completedOrders: [],
    });
    renderHome();
    await waitForAllLoaded();

    expect(screen.getByTestId('home-stock-objects-value')).toHaveTextContent('0');
    expect(screen.getByTestId('home-stock-buckets-value')).toHaveTextContent('0');
    expect(screen.getByTestId('home-stock-remaining-value')).toHaveTextContent('0');
    expect(screen.getByTestId('home-stock-actual-value')).toHaveTextContent('0');
    expect(screen.getByTestId('home-stock-section')).toHaveTextContent('当前仓库暂无在库对象');
    expect(screen.getByTestId('home-inbound-pending-value')).toHaveTextContent('0');
    expect(screen.getByTestId('home-inbound-pending'))
      .toHaveTextContent('未开始 0 · 登记中 0');
    expect(screen.getByTestId('home-inbound-waiting-section'))
      .toHaveTextContent('当前没有待清点的送货单');
    for (const type of EXCEPTION_TYPES) {
      expect(screen.getByTestId(`home-exception-${type}`).tagName).toBe('A');
      expect(screen.getByTestId(`home-exception-${type}`)).toHaveTextContent('0');
    }
    expect(screen.getByTestId('home-exceptions-section')).toHaveTextContent('当前没有待处理的入库异常');
    for (const id of ['PENDING', 'PARTIAL', ...LOGISTICS_STATUSES.map((s) => `logistics-${s}`)]) {
      expect(screen.getByTestId(`home-outbound-${id}-value`)).toHaveTextContent('0');
    }
    expect(screen.getByTestId('home-outbound-section')).toHaveTextContent('当前没有出库待办');
    expect(screen.queryByText('正在加载…')).toBeNull();
    expect(screen.getByTestId('home-last-updated')).not.toHaveTextContent('—');
    expect(api.post).not.toHaveBeenCalled();
  });

  it('英文界面：标题、四组、类型/物流状态、快捷入口与空能力说明均同步', async () => {
    await changeLocale('en');
    installServer();
    renderHome();
    await waitForAllLoaded();

    expect(screen.getByRole('heading', { name: 'Pre-warehouse Home' })).toBeInTheDocument();
    for (const title of ['Stock overview', 'Inbound to-dos', 'Exception to-dos', 'Outbound to-dos']) {
      expect(screen.getByRole('heading', { name: title })).toBeInTheDocument();
    }
    expect(screen.getByTestId('home-stock-objects')).toHaveTextContent('In-stock objects');
    expect(screen.getByTestId('home-stock-buckets')).toHaveTextContent('Specification buckets');
    expect(screen.getByTestId('home-stock-remaining')).toHaveTextContent('Total remaining');
    expect(screen.getByTestId('home-stock-actual')).toHaveTextContent('Total received');
    expect(screen.getByTestId('home-inbound-pending')).toHaveTextContent('To count');
    expect(screen.getByTestId('home-inbound-pending'))
      .toHaveTextContent('Not started 122 · Counting in progress 71');
    expect(screen.getByTestId('home-exception-UNEXPECTED')).toHaveTextContent('Unexpected arrival');
    expect(screen.getByTestId('home-exception-SHORT')).toHaveTextContent('Short received');
    expect(screen.getByTestId('home-outbound-PENDING')).toHaveTextContent('Awaiting confirmation');
    expect(screen.getByTestId('home-outbound-PARTIAL')).toHaveTextContent('Partially completed — continue');
    expect(screen.getByTestId('home-outbound-logistics-NOT_LOADED')).toHaveTextContent('Awaiting loading');
    expect(screen.getByTestId('home-outbound-logistics-HANDED_OVER')).toHaveTextContent('Awaiting sign-off');
    expect(screen.getByTestId('home-outbound-logistics-SIGNED')).toHaveTextContent('Signed');
    expect(screen.getByRole('link', { name: 'Whole-order outbound' }))
      .toHaveAttribute('href', '/shipyard-prewarehouse/outbound');
    expect(screen.getByRole('link', { name: 'Daily Needs' }))
      .toHaveAttribute('href', '/shipyard-prewarehouse/daily-needs');
    expect(screen.getByRole('link', { name: 'In-stock / Locations' }))
      .toHaveAttribute('href', '/shipyard-prewarehouse/locations');
    expect(screen.getByTestId('home-future-note'))
      .toHaveTextContent('Daily-needs to-do counts and recent activity are not connected yet');
    expect(screen.getByTestId('home-refresh')).toHaveTextContent('Refresh');
    expect(screen.queryByText('库存概览')).toBeNull();
  });

  it('英文界面错误与重试提示仍为本地文案，不回显服务端错误原文', async () => {
    await changeLocale('en');
    installServer({ failures: { outbound: 10 } });
    renderHome();
    const outbound = await screen.findByTestId('home-outbound-section');
    await waitFor(() => {
      expect(within(outbound).getByRole('alert'))
        .toHaveTextContent('Could not load this module. Click Retry to try again.');
    });
    expect(outbound).toHaveTextContent('—');
    expect(outbound).not.toHaveTextContent('SHOULD-NOT-BE-DISPLAYED');
    expect(within(outbound).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.getByTestId('home-stock-objects-value')).toHaveTextContent('201');
  });
});

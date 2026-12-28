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
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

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
import PrewarehouseReportsOverviewSection from '../components/PrewarehouseReportsOverviewSection.jsx';
import ShipyardPrewarehouseHome from '../pages/ShipyardPrewarehouseHome.jsx';
import { formatDateTime } from '../utils/shipyardDisplay.js';
import {
  PREWAREHOUSE_REPORT_OVERVIEW_PATH,
  loadPrewarehouseReportOverview,
  parsePrewarehouseReportDate,
} from '../utils/prewarehouseReports.js';

const PREWAREHOUSE = '/shipyard/prewarehouse';
const OVERVIEW_PATH = PREWAREHOUSE_REPORT_OVERVIEW_PATH;
const STOCK_PATH = `${PREWAREHOUSE}/in-stock-objects`;
const NOTES_PATH = `${PREWAREHOUSE}/drawing-counting/delivery-notes`;
const EXCEPTIONS_PATH = `${PREWAREHOUSE}/inbound-exceptions`;
const OUTBOUND_PATH = `${PREWAREHOUSE}/outbound-orders`;
const DAILY_SUMMARY_PATH = `${PREWAREHOUSE}/daily-needs/summary`;
const HOME = '/shipyard-prewarehouse/home';
const EXCEPTION_TYPES = ['NOT_ARRIVED', 'SHORT', 'OVER', 'UNEXPECTED'];
const DAILY_APPLICATION_STATUSES = ['DRAFT', 'PENDING', 'APPROVED', 'REJECTED'];
const DAILY_PROGRESS_STATUSES = [
  'UNLINKED',
  'PENDING',
  'PARTIAL',
  'COMPLETED_NOT_LOADED',
  'COMPLETED_LOADED',
  'COMPLETED_SHIPPED',
  'COMPLETED_HANDED_OVER',
  'COMPLETED_SIGNED',
];
const ERROR_TEXT = '报表概览加载失败，请点击「重试」再试。';
const INVALID_DATE_TEXT = '日期格式应为 YYYY-MM-DD 且为真实日期 → 未发送请求。';

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function makeOverview(warehouseId = 1, date = '2026-12-28', overrides = {}) {
  return {
    warehouse_id: warehouseId,
    date,
    generated_at: `${date}T23:59:59.123456+08:00`,
    today: {
      inbound: {
        receipt_count: 11,
        object_count: 7,
        actual_quantity_total: '9007199254740993.1234',
      },
      counting: { closed_session_count: 2, event_count: 5 },
      outbound: {
        confirmed_order_count: 3,
        confirmed_quantity_total: '100.0000',
        withdrawn_quantity_total: '2.5000',
        net_quantity_total: '-1.2400',
      },
      signed: { signed_order_count: 4 },
    },
    stock_by_ship: [
      {
        ship_no: 'H-220',
        object_count: 2,
        actual_quantity_total: '12.3400',
        outbound_quantity_total: '1.0000',
        withdrawn_quantity_total: '0.5000',
        remaining_quantity_total: '10.8400',
      },
      {
        ship_no: 'H-221',
        object_count: 1,
        actual_quantity_total: '6.0000',
        outbound_quantity_total: '5.0000',
        withdrawn_quantity_total: '0.0000',
        remaining_quantity_total: '1.0000',
      },
    ],
    locations: [
      {
        actual_storage_location: 'A-01/RACK-1',
        object_count: 2,
        item_count: 6,
        actual_quantity_total: '12.3400',
      },
    ],
    inbound_exceptions: {
      total: 10,
      open_count: 3,
      processed_count: 7,
      by_type: {
        NOT_ARRIVED: { total: 5, open_count: 2, processed_count: 3 },
        SHORT: { total: 0, open_count: 0, processed_count: 0 },
        OVER: { total: 1, open_count: 1, processed_count: 0 },
        UNEXPECTED: { total: 4, open_count: 0, processed_count: 4 },
      },
    },
    ...overrides,
  };
}

function zeroOverview(warehouseId = 1, date = '2026-12-28') {
  return makeOverview(warehouseId, date, {
    today: {
      inbound: { receipt_count: 0, object_count: 0, actual_quantity_total: '0' },
      counting: { closed_session_count: 0, event_count: 0 },
      outbound: {
        confirmed_order_count: 0,
        confirmed_quantity_total: '0',
        withdrawn_quantity_total: '0',
        net_quantity_total: '0',
      },
      signed: { signed_order_count: 0 },
    },
    stock_by_ship: [],
    locations: [],
    inbound_exceptions: {
      total: 0,
      open_count: 0,
      processed_count: 0,
      by_type: Object.fromEntries(EXCEPTION_TYPES.map((type) => [type, {
        total: 0,
        open_count: 0,
        processed_count: 0,
      }])),
    },
  });
}

function emptyDailySummary(warehouseId = 1) {
  return {
    warehouse_id: warehouseId,
    total: 0,
    application_status: Object.fromEntries(
      DAILY_APPLICATION_STATUSES.map((status) => [status, 0]),
    ),
    approved_outbound_progress: Object.fromEntries(
      DAILY_PROGRESS_STATUSES.map((status) => [status, 0]),
    ),
  };
}

function jsonResponse(payload, { ok = true, status = 200 } = {}) {
  return { ok, status, json: () => Promise.resolve(payload) };
}

function failing(status) {
  return Promise.resolve(jsonResponse({ error: 'SHOULD-NOT-BE-DISPLAYED' }, {
    ok: false,
    status,
  }));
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

function section() {
  return screen.getByTestId('home-reports-overview-section');
}

function renderSection(props = {}) {
  return render(
    <PrewarehouseReportsOverviewSection
      enabled
      warehouseId={runtime.warehouseId}
      refreshTick={0}
      {...props}
    />,
  );
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={[HOME]}>
      <ShipyardPrewarehouseHome />
    </MemoryRouter>,
  );
}

// Component-level server: only the overview endpoint is expected. `onOverview`
// can return a response promise or undefined to fall back to a valid payload.
function installOverviewServer({ overview = null, onOverview = null } = {}) {
  const calls = [];
  api.get.mockImplementation((path, options = {}) => {
    const url = new URL(path, 'http://home.test');
    calls.push({ path, url, options });
    if (onOverview) {
      const custom = onOverview({ path, url, options, calls });
      if (custom !== undefined) return custom;
    }
    const warehouseId = Number(url.searchParams.get('warehouse_id'));
    const date = url.searchParams.get('date') || '2026-12-28';
    const payload = typeof overview === 'function'
      ? overview(warehouseId, date, url)
      : overview ?? makeOverview(warehouseId, date);
    return Promise.resolve(jsonResponse(payload));
  });
  return calls;
}

// Full-page server: existing F192/F205 modules return empty valid payloads so
// the new section can be exercised next to them.
function installHomeServer({ overview = null, onDailySummary = null } = {}) {
  const calls = [];
  api.get.mockImplementation((path, options = {}) => {
    const url = new URL(path, 'http://home.test');
    let key = 'other';
    if (url.pathname === STOCK_PATH) key = 'stock';
    else if (url.pathname === NOTES_PATH) key = 'notes';
    else if (url.pathname === EXCEPTIONS_PATH) key = 'exceptions';
    else if (url.pathname === OUTBOUND_PATH) key = 'outbound';
    else if (url.pathname === DAILY_SUMMARY_PATH) key = 'dailySummary';
    else if (url.pathname === OVERVIEW_PATH) key = 'overview';
    const ctx = { key, path, url, options, calls };
    calls.push(ctx);
    const warehouseId = Number(url.searchParams.get('warehouse_id'));

    if (key === 'overview') {
      if (overview) {
        const custom = overview(ctx);
        if (custom !== undefined) return custom;
      }
      const date = url.searchParams.get('date') || '2026-12-28';
      return Promise.resolve(jsonResponse(makeOverview(warehouseId, date)));
    }
    if (key === 'dailySummary') {
      if (onDailySummary) {
        const custom = onDailySummary(ctx);
        if (custom !== undefined) return custom;
      }
      return Promise.resolve(jsonResponse(emptyDailySummary(warehouseId)));
    }
    if (key === 'stock') {
      return Promise.resolve(jsonResponse({
        warehouse_id: warehouseId, objects: [], total: 0, limit: 200, offset: 0,
      }));
    }
    if (key === 'notes') {
      return Promise.resolve(jsonResponse({
        warehouse_id: warehouseId,
        delivery_notes: [],
        total: 0,
        limit: 200,
        offset: 0,
      }));
    }
    if (key === 'exceptions') {
      return Promise.resolve(jsonResponse({ items: [], total: 0 }));
    }
    if (key === 'outbound') {
      const status = url.searchParams.get('status');
      if (status === 'COMPLETED') {
        return Promise.resolve(jsonResponse({
          warehouse_id: warehouseId, orders: [], total: 0, limit: 200, offset: 0,
        }));
      }
      return Promise.resolve(jsonResponse({ orders: [], total: 0 }));
    }
    throw new Error(`Unexpected home API request: ${url.toString()}`);
  });
  return calls;
}

function callsOf(calls, key) {
  return calls.filter((call) => call.key === key);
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

describe('F220 首页前置仓报表概览：展示', () => {
  test('首屏按当前仓请求概览：不传 date、no-store+signal；今日四组、按船/库位表与四类异常原样展示', async () => {
    const calls = installOverviewServer();
    renderSection({ warehouseId: 7 });
    const sec = section();
    await within(sec).findByTestId('home-reports-today-inbound');

    expect(calls).toHaveLength(1);
    expect(calls[0].url.pathname).toBe(OVERVIEW_PATH);
    expect(calls[0].url.searchParams.get('warehouse_id')).toBe('7');
    expect(calls[0].url.searchParams.has('date')).toBe(false);
    expect(calls[0].options).toMatchObject({ cache: 'no-store' });
    expect(calls[0].options.signal).toBeInstanceOf(AbortSignal);

    const payload = makeOverview(7, '2026-12-28');
    expect(within(sec).getByTestId('home-reports-response-date'))
      .toHaveTextContent('2026-12-28');
    expect(within(sec).getByTestId('home-reports-generated-at'))
      .toHaveTextContent(formatDateTime(payload.generated_at));

    const values = {
      'home-reports-inbound-receipt-count': '11',
      'home-reports-inbound-object-count': '7',
      'home-reports-inbound-actual-quantity-total': '9007199254740993.1234',
      'home-reports-counting-closed-session-count': '2',
      'home-reports-counting-event-count': '5',
      'home-reports-outbound-confirmed-order-count': '3',
      'home-reports-outbound-confirmed-quantity-total': '100.0000',
      'home-reports-outbound-withdrawn-quantity-total': '2.5000',
      'home-reports-outbound-net-quantity-total': '-1.2400',
      'home-reports-signed-signed-order-count': '4',
    };
    for (const [testId, expected] of Object.entries(values)) {
      expect(within(sec).getByTestId(`${testId}-value`)).toHaveTextContent(expected);
    }
    for (const group of ['inbound', 'counting', 'outbound', 'signed']) {
      expect(within(sec).getByTestId(`home-reports-today-${group}`)).toBeInTheDocument();
    }

    const stock = within(sec).getByTestId('home-reports-stock-by-ship');
    expect(within(stock).getAllByRole('columnheader').map((cell) => cell.textContent))
      .toEqual(['船号', '对象数', '实收合计', '净已出合计', '撤回合计', '剩余合计']);
    expect(within(stock).getAllByRole('row')).toHaveLength(3);
    const firstShip = within(stock).getByText('H-220').closest('tr');
    expect(within(firstShip).getAllByRole('cell').map((cell) => cell.textContent))
      .toEqual(['H-220', '2', '12.3400', '1.0000', '0.5000', '10.8400']);
    const secondShip = within(stock).getByText('H-221').closest('tr');
    expect(within(secondShip).getAllByRole('cell').map((cell) => cell.textContent))
      .toEqual(['H-221', '1', '6.0000', '5.0000', '0.0000', '1.0000']);

    const locations = within(sec).getByTestId('home-reports-locations');
    expect(within(locations).getAllByRole('columnheader').map((cell) => cell.textContent))
      .toEqual(['库位', '对象数', '条数', '实收合计']);
    const locationRow = within(locations).getByText('A-01/RACK-1').closest('tr');
    expect(within(locationRow).getAllByRole('cell').map((cell) => cell.textContent))
      .toEqual(['A-01/RACK-1', '2', '6', '12.3400']);

    expect(within(sec).getByTestId('home-reports-exception-total-value')).toHaveTextContent('10');
    expect(within(sec).getByTestId('home-reports-exception-open-value')).toHaveTextContent('3');
    expect(within(sec).getByTestId('home-reports-exception-processed-value'))
      .toHaveTextContent('7');
    const byType = within(sec).getByTestId('home-reports-exceptions-by-type');
    const exceptionRows = within(byType).getAllByRole('row');
    expect(exceptionRows).toHaveLength(5);
    const expectedByType = {
      NOT_ARRIVED: ['5', '2', '3'],
      SHORT: ['0', '0', '0'],
      OVER: ['1', '1', '0'],
      UNEXPECTED: ['4', '0', '4'],
    };
    EXCEPTION_TYPES.forEach((type, index) => {
      const cells = within(exceptionRows[index + 1]).getAllByRole('cell')
        .map((cell) => cell.textContent);
      expect(cells).toEqual([
        i18n.t(`shipyardPrewarehouse.home.exceptions.types.${type}`),
        ...expectedByType[type],
      ]);
    });

    // Read-only: no links, no write/export controls, only local date/refresh controls.
    expect(within(sec).queryAllByRole('link')).toHaveLength(0);
    expect(within(sec).getAllByRole('button').map((button) => button.textContent))
      .toEqual(['查询日期', '恢复今日', '刷新概览']);
    expect(sec).not.toHaveTextContent(/导出|编辑|删除/);
  });

  test('加载中不显示假 0；成功后的真实 0、空按船/库位空态与固定四类 0 正常显示', async () => {
    const pending = deferred();
    const calls = installOverviewServer({ onOverview: () => pending.promise });
    renderSection();
    const sec = section();
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(within(sec).getByTestId('home-reports-loading')).toBeInTheDocument();
    expect(within(sec).queryByTestId('home-reports-today-inbound')).toBeNull();
    expect(within(sec).queryByTestId('home-reports-inbound-receipt-count-value')).toBeNull();
    expect(sec).not.toHaveTextContent('0');

    await act(async () => {
      pending.resolve(jsonResponse(zeroOverview(1, '2026-12-28')));
      await Promise.resolve();
      await Promise.resolve();
    });
    await within(sec).findByTestId('home-reports-today-inbound');
    expect(within(sec).queryByTestId('home-reports-loading')).toBeNull();
    for (const testId of [
      'home-reports-inbound-receipt-count',
      'home-reports-inbound-object-count',
      'home-reports-outbound-net-quantity-total',
      'home-reports-signed-signed-order-count',
      'home-reports-exception-total',
      'home-reports-exception-open',
      'home-reports-exception-processed',
    ]) {
      expect(within(sec).getByTestId(`${testId}-value`)).toHaveTextContent('0');
    }
    expect(within(sec).getByTestId('home-reports-inbound-actual-quantity-total-value'))
      .toHaveTextContent('0');
    expect(within(sec).getByTestId('home-reports-stock-by-ship'))
      .toHaveTextContent('当前仓库暂无按船库存。');
    expect(within(sec).getByTestId('home-reports-locations'))
      .toHaveTextContent('当前仓库暂无库位汇总。');
    const rows = within(within(sec).getByTestId('home-reports-exceptions-by-type'))
      .getAllByRole('row');
    expect(rows).toHaveLength(5);
    for (const row of rows.slice(1)) {
      expect(within(row).getAllByRole('cell').map((cell) => cell.textContent).slice(1))
        .toEqual(['0', '0', '0']);
    }
  });
});

describe('F220 报表日期与请求校验', () => {
  test('日期查询只在合法 YYYY-MM-DD 时发送；非法日期本地提示且不发请求；清空/恢复默认省略 date', async () => {
    const calls = installOverviewServer();
    renderSection();
    const sec = section();
    await within(sec).findByTestId('home-reports-today-inbound');
    const input = within(sec).getByLabelText('报表日期');
    const form = input.closest('form');
    expect(within(sec).getByTestId('home-reports-response-date'))
      .toHaveTextContent('2026-12-28');

    for (const bad of ['2026-02-30', '2025-02-29', '2026-2-3', 'abc', '2026-13-01']) {
      fireEvent.change(input, { target: { value: bad } });
      fireEvent.submit(form);
      expect(within(sec).getByTestId('home-reports-date-error'))
        .toHaveTextContent(INVALID_DATE_TEXT);
      expect(calls).toHaveLength(1);
      expect(within(sec).getByTestId('home-reports-response-date'))
        .toHaveTextContent('2026-12-28');
    }

    fireEvent.change(input, { target: { value: '2024-02-29' } });
    fireEvent.submit(form);
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].url.searchParams.get('date')).toBe('2024-02-29');
    expect(calls[1].url.searchParams.get('warehouse_id')).toBe('1');
    await waitFor(() => expect(within(section()).getByTestId('home-reports-response-date'))
      .toHaveTextContent('2024-02-29'));
    expect(within(section()).queryByTestId('home-reports-date-error')).toBeNull();

    fireEvent.click(within(section()).getByTestId('home-reports-date-clear'));
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls[2].url.searchParams.has('date')).toBe(false);
    expect(within(section()).getByLabelText('报表日期')).toHaveValue('');
    await waitFor(() => expect(within(section()).getByTestId('home-reports-response-date'))
      .toHaveTextContent('2026-12-28'));

    const currentInput = within(section()).getByLabelText('报表日期');
    fireEvent.change(currentInput, { target: { value: '2026-12-27' } });
    fireEvent.submit(currentInput.closest('form'));
    await waitFor(() => expect(calls).toHaveLength(4));
    expect(calls[3].url.searchParams.get('date')).toBe('2026-12-27');

    fireEvent.change(currentInput, { target: { value: '' } });
    fireEvent.submit(currentInput.closest('form'));
    await waitFor(() => expect(calls).toHaveLength(5));
    expect(calls[4].url.searchParams.has('date')).toBe(false);
    await waitFor(() => expect(within(section()).getByTestId('home-reports-response-date'))
      .toHaveTextContent('2026-12-28'));
  });

  test('换日期失败先清旧数字并显示本地错误；重试沿用新日期；成功后才显示新日期数据', async () => {
    let failNextDate = false;
    const calls = installOverviewServer({
      onOverview: ({ url }) => {
        if (failNextDate) return failing(500);
        const warehouseId = Number(url.searchParams.get('warehouse_id'));
        const date = url.searchParams.get('date') || '2026-12-28';
        return Promise.resolve(jsonResponse(makeOverview(warehouseId, date)));
      },
    });
    renderSection();
    await within(section()).findByTestId('home-reports-today-inbound');
    expect(within(section()).getByTestId('home-reports-response-date'))
      .toHaveTextContent('2026-12-28');

    failNextDate = true;
    const input = within(section()).getByLabelText('报表日期');
    fireEvent.change(input, { target: { value: '2026-12-27' } });
    fireEvent.submit(input.closest('form'));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].url.searchParams.get('date')).toBe('2026-12-27');
    await within(section()).findByTestId('home-reports-error');
    expect(within(section()).getByTestId('home-reports-error')).toHaveTextContent(ERROR_TEXT);
    expect(within(section()).queryByTestId('home-reports-response-date')).toBeNull();
    expect(within(section()).queryByTestId('home-reports-today-inbound')).toBeNull();
    expect(within(section()).queryByTestId('home-reports-inbound-receipt-count-value'))
      .toBeNull();
    expect(section()).not.toHaveTextContent('9007199254740993.1234');

    failNextDate = false;
    fireEvent.click(within(section()).getByTestId('home-reports-retry'));
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls[2].url.searchParams.get('date')).toBe('2026-12-27');
    await waitFor(() => expect(within(section()).getByTestId('home-reports-response-date'))
      .toHaveTextContent('2026-12-27'));
    expect(within(section()).getByTestId('home-reports-today-inbound')).toBeInTheDocument();
  });

  test('loadPrewarehouseReportOverview / parsePrewarehouseReportDate：请求形状、日期校验与畸形响应拒绝', async () => {
    expect(parsePrewarehouseReportDate('2024-02-29')).toBe('2024-02-29');
    expect(parsePrewarehouseReportDate('2025-02-29')).toBeNull();
    expect(parsePrewarehouseReportDate('2026-2-3')).toBeNull();
    expect(parsePrewarehouseReportDate('2026-13-01')).toBeNull();
    expect(parsePrewarehouseReportDate(20260203)).toBeNull();

    const base = makeOverview(1, '2026-12-28');
    const controller = new AbortController();
    api.get.mockResolvedValueOnce(jsonResponse(base));
    const result = await loadPrewarehouseReportOverview({
      warehouseId: 1,
      signal: controller.signal,
    });
    expect(result).toEqual(base);
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(api.get).toHaveBeenCalledWith(
      `${OVERVIEW_PATH}?warehouse_id=1`,
      { signal: controller.signal, cache: 'no-store' },
    );

    api.get.mockReset();
    api.get.mockResolvedValueOnce(jsonResponse(makeOverview(1, '2024-02-29')));
    const dated = await loadPrewarehouseReportOverview({
      warehouseId: 1,
      date: '2024-02-29',
      signal: controller.signal,
    });
    expect(dated.date).toBe('2024-02-29');
    expect(api.get).toHaveBeenCalledWith(
      `${OVERVIEW_PATH}?warehouse_id=1&date=2024-02-29`,
      { signal: controller.signal, cache: 'no-store' },
    );

    api.get.mockReset();
    await expect(loadPrewarehouseReportOverview({
      warehouseId: 1,
      date: '2026-02-30',
      signal: controller.signal,
    })).rejects.toThrow();
    expect(api.get).not.toHaveBeenCalled();

    const invalidPayloads = [
      ['null payload', () => null],
      ['wrong warehouse', (p) => ({ ...p, warehouse_id: 2 })],
      ['malformed date', (p) => ({ ...p, date: '2026-02-30' })],
      ['missing generated_at', (p) => { const c = clone(p); delete c.generated_at; return c; }],
      ['bad generated_at', (p) => ({ ...p, generated_at: 'not-a-date' })],
      ['missing today', (p) => { const c = clone(p); delete c.today; return c; }],
      ['missing inbound', (p) => { const c = clone(p); delete c.today.inbound; return c; }],
      ['string count', (p) => {
        const c = clone(p);
        c.today.inbound.receipt_count = '11';
        return c;
      }],
      ['negative count', (p) => {
        const c = clone(p);
        c.today.inbound.object_count = -1;
        return c;
      }],
      ['fractional count', (p) => {
        const c = clone(p);
        c.today.counting.event_count = 1.5;
        return c;
      }],
      ['numeric quantity', (p) => {
        const c = clone(p);
        c.today.inbound.actual_quantity_total = 12.34;
        return c;
      }],
      ['non-decimal quantity', (p) => {
        const c = clone(p);
        c.today.outbound.withdrawn_quantity_total = '1e3';
        return c;
      }],
      ['negative non-net quantity', (p) => {
        const c = clone(p);
        c.today.inbound.actual_quantity_total = '-1.0000';
        return c;
      }],
      ['missing signed', (p) => { const c = clone(p); delete c.today.signed; return c; }],
      ['stock not array', (p) => ({ ...p, stock_by_ship: {} })],
      ['bad ship_no', (p) => {
        const c = clone(p);
        c.stock_by_ship[0].ship_no = 7;
        return c;
      }],
      ['negative stock count', (p) => {
        const c = clone(p);
        c.stock_by_ship[0].object_count = -2;
        return c;
      }],
      ['numeric stock quantity', (p) => {
        const c = clone(p);
        c.stock_by_ship[0].remaining_quantity_total = 10.84;
        return c;
      }],
      ['missing locations', (p) => { const c = clone(p); delete c.locations; return c; }],
      ['missing location field', (p) => {
        const c = clone(p);
        delete c.locations[0].item_count;
        return c;
      }],
      ['bad location name', (p) => {
        const c = clone(p);
        c.locations[0].actual_storage_location = 3;
        return c;
      }],
      ['missing exception summary', (p) => {
        const c = clone(p);
        delete c.inbound_exceptions;
        return c;
      }],
      ['missing exception type', (p) => {
        const c = clone(p);
        delete c.inbound_exceptions.by_type.SHORT;
        return c;
      }],
      ['negative exception count', (p) => {
        const c = clone(p);
        c.inbound_exceptions.by_type.UNEXPECTED.open_count = -1;
        return c;
      }],
      ['string exception total', (p) => {
        const c = clone(p);
        c.inbound_exceptions.total = '10';
        return c;
      }],
    ];
    for (const [, makePayload] of invalidPayloads) {
      api.get.mockReset();
      api.get.mockResolvedValueOnce(jsonResponse(makePayload(clone(base))));
      await expect(loadPrewarehouseReportOverview({ warehouseId: 1 })).rejects.toThrow();
    }

    // Requested date must match the response date.
    api.get.mockReset();
    api.get.mockResolvedValueOnce(jsonResponse(makeOverview(1, '2026-12-28')));
    await expect(loadPrewarehouseReportOverview({
      warehouseId: 1,
      date: '2026-12-27',
    })).rejects.toThrow();

    // Network/HTTP/JSON errors are rejected, not defaulted.
    api.get.mockReset();
    api.get.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(loadPrewarehouseReportOverview({ warehouseId: 1 })).rejects.toThrow();
    api.get.mockReset();
    api.get.mockResolvedValueOnce(jsonResponse({ error: 'x' }, { ok: false, status: 403 }));
    await expect(loadPrewarehouseReportOverview({ warehouseId: 1 })).rejects.toThrow();
    api.get.mockReset();
    api.get.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.reject(new SyntaxError('bad json')),
    });
    await expect(loadPrewarehouseReportOverview({ warehouseId: 1 })).rejects.toThrow();
  });
});

describe('F220 失败、重试与取消', () => {
  test('401/403/404/500/网络/非法响应均为本地文案、不自动重发、不显示假数；手动重试成功', async () => {
    const cases = [
      ['401', () => failing(401)],
      ['403', () => failing(403)],
      ['404', () => failing(404)],
      ['500', () => failing(500)],
      ['network', () => Promise.reject(new TypeError('Failed to fetch'))],
      ['bad-shape', () => Promise.resolve(jsonResponse({
        warehouse_id: 1,
        date: '2026-12-28',
        generated_at: '2026-12-28T10:00:00+08:00',
        today: null,
        stock_by_ship: [],
        locations: [],
      }))],
      ['bad-json', () => Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.reject(new SyntaxError('bad json')),
      })],
    ];
    for (const [, makeFailure] of cases) {
      let failingNow = true;
      const calls = installOverviewServer({
        onOverview: () => (failingNow
          ? makeFailure()
          : Promise.resolve(jsonResponse(makeOverview(1, '2026-12-28')))),
      });
      const view = renderSection();
      const sec = section();
      await within(sec).findByTestId('home-reports-error');
      expect(within(sec).getByTestId('home-reports-error')).toHaveTextContent(ERROR_TEXT);
      expect(sec).not.toHaveTextContent('SHOULD-NOT-BE-DISPLAYED');
      expect(within(sec).queryByTestId('home-reports-today-inbound')).toBeNull();
      expect(within(sec).queryByTestId('home-reports-response-date')).toBeNull();
      expect(within(sec).queryByTestId('home-reports-loading')).toBeNull();
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(calls).toHaveLength(1);

      failingNow = false;
      fireEvent.click(within(sec).getByTestId('home-reports-retry'));
      await within(sec).findByTestId('home-reports-today-inbound');
      expect(within(sec).queryByTestId('home-reports-error')).toBeNull();
      expect(within(sec).getByTestId('home-reports-inbound-receipt-count-value'))
        .toHaveTextContent('11');
      expect(calls).toHaveLength(2);
      view.unmount();
      api.get.mockClear();
    }
  });

  test('换日期/刷新取消旧请求；迟到响应不覆盖再发送请求的新日期状态', async () => {
    const pending = [deferred(), deferred()];
    let attempt = 0;
    const calls = installOverviewServer({
      onOverview: () => {
        const current = pending[attempt];
        attempt += 1;
        return current.promise;
      },
    });
    renderSection();
    const sec = section();
    await waitFor(() => expect(calls).toHaveLength(1));

    const input = within(sec).getByLabelText('报表日期');
    fireEvent.change(input, { target: { value: '2026-12-27' } });
    fireEvent.submit(input.closest('form'));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[0].options.signal.aborted).toBe(true);

    await act(async () => {
      pending[0].resolve(jsonResponse(makeOverview(1, '2026-12-28')));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(within(section()).queryByTestId('home-reports-response-date')).toBeNull();
    expect(within(section()).getByTestId('home-reports-loading')).toBeInTheDocument();
    expect(section()).not.toHaveTextContent('H-220');

    await act(async () => {
      pending[1].resolve(jsonResponse(makeOverview(1, '2026-12-27')));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(within(section()).getByTestId('home-reports-response-date'))
      .toHaveTextContent('2026-12-27');
    expect(within(section()).getByText('H-220')).toBeInTheDocument();
    expect(within(section()).queryByTestId('home-reports-loading')).toBeNull();
  });

  test('切仓取消旧请求并隔离迟到响应；新仓以当前仓和新数据渲染', async () => {
    const pending = [deferred(), deferred(), deferred(), deferred()];
    let attempt = 0;
    const calls = installOverviewServer({
      onOverview: () => {
        const current = pending[attempt];
        attempt += 1;
        return current.promise;
      },
    });
    const view = renderSection({ warehouseId: 1 });
    await waitFor(() => expect(calls).toHaveLength(1));
    await act(async () => {
      pending[0].resolve(jsonResponse(makeOverview(1, '2026-12-28')));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(within(section()).getByTestId('home-reports-response-date'))
      .toHaveTextContent('2026-12-28');

    // Refresh for warehouse 1 is in flight, then the warehouse changes to 2.
    fireEvent.click(within(section()).getByTestId('home-reports-refresh'));
    await waitFor(() => expect(calls).toHaveLength(2));
    view.rerender(
      <PrewarehouseReportsOverviewSection enabled warehouseId={2} refreshTick={0} />,
    );
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls[1].options.signal.aborted).toBe(true);
    expect(calls[2].url.searchParams.get('warehouse_id')).toBe('2');
    expect(within(section()).getByTestId('home-reports-loading')).toBeInTheDocument();
    expect(section()).not.toHaveTextContent('H-220');

    await act(async () => {
      pending[1].resolve(jsonResponse(makeOverview(1, '2026-12-28')));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(within(section()).queryByTestId('home-reports-response-date')).toBeNull();
    expect(within(section()).getByTestId('home-reports-loading')).toBeInTheDocument();
    expect(section()).not.toHaveTextContent('H-220');

    const warehouseTwo = makeOverview(2, '2026-12-28');
    warehouseTwo.stock_by_ship[0].ship_no = 'H-WAREHOUSE-2';
    await act(async () => {
      pending[2].resolve(jsonResponse(warehouseTwo));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(within(section()).getByTestId('home-reports-response-date'))
      .toHaveTextContent('2026-12-28');
    expect(within(section()).getByText('H-WAREHOUSE-2')).toBeInTheDocument();
    expect(within(section()).queryByText('H-220')).toBeNull();
  });

  test('卸载取消未完成请求，迟到响应被忽略且不抛错', async () => {
    const pending = deferred();
    const calls = installOverviewServer({ onOverview: () => pending.promise });
    const view = renderSection();
    await waitFor(() => expect(calls).toHaveLength(1));
    view.unmount();
    expect(calls[0].options.signal.aborted).toBe(true);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await act(async () => {
      pending.resolve(jsonResponse(makeOverview(1, '2026-12-28')));
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(errors).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
  });

  test('重复点击刷新只发一请求；刷新失败清旧数字并本地报错；重试恢复', async () => {
    const pending = deferred();
    let phase = 0;
    const refreshed = makeOverview(1, '2026-12-28', {
      today: {
        inbound: { receipt_count: 99, object_count: 88, actual_quantity_total: '123.4500' },
        counting: { closed_session_count: 2, event_count: 5 },
        outbound: {
          confirmed_order_count: 3,
          confirmed_quantity_total: '100.0000',
          withdrawn_quantity_total: '2.5000',
          net_quantity_total: '-1.2400',
        },
        signed: { signed_order_count: 4 },
      },
    });
    const calls = installOverviewServer({
      onOverview: () => {
        if (phase === 0) return Promise.resolve(jsonResponse(makeOverview(1, '2026-12-28')));
        if (phase === 1) return pending.promise;
        if (phase === 2) return failing(500);
        return Promise.resolve(jsonResponse(refreshed));
      },
    });
    renderSection();
    const sec = section();
    await within(sec).findByTestId('home-reports-today-inbound');
    expect(calls).toHaveLength(1);

    const refresh = within(sec).getByTestId('home-reports-refresh');
    phase = 1;
    act(() => {
      refresh.click();
      refresh.click();
    });
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(within(sec).getByTestId('home-reports-loading')).toBeInTheDocument();
    expect(within(sec).queryByTestId('home-reports-today-inbound')).toBeNull();
    expect(within(sec).queryByTestId('home-reports-inbound-receipt-count-value')).toBeNull();
    expect(section()).not.toHaveTextContent('9007199254740993.1234');
    expect(within(sec).getByTestId('home-reports-refresh')).toBeDisabled();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(calls).toHaveLength(2);

    await act(async () => {
      pending.resolve(jsonResponse(refreshed));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(within(section()).getByTestId(
      'home-reports-inbound-receipt-count-value',
    )).toHaveTextContent('99'));
    expect(within(section()).getByTestId('home-reports-refresh')).not.toBeDisabled();

    phase = 2;
    fireEvent.click(within(section()).getByTestId('home-reports-refresh'));
    await waitFor(() => expect(calls).toHaveLength(3));
    await within(section()).findByTestId('home-reports-error');
    expect(within(section()).getByTestId('home-reports-error')).toHaveTextContent(ERROR_TEXT);
    expect(within(section()).queryByTestId('home-reports-inbound-receipt-count-value'))
      .toBeNull();
    expect(section()).not.toHaveTextContent('99');

    phase = 3;
    fireEvent.click(within(section()).getByTestId('home-reports-retry'));
    await waitFor(() => expect(calls).toHaveLength(4));
    await waitFor(() => expect(within(section()).getByTestId(
      'home-reports-inbound-receipt-count-value',
    )).toHaveTextContent('99'));
    expect(within(section()).queryByTestId('home-reports-error')).toBeNull();
  });
});

describe('F220 首页集成：与 F205/其他模块、权限和刷新', () => {
  test('概览失败不阻塞日需汇总与现有卡片；概览重试只重取概览', async () => {
    let overviewFails = true;
    const calls = installHomeServer({
      overview: () => (overviewFails ? failing(500) : undefined),
    });
    renderPage();
    await screen.findByTestId('home-daily-needs-total');
    await screen.findByTestId('home-reports-error');
    expect(screen.getByTestId('home-daily-needs-total')).toHaveTextContent('日需总数 0');
    expect(screen.getByTestId('home-stock-section')).toBeInTheDocument();
    expect(screen.getByTestId('home-outbound-section')).toBeInTheDocument();
    expect(screen.getByTestId('home-reports-overview-section')).toHaveTextContent(ERROR_TEXT);
    expect(screen.getByTestId('home-reports-overview-section'))
      .not.toHaveTextContent('SHOULD-NOT-BE-DISPLAYED');

    const before = {
      overview: callsOf(calls, 'overview').length,
      summary: callsOf(calls, 'dailySummary').length,
      stock: callsOf(calls, 'stock').length,
      outbound: callsOf(calls, 'outbound').length,
    };
    overviewFails = false;
    fireEvent.click(screen.getByTestId('home-reports-retry'));
    await screen.findByTestId('home-reports-today-inbound');
    await waitFor(() => expect(callsOf(calls, 'overview')).toHaveLength(before.overview + 1));
    expect(callsOf(calls, 'dailySummary')).toHaveLength(before.summary);
    expect(callsOf(calls, 'stock')).toHaveLength(before.stock);
    expect(callsOf(calls, 'outbound')).toHaveLength(before.outbound);
    expect(screen.getByTestId('home-reports-inbound-receipt-count-value')).toHaveTextContent('11');
    expect(screen.getByTestId('home-daily-needs-total')).toHaveTextContent('日需总数 0');
  });

  test('日需汇总失败不阻塞概览；日需重试只重取 summary，概览数据不被覆盖', async () => {
    let summaryFails = true;
    const calls = installHomeServer({
      onDailySummary: () => (summaryFails ? failing(500) : undefined),
    });
    renderPage();
    await screen.findByTestId('home-reports-today-inbound');
    const daily = screen.getByTestId('home-daily-needs-section');
    await waitFor(() => expect(within(daily).getByRole('alert')).toBeInTheDocument());
    expect(screen.getByTestId('home-reports-inbound-receipt-count-value')).toHaveTextContent('11');
    expect(screen.getByTestId('home-reports-stock-by-ship')).toHaveTextContent('H-220');
    expect(within(daily).queryByTestId('home-daily-needs-total')).toBeNull();

    const before = {
      overview: callsOf(calls, 'overview').length,
      summary: callsOf(calls, 'dailySummary').length,
    };
    summaryFails = false;
    fireEvent.click(within(daily).getByRole('button', { name: '重试' }));
    await screen.findByTestId('home-daily-needs-total');
    await waitFor(() => expect(callsOf(calls, 'dailySummary')).toHaveLength(before.summary + 1));
    expect(callsOf(calls, 'overview')).toHaveLength(before.overview);
    expect(screen.getByTestId('home-daily-needs-total')).toHaveTextContent('日需总数 0');
    expect(screen.getByTestId('home-reports-inbound-receipt-count-value')).toHaveTextContent('11');
    expect(screen.getByTestId('home-reports-stock-by-ship')).toHaveTextContent('H-220');
  });

  test('无首页权限或无可用仓库：不请求概览、不显示假数；仅出库页权限的登录用户也可读概览', async () => {
    runtime.user = { role: 'USER', allowed_pages: ['inventory'] };
    renderPage();
    expect(screen.getByTestId('home-no-access')).toBeInTheDocument();
    expect(screen.queryByTestId('home-reports-overview-section')).toBeNull();
    expect(screen.queryByTestId('home-reports-today-inbound')).toBeNull();
    expect(api.get).not.toHaveBeenCalled();
    cleanup();

    runtime.user = { role: 'ADMIN' };
    runtime.warehouseId = null;
    runtime.warehouse = null;
    runtime.warehouses = [];
    installHomeServer();
    renderPage();
    expect(screen.getByTestId('home-no-warehouse')).toBeInTheDocument();
    expect(screen.queryByTestId('home-reports-overview-section')).toBeNull();
    expect(api.get).not.toHaveBeenCalled();
    cleanup();

    runtime.user = { role: 'VIEWER', allowed_pages: ['shipyard-outbound'] };
    runtime.warehouseId = 1;
    runtime.warehouse = { warehouse_id: 1, warehouse_name: '甲仓' };
    runtime.warehouses = [{ warehouse_id: 1, warehouse_name: '甲仓' }];
    const calls = installHomeServer();
    renderPage();
    await screen.findByTestId('home-daily-needs-total');
    await screen.findByTestId('home-reports-today-inbound');
    await waitFor(() => expect(callsOf(calls, 'overview')).toHaveLength(1));
    expect(callsOf(calls, 'overview')[0].url.searchParams.get('warehouse_id')).toBe('1');
    expect(callsOf(calls, 'overview')[0].url.searchParams.has('date')).toBe(false);
    expect(screen.getByTestId('home-reports-overview-section')).toBeInTheDocument();
    expect(screen.queryByTestId('home-stock-section')).toBeNull();
    expect(screen.getByTestId('home-daily-needs-section')).toBeInTheDocument();
    expect(screen.getByTestId('home-future-note')).toBeInTheDocument();
  });

  test('概览 403 只在本区显示本地错误，不影响日需汇总、库存/出库卡片与快捷入口', async () => {
    const calls = installHomeServer({ overview: () => failing(403) });
    renderPage();
    await screen.findByTestId('home-reports-error');
    await screen.findByTestId('home-daily-needs-total');
    await screen.findByTestId('home-stock-objects-value');
    await screen.findByTestId('home-outbound-PENDING-value');
    expect(screen.getByTestId('home-reports-error')).toHaveTextContent(ERROR_TEXT);
    expect(screen.queryByTestId('home-no-access')).toBeNull();
    expect(screen.getByTestId('home-daily-needs-section'))
      .not.toHaveTextContent('报表概览加载失败');
    expect(screen.getByTestId('home-daily-needs-total')).toHaveTextContent('日需总数 0');
    expect(screen.getByTestId('home-stock-objects-value')).toHaveTextContent('0');
    expect(screen.getByTestId('home-outbound-PENDING-value')).toHaveTextContent('0');
    expect(callsOf(calls, 'overview')).toHaveLength(1);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(callsOf(calls, 'overview')).toHaveLength(1);
  });

  test('组合：顶部刷新同步重取概览；概览独立刷新只重取概览，日需面板与快捷入口保持不变', async () => {
    const calls = installHomeServer();
    renderPage();
    await screen.findByTestId('home-daily-needs-total');
    await screen.findByTestId('home-reports-today-inbound');
    expect(screen.getByRole('heading', { name: '快捷入口' })).toBeInTheDocument();
    expect(screen.getByTestId('home-future-note'))
      .toHaveTextContent('日需申请与配送进度已接入');

    const overviewCount = () => callsOf(calls, 'overview').length;
    const summaryCount = () => callsOf(calls, 'dailySummary').length;
    const before = { overview: overviewCount(), summary: summaryCount() };

    fireEvent.click(screen.getByTestId('home-reports-refresh'));
    await waitFor(() => expect(overviewCount()).toBe(before.overview + 1));
    await screen.findByTestId('home-reports-today-inbound');
    expect(summaryCount()).toBe(before.summary);

    fireEvent.click(screen.getByTestId('home-refresh'));
    await waitFor(() => expect(overviewCount()).toBe(before.overview + 2));
    await waitFor(() => expect(summaryCount()).toBe(before.summary + 1));
    await screen.findByTestId('home-reports-today-inbound');
    await screen.findByTestId('home-daily-needs-total');
    expect(screen.getByTestId('home-reports-inbound-receipt-count-value')).toHaveTextContent('11');
    for (const mock of [api.post, api.postForm, api.put, api.patch, api.delete]) {
      expect(mock).not.toHaveBeenCalled();
    }
  });
});

describe('F220 英文本地化', () => {
  test('英文界面：标题、日期控件、今日组、表头与异常类型文案同步', async () => {
    await changeLocale('en');
    installOverviewServer();
    renderSection();
    const sec = section();
    await within(sec).findByTestId('home-reports-today-inbound');
    expect(within(sec).getByRole('heading', { name: 'Pre-warehouse report overview' }))
      .toBeInTheDocument();
    expect(within(sec).getByLabelText('Report date')).toBeInTheDocument();
    expect(within(sec).getByTestId('home-reports-date-apply')).toHaveTextContent('Apply date');
    expect(within(sec).getByTestId('home-reports-date-clear')).toHaveTextContent('Reset to today');
    expect(within(sec).getByTestId('home-reports-refresh')).toHaveTextContent('Refresh overview');
    expect(within(sec).getByTestId('home-reports-inbound-receipt-count'))
      .toHaveTextContent('Receipt records');
    expect(within(sec).getByTestId('home-reports-outbound-net-quantity-total'))
      .toHaveTextContent('Net outbound quantity');
    expect(within(sec).getByTestId('home-reports-today-signed')).toHaveTextContent("Today's signed");
    expect(within(sec).getByTestId('home-reports-stock-by-ship')).toHaveTextContent('Ship no.');
    expect(within(sec).getByTestId('home-reports-stock-by-ship'))
      .toHaveTextContent('Net outbound total');
    expect(within(sec).getByRole('heading', { name: 'Location summary' })).toBeInTheDocument();
    expect(within(sec).getByRole('heading', { name: 'Stock by ship' })).toBeInTheDocument();
    expect(within(sec).getByTestId('home-reports-locations')).toHaveTextContent('Total received');
    const byType = within(sec).getByTestId('home-reports-exceptions-by-type');
    for (const type of EXCEPTION_TYPES) {
      expect(within(byType).getByText(
        i18n.t(`shipyardPrewarehouse.home.exceptions.types.${type}`),
      )).toBeInTheDocument();
    }
  });
});

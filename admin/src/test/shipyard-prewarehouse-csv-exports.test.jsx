import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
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

const warehouseState = vi.hoisted(() => ({
  warehouseId: 1,
  warehouses: [],
  warehouse: null,
}));
vi.mock('../warehouse.jsx', () => ({
  useWarehouse: () => warehouseState,
}));

const authState = vi.hoisted(() => ({
  user: { role: 'ADMIN', allowed_pages: ['inbound', 'shipyard-outbound'] },
}));
vi.mock('../auth.jsx', () => ({
  useAuth: () => ({ user: authState.user }),
}));

import i18n from '../i18n/index.js';
import { api } from '../api.js';
import ShipyardPrewarehouseDailyNeeds from '../pages/ShipyardPrewarehouseDailyNeeds.jsx';
import ShipyardPrewarehouseOutbound from '../pages/ShipyardPrewarehouseOutbound.jsx';
import ShipyardPrewarehouseInboundExceptions from '../pages/ShipyardPrewarehouseInboundExceptions.jsx';
import ShipyardPrewarehouse from '../pages/ShipyardPrewarehouse.jsx';
import ShipyardPrewarehouseOutboundImports from '../pages/ShipyardPrewarehouseOutboundImports.jsx';

const PRE = '/shipyard/prewarehouse';
const PATHS = {
  dailyNeeds: `${PRE}/daily-needs`,
  outboundOrders: `${PRE}/outbound-orders`,
  inboundExceptions: `${PRE}/inbound-exceptions`,
  palletGroups: `${PRE}/pallet-groups`,
  outboundImports: `${PRE}/outbound-imports`,
};
const ADMIN_USER = {
  role: 'ADMIN',
  allowed_pages: ['inbound', 'shipyard-outbound'],
};

const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

let server;
let clickedLinks;
let anchorClickSpy;

function okJson(data, status = 200) {
  return Promise.resolve({
    ok: true,
    status,
    json: () => Promise.resolve(data),
  });
}

function errorJson(status) {
  return Promise.resolve({
    ok: false,
    status,
    json: () => Promise.resolve({ error: 'server-secret-text', message: 'server-secret-text' }),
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

function urlOf(path) {
  return new URL(path, 'http://localhost');
}

function queryOf(path) {
  return urlOf(path).searchParams;
}

function callsTo(pathname, predicate = () => true) {
  return api.get.mock.calls
    .filter(([path]) => urlOf(path).pathname === pathname && predicate(queryOf(path)))
    .map(([path, options]) => ({ path, options, query: queryOf(path) }));
}

function exportCalls(pathname) {
  return callsTo(pathname, (query) => query.get('limit') === '200');
}

function listCalls(pathname) {
  return callsTo(pathname, (query) => query.get('limit') !== '200');
}

function pageResponse(itemsKey, items, url, total = items.length) {
  const offset = Number(url.searchParams.get('offset') || 0);
  const limit = Number(url.searchParams.get('limit') || 200);
  return okJson({
    [itemsKey]: items.slice(offset, offset + limit),
    total,
  });
}

function readBlobText(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

async function downloadedCsv(callIndex = 0) {
  expect(URL.createObjectURL).toHaveBeenCalled();
  const blob = URL.createObjectURL.mock.calls[callIndex][0];
  const text = await readBlobText(blob);
  return text.replace(/^\uFEFF/, '');
}

function csvRows(text) {
  const normalized = text.replace(/^\uFEFF/, '');
  return normalized.endsWith('\r\n')
    ? normalized.slice(0, -2).split('\r\n')
    : normalized.split('\r\n');
}

async function waitForDownloadCount(count = 1) {
  await waitFor(() => expect(clickedLinks).toHaveLength(count));
}

function makeDailyNeed(index = 0, overrides = {}) {
  return {
    id: `need-${index}`,
    application_status: 'APPROVED',
    ship_no: `SHIP-${index}`,
    pallet_no: `PALLET-${index}`,
    applicant_name: `申请人${index}`,
    demand_window_text: '明日 08:00-10:00',
    work_order_status: '未开工',
    arrival_status: '未到',
    confirmation_status: '未确认',
    assignments: [],
    updated_at: '2026-12-28T10:00:00',
    rejection_reason: null,
    ...overrides,
  };
}

function dailyNeedCsvExpectation(t, groupCount = 3) {
  const columns = [
    'ship_no',
    'section_no',
    'pallet_no',
    'pallet_name',
    'work_order_status',
    'arrival_status',
    'applicant_name',
    'department',
    'delivery_address',
    'contact_name',
    'contact_phone',
    'demand_window_text',
  ].map((field) => t(`shipyardPrewarehouse.dailyNeeds.fields.${field}`));
  for (let index = 1; index <= groupCount; index += 1) {
    columns.push(t('shipyardPrewarehouse.dailyNeeds.assignments.groupLabel', {
      label: t('shipyardPrewarehouse.dailyNeeds.assignments.resourceLabel'),
      index,
    }));
    columns.push(t('shipyardPrewarehouse.dailyNeeds.assignments.groupLabel', {
      label: t('shipyardPrewarehouse.dailyNeeds.assignments.workerLabel'),
      index,
    }));
  }
  columns.push(
    t('shipyardPrewarehouse.dailyNeeds.fields.confirmed_by'),
    t('shipyardPrewarehouse.dailyNeeds.fields.completed_at'),
    t('shipyardPrewarehouse.dailyNeeds.fields.confirmation_status'),
    t('shipyardPrewarehouse.dailyNeeds.list.columns.status'),
    t('shipyardPrewarehouse.dailyNeeds.outbound.sectionTitle'),
    t('shipyardPrewarehouse.dailyNeeds.outbound.orderId'),
    t('shipyardPrewarehouse.dailyNeeds.list.columns.updatedAt'),
    t('shipyardPrewarehouse.dailyNeeds.list.columns.rejectionReason'),
  );
  return columns.join(',');
}

function renderDailyNeeds() {
  return render(
    <MemoryRouter>
      <ShipyardPrewarehouseDailyNeeds />
    </MemoryRouter>,
  );
}

function installDailyNeedsServer({
  listItems,
  exportItems,
  exportHandler,
  listHandler,
  filterOptions,
}) {
  server.handler = (path, options) => {
    const url = urlOf(path);
    if (url.pathname === `${PATHS.dailyNeeds}/filter-options`) {
      if (filterOptions) return okJson(filterOptions);
      const source = exportItems.length > 0 ? exportItems : listItems;
      const sorted = (values) => Array.from(new Set(
        values.map((value) => String(value ?? '').trim()).filter(Boolean),
      )).sort((a, b) => a.localeCompare(b));
      return okJson({
        warehouse_id: 1,
        application_status: ['DRAFT', 'PENDING', 'APPROVED', 'REJECTED'],
        ship_no: sorted(source.map((item) => item.ship_no)),
        pallet_no: sorted(source.map((item) => item.pallet_no)),
      });
    }
    if (url.pathname !== PATHS.dailyNeeds) return okJson({});
    if (url.searchParams.get('limit') === '200') {
      if (exportHandler) return exportHandler(url, options);
      return pageResponse('items', exportItems, url);
    }
    if (listHandler) return listHandler(url, options);
    return pageResponse('items', listItems, url, listItems.length);
  };
}

beforeEach(() => {
  server = { handler: null };
  clickedLinks = [];
  api.get.mockReset();
  api.get.mockImplementation((path, options) => {
    if (server.handler) return server.handler(path, options);
    return okJson({});
  });
  authState.user = { ...ADMIN_USER };
  warehouseState.warehouseId = 1;
  warehouseState.warehouses = [
    { warehouse_id: 1, warehouse_name: 'WH1' },
    { warehouse_id: 2, warehouse_name: 'WH2' },
  ];
  warehouseState.warehouse = null;
  URL.createObjectURL = vi.fn(() => 'blob:csv-export');
  URL.revokeObjectURL = vi.fn();
  anchorClickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click')
    .mockImplementation(function recordClick() {
      clickedLinks.push(this);
    });
});

afterEach(async () => {
  cleanup();
  anchorClickSpy.mockRestore();
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
  await i18n.changeLanguage('zh-CN');
});

function toggleDailyFilter(field, value) {
  if (!screen.queryByTestId(`daily-needs-filter-${field}-menu`)) {
    fireEvent.click(screen.getByTestId(`daily-needs-filter-${field}-button`));
  }
  fireEvent.click(screen.getByTestId(`daily-needs-filter-${field}-option-${value}`));
}

// ── Daily needs ──────────────────────────────────────────────────────────────

test('F216 日需表按已应用筛选分页拉全 205 行导出，未应用草稿不进入；CSV 列与顺序锁定，列表分页/筛选不变', async () => {
  const listItems = [makeDailyNeed(900, { ship_no: 'LIST-ROW', pallet_no: 'LIST-PALLET' })];
  const exportItems = Array.from({ length: 205 }, (_, index) => makeDailyNeed(index));
  exportItems[0] = makeDailyNeed(0, {
    application_status: 'APPROVED',
    ship_no: 'SHIP-A',
    pallet_no: 'PALLET-A',
    applicant_name: '张三',
    demand_window_text: '明日 08:00-10:00',
    outbound_order_id: '11111111-1111-4111-8111-111111111111',
    outbound_logistics_status: 'SIGNED',
    outbound_signed_at: '2026-12-28T12:00:00',
    assignments: [
      { resource_id: 'res-1', worker_id: 'w-1', resource_name: '叉车A', worker_name: '张三' },
      { resource_id: 'res-2', worker_id: 'w-2', resource_name: '叉车B', worker_name: '李四' },
      { resource_id: 'res-1', worker_id: 'w-3', resource_name: '叉车A', worker_name: '王五' },
    ],
    rejection_reason: '=HYPERLINK("x")',
  });
  installDailyNeedsServer({ listItems, exportItems });
  renderDailyNeeds();
  await screen.findByText('LIST-ROW');
  await waitFor(() => expect(screen.getByTestId('daily-needs-filter-status-button')).not.toBeDisabled());
  toggleDailyFilter('status', 'APPROVED');
  await waitFor(() => expect(listCalls(PATHS.dailyNeeds).at(-1).query.getAll('application_status')).toEqual(['APPROVED']));
  toggleDailyFilter('ship-no', 'SHIP-A');
  toggleDailyFilter('pallet-no', 'PALLET-A');
  await waitFor(() => {
    const last = listCalls(PATHS.dailyNeeds).at(-1);
    expect(last.query.getAll('application_status')).toEqual(['APPROVED']);
    expect(last.query.getAll('ship_no')).toEqual(['SHIP-A']);
    expect(last.query.getAll('pallet_no')).toEqual(['PALLET-A']);
    expect(last.query.has('q')).toBe(false);
    expect(last.query.get('offset')).toBe('0');
  });
  const listCallsBeforeExport = listCalls(PATHS.dailyNeeds).length;

  fireEvent.click(screen.getByTestId('daily-needs-export'));
  await waitForDownloadCount(1);
  await waitFor(() => {
    expect(screen.getByTestId('daily-needs-export-feedback'))
      .toHaveTextContent('已开始下载导出文件：prewarehouse-daily-needs-');
  });

  const exportRequests = exportCalls(PATHS.dailyNeeds);
  expect(exportRequests.map(({ query }) => query.get('offset'))).toEqual(['0', '200']);
  for (const { query } of exportRequests) {
    expect(query.get('warehouse_id')).toBe('1');
    expect(query.getAll('application_status')).toEqual(['APPROVED']);
    expect(query.getAll('ship_no')).toEqual(['SHIP-A']);
    expect(query.getAll('pallet_no')).toEqual(['PALLET-A']);
    expect(query.has('q')).toBe(false);
    expect(query.has('actual_storage_location')).toBe(false);
  }
  expect(listCalls(PATHS.dailyNeeds)).toHaveLength(listCallsBeforeExport);
  expect(listCalls(PATHS.dailyNeeds).at(-1).query.get('offset')).toBe('0');
  expect(screen.getByText('LIST-ROW')).toBeInTheDocument();
  expect(screen.getByTestId('daily-needs-export')).toBeEnabled();

  const rows = csvRows(await downloadedCsv());
  expect(rows[0]).toBe(dailyNeedCsvExpectation(i18n.t.bind(i18n)));
  expect(rows).toHaveLength(206);
  expect(rows[1]).toBe(
    'SHIP-A,,PALLET-A,,未开工,未到,张三,,,,,明日 08:00-10:00,'
    + '叉车A,张三,叉车B,李四,叉车A,王五,,,未确认,'
    + '已同意,已关联出库 · 已签收,11111111-1111-4111-8111-111111111111,'
    + "2026-12-28T10:00:00,\"'=HYPERLINK(\"\"x\"\")\"",
  );
  expect(rows.some((line) => line.includes('SHIP-204'))).toBe(true);
  expect(clickedLinks[0].download).toMatch(/^prewarehouse-daily-needs-\d{8}-\d{6}\.csv$/);
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).not.toContain(dailyNeedCsvExpectation(i18n.t.bind(i18n)));
});

test('F216 日需表导出中切换已应用筛选：请求继续按旧快照完成，不覆盖新筛选与列表', async () => {
  const pending = deferred();
  const listHandler = (url) => {
    const ship = url.searchParams.get('ship_no');
    if (ship === 'B') {
      return okJson({ items: [makeDailyNeed(20, { ship_no: 'LIST-B' })], total: 1 });
    }
    return okJson({ items: [makeDailyNeed(10, { ship_no: 'LIST-A' })], total: 1 });
  };
  const exportHandler = (url) => {
    if (exportCalls(PATHS.dailyNeeds).length === 1) return pending.promise;
    return pageResponse('items', [makeDailyNeed(30, { ship_no: 'EXPORT-A' })], url);
  };
  installDailyNeedsServer({
    listItems: [],
    exportItems: [],
    listHandler,
    exportHandler,
    filterOptions: {
      warehouse_id: 1,
      application_status: ['DRAFT', 'PENDING', 'APPROVED', 'REJECTED'],
      ship_no: ['A', 'B'],
      pallet_no: [],
    },
  });
  renderDailyNeeds();
  await screen.findByText('LIST-A');
  await waitFor(() => expect(screen.getByTestId('daily-needs-filter-ship-no-button')).not.toBeDisabled());

  fireEvent.click(screen.getByTestId('daily-needs-export'));
  await waitFor(() => expect(exportCalls(PATHS.dailyNeeds)).toHaveLength(1));
  expect(exportCalls(PATHS.dailyNeeds)[0].query.has('ship_no')).toBe(false);

  toggleDailyFilter('ship-no', 'B');
  await screen.findByText('LIST-B');

  await act(async () => {
    pending.resolve(okJson({ items: [makeDailyNeed(30, { ship_no: 'EXPORT-A' })], total: 1 }));
    await Promise.resolve();
  });
  await waitForDownloadCount(1);
  const rows = csvRows(await downloadedCsv());
  expect(rows[1].split(',')[0]).toBe('EXPORT-A');
  expect(listCalls(PATHS.dailyNeeds).at(-1).query.getAll('ship_no')).toEqual(['B']);
  expect(screen.getByText('LIST-B')).toBeInTheDocument();
  expect(screen.queryByText('LIST-A')).toBeNull();
  expect(screen.getByTestId('daily-needs-export-feedback')).toHaveTextContent('prewarehouse-daily-needs-');
});

test('F216 日需表导出 loading 禁用防双击；5xx 本地文案不自动重发、列表不受影响、手动重试成功', async () => {
  const listItems = [makeDailyNeed(0, { ship_no: 'LIST-ROW' })];
  const pending = deferred();
  let exportAttempt = 0;
  installDailyNeedsServer({
    listItems,
    exportItems: [makeDailyNeed(50, { ship_no: 'EXPORT-OK' })],
    exportHandler: (url) => {
      exportAttempt += 1;
      if (exportAttempt === 1) return pending.promise;
      return pageResponse('items', [makeDailyNeed(50, { ship_no: 'EXPORT-OK' })], url);
    },
  });
  renderDailyNeeds();
  await screen.findByText('LIST-ROW');
  const listCallsBefore = listCalls(PATHS.dailyNeeds).length;

  const button = screen.getByTestId('daily-needs-export');
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() => expect(button).toBeDisabled());
  expect(button).toHaveTextContent('正在导出 CSV…');
  expect(exportCalls(PATHS.dailyNeeds)).toHaveLength(1);

  await act(async () => {
    pending.resolve(okJson({ items: [makeDailyNeed(50, { ship_no: 'EXPORT-A' })], total: 1 }));
    await Promise.resolve();
  });
  await waitForDownloadCount(1);
  await waitFor(() => expect(button).toBeEnabled());

  server.handler = (path) => {
    const url = urlOf(path);
    if (url.pathname !== PATHS.dailyNeeds) return okJson({});
    if (url.searchParams.get('limit') === '200') return errorJson(500);
    return okJson({ items: listItems, total: listItems.length });
  };
  fireEvent.click(button);
  const feedback = screen.getByTestId('daily-needs-export-feedback');
  await waitFor(() => expect(feedback).toHaveTextContent('导出服务暂时不可用 → 请稍后手动重试。'));
  expect(feedback).not.toHaveTextContent('server-secret-text');
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(exportCalls(PATHS.dailyNeeds)).toHaveLength(2);
  expect(clickedLinks).toHaveLength(1);
  expect(listCalls(PATHS.dailyNeeds)).toHaveLength(listCallsBefore);
  expect(screen.getByText('LIST-ROW')).toBeInTheDocument();
  expect(button).toBeEnabled();

  server.handler = (path) => {
    const url = urlOf(path);
    if (url.pathname !== PATHS.dailyNeeds) return okJson({});
    if (url.searchParams.get('limit') === '200') {
      return pageResponse('items', [makeDailyNeed(51, { ship_no: 'EXPORT-RETRY' })], url);
    }
    return okJson({ items: listItems, total: listItems.length });
  };
  fireEvent.click(button);
  await waitForDownloadCount(2);
  const rows = csvRows(await downloadedCsv(1));
  expect(rows[1]).toContain('EXPORT-RETRY');
  expect(listCalls(PATHS.dailyNeeds)).toHaveLength(listCallsBefore);
});

test('F216 日需表导出 401/403/422/5xx/网络/页数异常均为本地文案，不下载、不回显原文、不自动重发', async () => {
  const listItems = [makeDailyNeed(0, { ship_no: 'LIST-ROW' })];
  installDailyNeedsServer({ listItems, exportItems: [makeDailyNeed(1)] });
  renderDailyNeeds();
  await screen.findByText('LIST-ROW');
  const button = screen.getByTestId('daily-needs-export');
  const feedback = () => screen.getByTestId('daily-needs-export-feedback');
  const cases = [
    [401, '登录状态已失效或当前账号无权导出 → 请重新登录后再试。'],
    [403, '当前账号无权导出该列表 → 请联系管理员。'],
    [422, '当前筛选条件无法导出 → 请检查筛选条件后重试。'],
    [500, '导出服务暂时不可用 → 请稍后手动重试。'],
  ];
  for (const [status, text] of cases) {
    server.handler = (path) => {
      const url = urlOf(path);
      if (url.pathname !== PATHS.dailyNeeds) return okJson({});
      if (url.searchParams.get('limit') === '200') return errorJson(status);
      return okJson({ items: listItems, total: listItems.length });
    };
    const before = exportCalls(PATHS.dailyNeeds).length;
    fireEvent.click(button);
    await waitFor(() => expect(feedback()).toHaveTextContent(text));
    expect(feedback()).not.toHaveTextContent('server-secret-text');
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(exportCalls(PATHS.dailyNeeds)).toHaveLength(before + 1);
    expect(clickedLinks).toHaveLength(0);
    expect(button).toBeEnabled();
  }

  server.handler = (path) => {
    const url = urlOf(path);
    if (url.pathname === PATHS.dailyNeeds && url.searchParams.get('limit') === '200') {
      return Promise.reject(new TypeError('Failed to fetch'));
    }
    return okJson({ items: listItems, total: listItems.length });
  };
  fireEvent.click(button);
  await waitFor(() => expect(feedback())
    .toHaveTextContent('网络异常，CSV 未导出 → 请检查网络后稍后手动重试。'));
  expect(clickedLinks).toHaveLength(0);

  // Page-limit protection: 500 pages × 200 rows is the cap; 100001 rows must stop.
  const bigPage = Array.from({ length: 200 }, (_, index) => makeDailyNeed(index));
  server.handler = (path) => {
    const url = urlOf(path);
    if (url.pathname === PATHS.dailyNeeds && url.searchParams.get('limit') === '200') {
      return okJson({ items: bigPage, total: 100001 });
    }
    return okJson({ items: listItems, total: listItems.length });
  };
  fireEvent.click(button);
  await waitFor(() => expect(feedback())
    .toHaveTextContent('数据条数超过单次导出上限 → 请缩小筛选范围后重试。'), { timeout: 5000 });
  expect(clickedLinks).toHaveLength(0);
  expect(button).toBeEnabled();
});

test('F216 日需表卸载/切仓中断导出并隔离迟到响应，新仓独立导出', async () => {
  const pending = deferred();
  const listItems = [makeDailyNeed(0, { ship_no: 'LIST-ROW' })];
  installDailyNeedsServer({
    listItems,
    exportHandler: (url) => {
      if (warehouseState.warehouseId === 1) return pending.promise;
      return pageResponse('items', [makeDailyNeed(1, { ship_no: 'WH2-EXPORT' })], url);
    },
  });
  const view = renderDailyNeeds();
  await screen.findByText('LIST-ROW');
  fireEvent.click(screen.getByTestId('daily-needs-export'));
  await waitFor(() => expect(exportCalls(PATHS.dailyNeeds)).toHaveLength(1));
  view.unmount();
  await act(async () => {
    pending.resolve(okJson({ items: [makeDailyNeed(2, { ship_no: 'LATE-OLD' })], total: 1 }));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(clickedLinks).toHaveLength(0);
  expect(URL.createObjectURL).not.toHaveBeenCalled();

  warehouseState.warehouseId = 2;
  renderDailyNeeds();
  await waitFor(() => expect(listCalls(PATHS.dailyNeeds).at(-1).query.get('warehouse_id')).toBe('2'));
  fireEvent.click(screen.getByTestId('daily-needs-export'));
  await waitForDownloadCount(1);
  const wh2Export = exportCalls(PATHS.dailyNeeds).at(-1);
  expect(wh2Export.query.get('warehouse_id')).toBe('2');
  const rows = csvRows(await downloadedCsv());
  expect(rows[1]).toContain('WH2-EXPORT');
  expect(rows.join('\n')).not.toContain('LATE-OLD');
});

test('F216 日需表导出权限门控、英文表头与英文本地错误', async () => {
  authState.user = { role: 'VIEWER', allowed_pages: ['inbound'] };
  installDailyNeedsServer({ listItems: [makeDailyNeed(0)], exportItems: [makeDailyNeed(0)] });
  renderDailyNeeds();
  await screen.findByTestId('daily-needs-no-access');
  expect(screen.queryByTestId('daily-needs-export')).toBeNull();
  expect(api.get).not.toHaveBeenCalled();

  cleanup();
  api.get.mockClear();
  authState.user = { ...ADMIN_USER };
  await i18n.changeLanguage('en');
  const exportItems = [makeDailyNeed(0, {
    ship_no: 'SHIP-EN',
    assignments: [{ resource_id: 'r', worker_id: 'w', resource_name: 'Forklift A', worker_name: 'Ann' }],
  })];
  installDailyNeedsServer({
    listItems: [makeDailyNeed(0, { ship_no: 'LIST-EN' })],
    exportItems,
  });
  renderDailyNeeds();
  await screen.findByText('LIST-EN');
  expect(screen.getByTestId('daily-needs-export')).toHaveTextContent('Export CSV');
  fireEvent.click(screen.getByTestId('daily-needs-export'));
  await waitForDownloadCount(1);
  const rows = csvRows(await downloadedCsv());
  expect(rows[0]).toBe(dailyNeedCsvExpectation(i18n.t.bind(i18n)));
  expect(rows[0]).toBe(
    'Project no.,Section no.,Pallet no.,Pallet name,Work order status,Site status,Applicant,'
    + 'Department,Delivery address,Contact,Phone,Requested time,'
    + 'Delivery resource 1,Delivery worker 1,Delivery resource 2,Delivery worker 2,'
    + 'Delivery resource 3,Delivery worker 3,Confirmed by,Completed at,Confirmation status,'
    + 'Application status,Outbound link,Linked outbound order,Updated at,Rejection reason',
  );
  expect(rows[1]).toContain('SHIP-EN');
  expect(rows[1]).toContain('Forklift A,Ann');
  await waitFor(() => expect(screen.getByTestId('daily-needs-export-feedback'))
    .toHaveTextContent('Download started: prewarehouse-daily-needs-'));

  server.handler = (path) => {
    const url = urlOf(path);
    if (url.pathname === PATHS.dailyNeeds && url.searchParams.get('limit') === '200') {
      return errorJson(500);
    }
    return okJson({ items: [makeDailyNeed(0, { ship_no: 'LIST-EN' })], total: 1 });
  };
  fireEvent.click(screen.getByTestId('daily-needs-export'));
  await waitFor(() => expect(screen.getByTestId('daily-needs-export-feedback'))
    .toHaveTextContent('The export service is temporarily unavailable → retry manually later.'));
});

// ── Outbound orders ──────────────────────────────────────────────────────────

function makeOrder(index = 0, overrides = {}) {
  return {
    order_id: `order-${index}`,
    origin_type: 'PICKUP',
    daily_need_count: 0,
    source_document_no: `SRC-${index}`,
    status: 'PENDING',
    withdrawn: false,
    loading_status: 'NOT_LOADED',
    logistics_status: 'NOT_LOADED',
    requested_quantity_total: '4.0000',
    fulfilled_quantity_total: '0.0000',
    remaining_quantity_total: '4.0000',
    created_by: 'manager1',
    created_at: '2026-12-27T08:00:00',
    ...overrides,
  };
}

function outboundOrderCsvHeader(t) {
  return [
    t('shipyardPrewarehouse.outbound.list.columns.orderId'),
    t('shipyardPrewarehouse.outbound.list.columns.origin'),
    t('shipyardPrewarehouse.csvExport.columns.relatedDailyNeeds'),
    t('shipyardPrewarehouse.outbound.list.columns.sourceDocumentNo'),
    t('shipyardPrewarehouse.outbound.list.columns.status'),
    t('shipyardPrewarehouse.csvExport.columns.withdrawn'),
    t('shipyardPrewarehouse.outbound.list.columns.loadingStatus'),
    t('shipyardPrewarehouse.outbound.list.columns.logisticsStatus'),
    t('shipyardPrewarehouse.outbound.list.columns.requestedTotal'),
    t('shipyardPrewarehouse.outbound.list.columns.fulfilledTotal'),
    t('shipyardPrewarehouse.outbound.list.columns.remainingTotal'),
    t('shipyardPrewarehouse.csvExport.columns.createdBy'),
    t('shipyardPrewarehouse.csvExport.columns.createdAt'),
  ].join(',');
}

function renderOutboundOrders() {
  return render(
    <MemoryRouter>
      <ShipyardPrewarehouseOutbound />
    </MemoryRouter>,
  );
}

function installOutboundOrdersServer({
  listItems,
  exportItems,
  exportHandler,
  listHandler,
}) {
  server.handler = (path, options) => {
    const url = urlOf(path);
    if (url.pathname !== PATHS.outboundOrders) return okJson({});
    if (url.searchParams.get('limit') === '200') {
      if (exportHandler) return exportHandler(url, options);
      return pageResponse('orders', exportItems, url);
    }
    if (listHandler) return listHandler(url, options);
    return pageResponse('orders', listItems, url, listItems.length);
  };
}

function outboundOrderFixture(index = 0, overrides = {}) {
  return makeOrder(index, overrides);
}

test('F216 出库单列表按状态/来源筛选分页拉全 205 行导出，CSV 关键列与顺序锁定，列表分页不变', async () => {
  const listItems = [makeOrder(900, { source_document_no: 'SRC-LIST' })];
  const exportItems = Array.from({ length: 205 }, (_, index) => makeOrder(index));
  exportItems[0] = outboundOrderFixture(0, {
    order_id: 'order-1',
    origin_type: 'DAILY_DELIVERY',
    daily_need_count: 3,
    source_document_no: 'SRC-A',
    status: 'PARTIAL',
    withdrawn: true,
    loading_status: 'LOADED',
    logistics_status: 'SHIPPED',
    requested_quantity_total: '18.0000',
    fulfilled_quantity_total: '8.0000',
    remaining_quantity_total: '10.0000',
    created_by: 'manager1',
    created_at: '2026-12-27T10:00:00',
  });
  exportItems[1] = makeOrder(2, {
    source_document_no: 'SRC-B',
    logistics_status: null,
  });
  installOutboundOrdersServer({ listItems, exportItems });
  renderOutboundOrders();
  await screen.findByText('SRC-LIST');

  fireEvent.change(document.getElementById('prewarehouse-outbound-status-filter'), {
    target: { value: 'PARTIAL' },
  });
  fireEvent.change(document.getElementById('prewarehouse-outbound-origin-filter'), {
    target: { value: 'DAILY_DELIVERY' },
  });
  await waitFor(() => {
    const last = listCalls(PATHS.outboundOrders).at(-1);
    expect(last.query.get('status')).toBe('PARTIAL');
    expect(last.query.get('origin_type')).toBe('DAILY_DELIVERY');
    expect(last.query.get('offset')).toBe('0');
  });
  const listCallsBefore = listCalls(PATHS.outboundOrders).length;

  fireEvent.click(screen.getByTestId('prewarehouse-outbound-export'));
  await waitForDownloadCount(1);
  await waitFor(() => expect(screen.getByTestId('prewarehouse-outbound-export-feedback'))
    .toHaveTextContent('已开始下载导出文件：prewarehouse-outbound-orders-'));
  const exportRequests = exportCalls(PATHS.outboundOrders);
  expect(exportRequests.map(({ query }) => query.get('offset'))).toEqual(['0', '200']);
  for (const { query } of exportRequests) {
    expect(query.get('warehouse_id')).toBe('1');
    expect(query.get('status')).toBe('PARTIAL');
    expect(query.get('origin_type')).toBe('DAILY_DELIVERY');
    expect(query.has('limit')).toBe(true);
  }
  expect(listCalls(PATHS.outboundOrders)).toHaveLength(listCallsBefore);
  expect(screen.getByText('SRC-LIST')).toBeInTheDocument();

  const rows = csvRows(await downloadedCsv());
  expect(rows[0]).toBe(outboundOrderCsvHeader(i18n.t.bind(i18n)));
  expect(rows[0]).toBe(
    '出库单号,来源,关联日需数,来源单据号,出库状态,撤回标识,装车状态,总物流状态,'
    + '需求合计,已出合计,剩余合计,创建人,创建时间',
  );
  expect(rows).toHaveLength(206);
  expect(rows[1]).toBe(
    'order-1,日需送货,3,SRC-A,部分出库,已撤回入库,已装车,已发运,18.0000,8.0000,'
    + '10.0000,manager1,2026-12-27T10:00:00',
  );
  expect(rows[2]).toBe(
    'order-2,提货单,,SRC-B,待出库,,未装车,,4.0000,0.0000,4.0000,manager1,2026-12-27T08:00:00',
  );
  expect(rows.some((line) => line.startsWith('order-204,'))).toBe(true);
  expect(clickedLinks[0].download).toMatch(/^prewarehouse-outbound-orders-\d{8}-\d{6}\.csv$/);
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
});

test('F216 出库单导出 loading/防双击、筛选切换不改变进行中的导出快照；5xx 本地文案、列表不受影响、手动重试成功', async () => {
  const pending = deferred();
  const listItems = [makeOrder(900, { source_document_no: 'SRC-LIST' })];
  let exportAttempt = 0;
  installOutboundOrdersServer({
    listItems,
    exportHandler: (url) => {
      exportAttempt += 1;
      if (exportAttempt === 1) return pending.promise;
      return pageResponse('orders', [makeOrder(70, { source_document_no: 'SRC-EXPORT-OK' })], url);
    },
  });
  renderOutboundOrders();
  await screen.findByText('SRC-LIST');
  fireEvent.change(document.getElementById('prewarehouse-outbound-status-filter'), {
    target: { value: 'PARTIAL' },
  });
  fireEvent.change(document.getElementById('prewarehouse-outbound-origin-filter'), {
    target: { value: 'DAILY_DELIVERY' },
  });
  await waitFor(() => expect(listCalls(PATHS.outboundOrders).at(-1).query.get('status')).toBe('PARTIAL'));
  const listCallsBefore = listCalls(PATHS.outboundOrders).length;

  const button = screen.getByTestId('prewarehouse-outbound-export');
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() => expect(button).toBeDisabled());
  expect(button).toHaveTextContent('正在导出 CSV…');
  expect(exportCalls(PATHS.outboundOrders)).toHaveLength(1);

  // Changing the applied filters while the export is in flight must not alter
  // the export snapshot or cancel its request.
  fireEvent.change(document.getElementById('prewarehouse-outbound-status-filter'), {
    target: { value: 'COMPLETED' },
  });
  await waitFor(() => expect(listCalls(PATHS.outboundOrders).at(-1).query.get('status')).toBe('COMPLETED'));
  await act(async () => {
    pending.resolve(okJson({
      orders: [makeOrder(60, { source_document_no: 'SRC-SNAPSHOT' })],
      total: 1,
    }));
    await Promise.resolve();
  });
  await waitForDownloadCount(1);
  expect(exportCalls(PATHS.outboundOrders)[0].query.get('status')).toBe('PARTIAL');
  expect(exportCalls(PATHS.outboundOrders)[0].query.get('origin_type')).toBe('DAILY_DELIVERY');
  const snapshotRows = csvRows(await downloadedCsv());
  expect(snapshotRows[1]).toContain('SRC-SNAPSHOT');
  expect(listCalls(PATHS.outboundOrders).at(-1).query.get('status')).toBe('COMPLETED');
  expect(screen.getByText('SRC-LIST')).toBeInTheDocument();
  await waitFor(() => expect(button).toBeEnabled());

  server.handler = (path) => {
    const url = urlOf(path);
    if (url.pathname !== PATHS.outboundOrders) return okJson({});
    if (url.searchParams.get('limit') === '200') return errorJson(500);
    return okJson({ orders: listItems, total: listItems.length });
  };
  fireEvent.click(button);
  await waitFor(() => expect(screen.getByTestId('prewarehouse-outbound-export-feedback'))
    .toHaveTextContent('导出服务暂时不可用 → 请稍后手动重试。'));
  expect(screen.getByTestId('prewarehouse-outbound-export-feedback'))
    .not.toHaveTextContent('server-secret-text');
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(exportCalls(PATHS.outboundOrders)).toHaveLength(2);
  expect(clickedLinks).toHaveLength(1);
  expect(listCalls(PATHS.outboundOrders)).toHaveLength(listCallsBefore + 1);
  expect(screen.getByText('SRC-LIST')).toBeInTheDocument();

  server.handler = (path) => {
    const url = urlOf(path);
    if (url.pathname !== PATHS.outboundOrders) return okJson({});
    if (url.searchParams.get('limit') === '200') {
      return pageResponse('orders', [makeOrder(71, { source_document_no: 'SRC-RETRY' })], url);
    }
    return okJson({ orders: listItems, total: listItems.length });
  };
  fireEvent.click(button);
  await waitForDownloadCount(2);
  expect(csvRows(await downloadedCsv(1))[1]).toContain('SRC-RETRY');
});

test('F216 出库单列表切仓/卸载中断导出并隔离迟到响应，新仓独立导出', async () => {
  const pending = deferred();
  const listItems = [makeOrder(900, { source_document_no: 'SRC-LIST' })];
  installOutboundOrdersServer({
    listItems,
    exportHandler: (url) => {
      if (warehouseState.warehouseId === 1) return pending.promise;
      return pageResponse('orders', [makeOrder(80, { source_document_no: 'SRC-WH2' })], url);
    },
  });
  const view = renderOutboundOrders();
  await screen.findByText('SRC-LIST');
  fireEvent.click(screen.getByTestId('prewarehouse-outbound-export'));
  await waitFor(() => expect(exportCalls(PATHS.outboundOrders)).toHaveLength(1));

  warehouseState.warehouseId = 2;
  view.rerender(
    <MemoryRouter>
      <ShipyardPrewarehouseOutbound />
    </MemoryRouter>,
  );
  await waitFor(() => expect(listCalls(PATHS.outboundOrders).at(-1).query.get('warehouse_id')).toBe('2'));
  await act(async () => {
    pending.resolve(okJson({
      orders: [makeOrder(81, { source_document_no: 'SRC-LATE-OLD' })],
      total: 1,
    }));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(clickedLinks).toHaveLength(0);
  expect(URL.createObjectURL).not.toHaveBeenCalled();

  fireEvent.click(screen.getByTestId('prewarehouse-outbound-export'));
  await waitForDownloadCount(1);
  expect(exportCalls(PATHS.outboundOrders).at(-1).query.get('warehouse_id')).toBe('2');
  const rows = csvRows(await downloadedCsv());
  expect(rows[1]).toContain('SRC-WH2');
  expect(rows.join('\n')).not.toContain('SRC-LATE-OLD');
});

test('F216 出库单列表导出权限门控、英文表头与英文本地错误', async () => {
  authState.user = { role: 'VIEWER', allowed_pages: ['inbound'] };
  installOutboundOrdersServer({
    listItems: [makeOrder(0, { source_document_no: 'SRC-LIST' })],
    exportItems: [makeOrder(0)],
  });
  renderOutboundOrders();
  await screen.findByText('SRC-LIST');
  expect(screen.queryByTestId('prewarehouse-outbound-export')).toBeNull();

  cleanup();
  api.get.mockClear();
  authState.user = { ...ADMIN_USER };
  await i18n.changeLanguage('en');
  const exportItems = [makeOrder(0, {
    order_id: 'order-en',
    origin_type: 'DAILY_DELIVERY',
    daily_need_count: 2,
    source_document_no: 'SRC-EN',
    status: 'COMPLETED',
    withdrawn: true,
    loading_status: 'LOADED',
    logistics_status: 'SIGNED',
  })];
  installOutboundOrdersServer({
    listItems: [makeOrder(0, { source_document_no: 'SRC-LIST' })],
    exportItems,
  });
  renderOutboundOrders();
  await screen.findByText('SRC-LIST');
  expect(screen.getByTestId('prewarehouse-outbound-export')).toHaveTextContent('Export CSV');
  fireEvent.click(screen.getByTestId('prewarehouse-outbound-export'));
  await waitForDownloadCount(1);
  const rows = csvRows(await downloadedCsv());
  expect(rows[0]).toBe(outboundOrderCsvHeader(i18n.t.bind(i18n)));
  expect(rows[0]).toBe(
    'Outbound order no.,Origin,Linked daily needs,Source document no.,Outbound status,'
    + 'Withdrawal,Loading status,Overall logistics status,Requested total,Outbound total,'
    + 'Remaining total,Created by,Created at',
  );
  expect(rows[1]).toContain(
    'order-en,Daily delivery,2,SRC-EN,Outbound complete,Withdrawn to stock,Loaded,Signed',
  );

  server.handler = (path) => {
    const url = urlOf(path);
    if (url.pathname === PATHS.outboundOrders && url.searchParams.get('limit') === '200') {
      return errorJson(403);
    }
    return okJson({ orders: [makeOrder(0, { source_document_no: 'SRC-LIST' })], total: 1 });
  };
  fireEvent.click(screen.getByTestId('prewarehouse-outbound-export'));
  await waitFor(() => expect(screen.getByTestId('prewarehouse-outbound-export-feedback'))
    .toHaveTextContent('This account cannot export this list → contact an administrator.'));
});

const EXPORT_ERROR_CASES = [
  [401, '登录状态已失效或当前账号无权导出 → 请重新登录后再试。'],
  [403, '当前账号无权导出该列表 → 请联系管理员。'],
  [422, '当前筛选条件无法导出 → 请检查筛选条件后重试。'],
  [500, '导出服务暂时不可用 → 请稍后手动重试。'],
];

// ── Inbound exceptions ───────────────────────────────────────────────────────

function makeException(index = 0, overrides = {}) {
  return {
    exception_id: `exception-${index}`,
    delivery_note_no: `DN-${index}`,
    type: 'NOT_ARRIVED',
    status: 'OPEN',
    target_kind: 'PALLET',
    ship_no: 'H-188',
    pallet_no: `P-${index}`,
    drawing_no: null,
    item_name: '物资甲',
    material_spec: '规格甲',
    expected_quantity: '10.0000',
    actual_quantity: '0.0000',
    difference_quantity: '-10.0000',
    resolution: null,
    generated_at: '2026-12-28T09:00:00',
    resolved_by: null,
    resolved_at: null,
    note: null,
    ...overrides,
  };
}

function inboundExceptionCsvHeader(t) {
  return [
    t('shipyardPrewarehouse.inboundExceptions.list.columns.deliveryNote'),
    t('shipyardPrewarehouse.inboundExceptions.list.columns.type'),
    t('shipyardPrewarehouse.inboundExceptions.detail.fields.targetKind'),
    t('shipyardPrewarehouse.inboundExceptions.detail.fields.objectKey'),
    t('shipyardPrewarehouse.inboundExceptions.detail.fields.shipNo'),
    t('shipyardPrewarehouse.inboundExceptions.detail.fields.itemName'),
    t('shipyardPrewarehouse.inboundExceptions.detail.fields.materialSpec'),
    t('shipyardPrewarehouse.inboundExceptions.list.columns.expected'),
    t('shipyardPrewarehouse.inboundExceptions.list.columns.actual'),
    t('shipyardPrewarehouse.inboundExceptions.list.columns.difference'),
    t('shipyardPrewarehouse.inboundExceptions.list.columns.status'),
    t('shipyardPrewarehouse.inboundExceptions.list.columns.generatedAt'),
    t('shipyardPrewarehouse.inboundExceptions.list.columns.resolution'),
    t('shipyardPrewarehouse.inboundExceptions.detail.fields.resolvedBy'),
    t('shipyardPrewarehouse.inboundExceptions.detail.fields.resolvedAt'),
    t('shipyardPrewarehouse.inboundExceptions.detail.fields.note'),
  ].join(',');
}

function renderInboundExceptions() {
  return render(
    <MemoryRouter>
      <ShipyardPrewarehouseInboundExceptions />
    </MemoryRouter>,
  );
}

function installInboundExceptionsServer({
  listItems,
  exportItems,
  exportHandler,
  listHandler,
}) {
  server.handler = (path, options) => {
    const url = urlOf(path);
    if (url.pathname !== PATHS.inboundExceptions) return okJson({});
    if (url.searchParams.get('limit') === '200') {
      if (exportHandler) return exportHandler(url, options);
      return pageResponse('items', exportItems, url);
    }
    if (listHandler) return listHandler(url, options);
    return pageResponse('items', listItems, url, listItems.length);
  };
}

test('F216 入库异常列表按状态/类型/送货单筛选分页拉全 205 行导出，未应用送货单草稿不进入；CSV 关键列/顺序与处理信息', async () => {
  const listItems = [makeException(900, { delivery_note_no: 'DN-LIST' })];
  const exportItems = Array.from({ length: 205 }, (_, index) => makeException(index));
  exportItems[0] = makeException(0, {
    delivery_note_no: 'DN-A',
    type: 'SHORT',
    status: 'PROCESSED',
    target_kind: 'DRAWING',
    ship_no: 'H-A',
    drawing_no: 'D-A',
    item_name: '物资A',
    material_spec: '规格A',
    expected_quantity: '10.0000',
    actual_quantity: '3.0000',
    difference_quantity: '-7.0000',
    resolution: 'ACCEPT_SHORT',
    generated_at: '2026-12-28T09:00:00',
    resolved_by: 'receiver1',
    resolved_at: '2026-12-28T10:00:00',
    note: '备注,含逗号',
  });
  exportItems[1] = makeException(2, {
    target_kind: 'MANUAL',
    item_name: '手工物资',
    drawing_no: null,
  });
  installInboundExceptionsServer({ listItems, exportItems });
  renderInboundExceptions();
  await screen.findByText('DN-LIST');

  fireEvent.change(document.getElementById('inbound-exceptions-type-filter'), {
    target: { value: 'SHORT' },
  });
  const deliveryInput = document.getElementById('inbound-exceptions-delivery-filter');
  fireEvent.change(deliveryInput, { target: { value: '  DN-A  ' } });
  fireEvent.submit(deliveryInput.closest('form'));
  await waitFor(() => {
    const last = listCalls(PATHS.inboundExceptions).at(-1);
    expect(last.query.get('status')).toBe('OPEN');
    expect(last.query.get('type')).toBe('SHORT');
    expect(last.query.get('delivery_note_no')).toBe('DN-A');
    expect(last.query.get('offset')).toBe('0');
  });
  const listCallsBefore = listCalls(PATHS.inboundExceptions).length;

  // Draft only: not submitted, must not enter the export.
  fireEvent.change(deliveryInput, { target: { value: 'DRAFT-NOT-APPLIED' } });

  fireEvent.click(screen.getByTestId('inbound-exceptions-export'));
  await waitForDownloadCount(1);
  await waitFor(() => expect(screen.getByTestId('inbound-exceptions-export-feedback'))
    .toHaveTextContent('已开始下载导出文件：prewarehouse-inbound-exceptions-'));
  const exportRequests = exportCalls(PATHS.inboundExceptions);
  expect(exportRequests.map(({ query }) => query.get('offset'))).toEqual(['0', '200']);
  for (const { query } of exportRequests) {
    expect(query.get('warehouse_id')).toBe('1');
    expect(query.get('status')).toBe('OPEN');
    expect(query.get('type')).toBe('SHORT');
    expect(query.get('delivery_note_no')).toBe('DN-A');
  }
  expect(listCalls(PATHS.inboundExceptions)).toHaveLength(listCallsBefore);
  expect(screen.getByText('DN-LIST')).toBeInTheDocument();

  const rows = csvRows(await downloadedCsv());
  expect(rows[0]).toBe(inboundExceptionCsvHeader(i18n.t.bind(i18n)));
  expect(rows[0]).toBe(
    '送货单号,异常类型,对象类型,对象标识,船号 / 工程号,物资名称,物资规格,预期数量,'
    + '实收数量,差额,状态,生成时间,处理结果,处理人,处理时间,处理备注',
  );
  expect(rows).toHaveLength(206);
  expect(rows[1]).toBe(
    'DN-A,少收,图号,D-A,H-A,物资A,规格A,10.0000,3.0000,-7.0000,已处理,'
    + '2026-12-28T09:00:00,按实收确认,receiver1,2026-12-28T10:00:00,"备注,含逗号"',
  );
  expect(rows[2]).toBe(
    'DN-2,该到未到,手工物资,手工物资,H-188,手工物资,规格甲,10.0000,0.0000,'
    + '-10.0000,待处理,2026-12-28T09:00:00,,,,',
  );
  expect(rows.some((line) => line.startsWith('DN-204,'))).toBe(true);
  expect(clickedLinks[0].download).toMatch(/^prewarehouse-inbound-exceptions-\d{8}-\d{6}\.csv$/);
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
});

test('F216 入库异常导出 loading/防双击；5xx 本地文案不自动重发、列表不受影响、手动重试成功', async () => {
  const listItems = [makeException(900, { delivery_note_no: 'DN-LIST' })];
  const pending = deferred();
  let exportAttempt = 0;
  installInboundExceptionsServer({
    listItems,
    exportHandler: (url) => {
      exportAttempt += 1;
      if (exportAttempt === 1) return pending.promise;
      return pageResponse('items', [makeException(70)], url);
    },
  });
  renderInboundExceptions();
  await screen.findByText('DN-LIST');
  const listCallsBefore = listCalls(PATHS.inboundExceptions).length;
  const button = screen.getByTestId('inbound-exceptions-export');
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() => expect(button).toBeDisabled());
  expect(button).toHaveTextContent('正在导出 CSV…');
  expect(exportCalls(PATHS.inboundExceptions)).toHaveLength(1);
  await act(async () => {
    pending.resolve(okJson({ items: [makeException(60, { delivery_note_no: 'DN-EXPORT' })], total: 1 }));
    await Promise.resolve();
  });
  await waitForDownloadCount(1);
  await waitFor(() => expect(button).toBeEnabled());

  server.handler = (path) => {
    const url = urlOf(path);
    if (url.pathname !== PATHS.inboundExceptions) return okJson({});
    if (url.searchParams.get('limit') === '200') return errorJson(500);
    return okJson({ items: listItems, total: listItems.length });
  };
  fireEvent.click(button);
  await waitFor(() => expect(screen.getByTestId('inbound-exceptions-export-feedback'))
    .toHaveTextContent('导出服务暂时不可用 → 请稍后手动重试。'));
  expect(screen.getByTestId('inbound-exceptions-export-feedback'))
    .not.toHaveTextContent('server-secret-text');
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(exportCalls(PATHS.inboundExceptions)).toHaveLength(2);
  expect(clickedLinks).toHaveLength(1);
  expect(listCalls(PATHS.inboundExceptions)).toHaveLength(listCallsBefore);
  expect(screen.getByText('DN-LIST')).toBeInTheDocument();
  expect(button).toBeEnabled();

  server.handler = (path) => {
    const url = urlOf(path);
    if (url.pathname !== PATHS.inboundExceptions) return okJson({});
    if (url.searchParams.get('limit') === '200') {
      return pageResponse('items', [makeException(71, { delivery_note_no: 'DN-RETRY' })], url);
    }
    return okJson({ items: listItems, total: listItems.length });
  };
  fireEvent.click(button);
  await waitForDownloadCount(2);
  expect(csvRows(await downloadedCsv(1))[1]).toContain('DN-RETRY');
});

test('F216 入库异常导出 401/403/422/5xx/网络均为本地文案、不下载、不自动重发', async () => {
  const listItems = [makeException(900, { delivery_note_no: 'DN-LIST' })];
  installInboundExceptionsServer({
    listItems,
    exportItems: [makeException(0)],
  });
  renderInboundExceptions();
  await screen.findByText('DN-LIST');
  const button = screen.getByTestId('inbound-exceptions-export');
  const feedback = () => screen.getByTestId('inbound-exceptions-export-feedback');
  for (const [status, text] of EXPORT_ERROR_CASES) {
    server.handler = (path) => {
      const url = urlOf(path);
      if (url.pathname !== PATHS.inboundExceptions) return okJson({});
      if (url.searchParams.get('limit') === '200') return errorJson(status);
      return okJson({ items: listItems, total: listItems.length });
    };
    const before = exportCalls(PATHS.inboundExceptions).length;
    fireEvent.click(button);
    await waitFor(() => expect(feedback()).toHaveTextContent(text));
    expect(feedback()).not.toHaveTextContent('server-secret-text');
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(exportCalls(PATHS.inboundExceptions)).toHaveLength(before + 1);
    expect(clickedLinks).toHaveLength(0);
    expect(button).toBeEnabled();
  }
  server.handler = (path) => {
    const url = urlOf(path);
    if (url.pathname === PATHS.inboundExceptions && url.searchParams.get('limit') === '200') {
      return Promise.reject(new TypeError('Failed to fetch'));
    }
    return okJson({ items: listItems, total: listItems.length });
  };
  fireEvent.click(button);
  await waitFor(() => expect(feedback())
    .toHaveTextContent('网络异常，CSV 未导出 → 请检查网络后稍后手动重试。'));
  expect(clickedLinks).toHaveLength(0);
});

test('F216 入库异常列表卸载/切仓中断导出并隔离迟到响应，新仓独立导出', async () => {
  const pending = deferred();
  const listItems = [makeException(900, { delivery_note_no: 'DN-LIST' })];
  installInboundExceptionsServer({
    listItems,
    exportHandler: (url) => {
      if (warehouseState.warehouseId === 1) return pending.promise;
      return pageResponse('items', [makeException(80, { delivery_note_no: 'DN-WH2' })], url);
    },
  });
  const view = renderInboundExceptions();
  await screen.findByText('DN-LIST');
  fireEvent.click(screen.getByTestId('inbound-exceptions-export'));
  await waitFor(() => expect(exportCalls(PATHS.inboundExceptions)).toHaveLength(1));
  view.unmount();
  await act(async () => {
    pending.resolve(okJson({ items: [makeException(81, { delivery_note_no: 'DN-LATE-OLD' })], total: 1 }));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(clickedLinks).toHaveLength(0);
  expect(URL.createObjectURL).not.toHaveBeenCalled();

  warehouseState.warehouseId = 2;
  renderInboundExceptions();
  await waitFor(() => expect(listCalls(PATHS.inboundExceptions).at(-1).query.get('warehouse_id')).toBe('2'));
  fireEvent.click(screen.getByTestId('inbound-exceptions-export'));
  await waitForDownloadCount(1);
  expect(exportCalls(PATHS.inboundExceptions).at(-1).query.get('warehouse_id')).toBe('2');
  const rows = csvRows(await downloadedCsv());
  expect(rows[1]).toContain('DN-WH2');
  expect(rows.join('\n')).not.toContain('DN-LATE-OLD');
});

test('F216 入库异常列表导出权限门控、英文表头与英文本地错误', async () => {
  authState.user = { role: 'VIEWER', allowed_pages: ['shipyard-outbound'] };
  installInboundExceptionsServer({
    listItems: [makeException(900, { delivery_note_no: 'DN-LIST' })],
    exportItems: [makeException(0)],
  });
  renderInboundExceptions();
  await screen.findByText(/没有.*权限|无权/);
  expect(screen.queryByTestId('inbound-exceptions-export')).toBeNull();
  expect(api.get).not.toHaveBeenCalled();

  cleanup();
  api.get.mockClear();
  authState.user = { ...ADMIN_USER };
  await i18n.changeLanguage('en');
  const exportItems = [makeException(0, {
    delivery_note_no: 'DN-EN',
    type: 'SHORT',
    status: 'PROCESSED',
    target_kind: 'DRAWING',
    ship_no: 'H-EN',
    drawing_no: 'D-EN',
    item_name: 'Item EN',
    material_spec: 'Spec EN',
    expected_quantity: '10.0000',
    actual_quantity: '3.0000',
    difference_quantity: '-7.0000',
    resolution: 'ACCEPT_SHORT',
    resolved_by: 'receiver-en',
    resolved_at: '2026-12-28T10:00:00',
    note: 'note-en',
  })];
  installInboundExceptionsServer({
    listItems: [makeException(900, { delivery_note_no: 'DN-LIST' })],
    exportItems,
  });
  renderInboundExceptions();
  await screen.findByText('DN-LIST');
  expect(screen.getByTestId('inbound-exceptions-export')).toHaveTextContent('Export CSV');
  fireEvent.click(screen.getByTestId('inbound-exceptions-export'));
  await waitForDownloadCount(1);
  const rows = csvRows(await downloadedCsv());
  expect(rows[0]).toBe(inboundExceptionCsvHeader(i18n.t.bind(i18n)));
  expect(rows[0]).toBe(
    'Delivery note no.,Exception type,Object type,Object identity,Ship / project no.,'
    + 'Item name,Material specification,Expected,Actually received,Difference,Status,'
    + 'Generated at,Resolution,Resolved by,Resolved at,Resolution note',
  );
  expect(rows[1]).toContain(
    'DN-EN,Short received,Drawing,D-EN,H-EN,Item EN,Spec EN,10.0000,3.0000,-7.0000,Processed',
  );
  expect(rows[1]).toContain('Accept received quantity,receiver-en,2026-12-28T10:00:00,note-en');

  server.handler = (path) => {
    const url = urlOf(path);
    if (url.pathname === PATHS.inboundExceptions && url.searchParams.get('limit') === '200') {
      return errorJson(422);
    }
    return okJson({ items: [makeException(900, { delivery_note_no: 'DN-LIST' })], total: 1 });
  };
  fireEvent.click(screen.getByTestId('inbound-exceptions-export'));
  await waitFor(() => expect(screen.getByTestId('inbound-exceptions-export-feedback'))
    .toHaveTextContent('The current filters cannot be exported → adjust the filters and retry.'));
});

// ── Inbound page list (pallet groups on ShipyardPrewarehouse.jsx) ────────────

function makePalletGroup(index = 0, overrides = {}) {
  return {
    group_id: `group-${index}`,
    ship_no: `H-${index}`,
    pallet_no: `P-${index}`,
    item_count: 2,
    listed_quantity_total: '10.0000',
    actual_quantity_total: '8.0000',
    actual_storage_location: 'A-01',
    ...overrides,
  };
}

function palletGroupsCsvHeader(t) {
  return [
    t('shipyardPrewarehouse.list.columns.shipNo'),
    t('shipyardPrewarehouse.list.columns.palletNo'),
    t('shipyardPrewarehouse.list.columns.actualLocation'),
    t('shipyardPrewarehouse.list.columns.itemCount'),
    t('shipyardPrewarehouse.csvExport.columns.listedQuantity'),
    t('shipyardPrewarehouse.csvExport.columns.actualQuantity'),
  ].join(',');
}

function renderPalletGroups(initialEntry = '/shipyard-prewarehouse') {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <ShipyardPrewarehouse />
    </MemoryRouter>,
  );
}

function installPalletGroupsServer({
  listItems,
  exportItems,
  exportHandler,
  listHandler,
}) {
  server.handler = (path, options) => {
    const url = urlOf(path);
    if (url.pathname !== PATHS.palletGroups) return okJson({});
    if (url.searchParams.get('limit') === '200') {
      if (exportHandler) return exportHandler(url, options);
      return pageResponse('pallet_groups', exportItems, url);
    }
    if (listHandler) return listHandler(url, options);
    return pageResponse('pallet_groups', listItems, url, listItems.length);
  };
}

test('F216 前置仓到货列表按实际库位筛选分页拉全 205 行导出，未应用草稿不进入；CSV 列/顺序锁定，URL 与列表不变', async () => {
  const listItems = [makePalletGroup(900, { ship_no: 'H-LIST', pallet_no: 'P-LIST' })];
  const exportItems = Array.from({ length: 205 }, (_, index) => makePalletGroup(index));
  exportItems[0] = makePalletGroup(0, {
    ship_no: 'H-A',
    pallet_no: 'P-A',
    actual_storage_location: 'A-01 / RACK-1',
    item_count: 3,
    listed_quantity_total: '10.0000',
    actual_quantity_total: '8.5000',
  });
  exportItems[1] = makePalletGroup(2, {
    actual_storage_location: null,
    actual_quantity_total: null,
  });
  installPalletGroupsServer({ listItems, exportItems });
  renderPalletGroups();
  await screen.findByText('P-LIST');

  const input = screen.getByLabelText('实际库位');
  fireEvent.change(input, { target: { value: '  A-01 / RACK-1  ' } });
  fireEvent.submit(input.closest('form'));
  await waitFor(() => {
    const last = listCalls(PATHS.palletGroups).at(-1);
    expect(last.query.get('warehouse_id')).toBe('1');
    expect(last.query.get('actual_storage_location')).toBe('A-01 / RACK-1');
    expect(last.query.get('offset')).toBe('0');
  });
  const listCallsBefore = listCalls(PATHS.palletGroups).length;
  expect(input).toHaveValue('A-01 / RACK-1');

  // Draft only: not submitted, must not enter the export.
  fireEvent.change(input, { target: { value: 'DRAFT-NOT-APPLIED' } });

  fireEvent.click(screen.getByTestId('prewarehouse-pallet-groups-export'));
  await waitForDownloadCount(1);
  await waitFor(() => expect(screen.getByTestId('prewarehouse-pallet-groups-export-feedback'))
    .toHaveTextContent('已开始下载导出文件：prewarehouse-inbound-pallet-groups-'));
  const exportRequests = exportCalls(PATHS.palletGroups);
  expect(exportRequests.map(({ query }) => query.get('offset'))).toEqual(['0', '200']);
  for (const { query } of exportRequests) {
    expect(query.get('warehouse_id')).toBe('1');
    expect(query.get('actual_storage_location')).toBe('A-01 / RACK-1');
  }
  expect(listCalls(PATHS.palletGroups)).toHaveLength(listCallsBefore);
  expect(listCalls(PATHS.palletGroups).at(-1).query.get('actual_storage_location'))
    .toBe('A-01 / RACK-1');
  expect(screen.getByText('P-LIST')).toBeInTheDocument();

  const rows = csvRows(await downloadedCsv());
  expect(rows[0]).toBe(palletGroupsCsvHeader(i18n.t.bind(i18n)));
  expect(rows[0]).toBe('工程号（船号）,托盘号,实际库位,物资条数,应收数量,实收数量');
  expect(rows).toHaveLength(206);
  expect(rows[1]).toBe('H-A,P-A,A-01 / RACK-1,3,10.0000,8.5000');
  expect(rows[2]).toBe('H-2,P-2,,2,10.0000,');
  expect(rows.some((line) => line.startsWith('H-204,P-204,'))).toBe(true);
  expect(clickedLinks[0].download).toMatch(/^prewarehouse-inbound-pallet-groups-\d{8}-\d{6}\.csv$/);
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
});

test('F216 前置仓到货列表导出 loading/防双击；5xx 本地文案不自动重发、列表不受影响、手动重试成功', async () => {
  const listItems = [makePalletGroup(900, { pallet_no: 'P-LIST' })];
  const pending = deferred();
  let exportAttempt = 0;
  installPalletGroupsServer({
    listItems,
    exportHandler: (url) => {
      exportAttempt += 1;
      if (exportAttempt === 1) return pending.promise;
      return pageResponse('pallet_groups', [makePalletGroup(70, { pallet_no: 'P-EXPORT-OK' })], url);
    },
  });
  renderPalletGroups();
  await screen.findByText('P-LIST');
  const listCallsBefore = listCalls(PATHS.palletGroups).length;
  const button = screen.getByTestId('prewarehouse-pallet-groups-export');
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() => expect(button).toBeDisabled());
  expect(button).toHaveTextContent('正在导出 CSV…');
  expect(exportCalls(PATHS.palletGroups)).toHaveLength(1);
  await act(async () => {
    pending.resolve(okJson({
      pallet_groups: [makePalletGroup(60, { pallet_no: 'P-EXPORT' })],
      total: 1,
    }));
    await Promise.resolve();
  });
  await waitForDownloadCount(1);
  await waitFor(() => expect(button).toBeEnabled());

  server.handler = (path) => {
    const url = urlOf(path);
    if (url.pathname !== PATHS.palletGroups) return okJson({});
    if (url.searchParams.get('limit') === '200') return errorJson(500);
    return okJson({ pallet_groups: listItems, total: listItems.length });
  };
  fireEvent.click(button);
  await waitFor(() => expect(screen.getByTestId('prewarehouse-pallet-groups-export-feedback'))
    .toHaveTextContent('导出服务暂时不可用 → 请稍后手动重试。'));
  expect(screen.getByTestId('prewarehouse-pallet-groups-export-feedback'))
    .not.toHaveTextContent('server-secret-text');
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(exportCalls(PATHS.palletGroups)).toHaveLength(2);
  expect(clickedLinks).toHaveLength(1);
  expect(listCalls(PATHS.palletGroups)).toHaveLength(listCallsBefore);
  expect(screen.getByText('P-LIST')).toBeInTheDocument();
  expect(button).toBeEnabled();

  server.handler = (path) => {
    const url = urlOf(path);
    if (url.pathname !== PATHS.palletGroups) return okJson({});
    if (url.searchParams.get('limit') === '200') {
      return pageResponse('pallet_groups', [makePalletGroup(71, { pallet_no: 'P-RETRY' })], url);
    }
    return okJson({ pallet_groups: listItems, total: listItems.length });
  };
  fireEvent.click(button);
  await waitForDownloadCount(2);
  expect(csvRows(await downloadedCsv(1))[1]).toContain('P-RETRY');
});

test('F216 前置仓到货列表导出 401/403/422/5xx/网络均为本地文案、不下载、不自动重发', async () => {
  const listItems = [makePalletGroup(900, { pallet_no: 'P-LIST' })];
  installPalletGroupsServer({ listItems, exportItems: [makePalletGroup(0)] });
  renderPalletGroups();
  await screen.findByText('P-LIST');
  const button = screen.getByTestId('prewarehouse-pallet-groups-export');
  const feedback = () => screen.getByTestId('prewarehouse-pallet-groups-export-feedback');
  for (const [status, text] of EXPORT_ERROR_CASES) {
    server.handler = (path) => {
      const url = urlOf(path);
      if (url.pathname !== PATHS.palletGroups) return okJson({});
      if (url.searchParams.get('limit') === '200') return errorJson(status);
      return okJson({ pallet_groups: listItems, total: listItems.length });
    };
    const before = exportCalls(PATHS.palletGroups).length;
    fireEvent.click(button);
    await waitFor(() => expect(feedback()).toHaveTextContent(text));
    expect(feedback()).not.toHaveTextContent('server-secret-text');
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(exportCalls(PATHS.palletGroups)).toHaveLength(before + 1);
    expect(clickedLinks).toHaveLength(0);
    expect(button).toBeEnabled();
  }
  server.handler = (path) => {
    const url = urlOf(path);
    if (url.pathname === PATHS.palletGroups && url.searchParams.get('limit') === '200') {
      return Promise.reject(new TypeError('Failed to fetch'));
    }
    return okJson({ pallet_groups: listItems, total: listItems.length });
  };
  fireEvent.click(button);
  await waitFor(() => expect(feedback())
    .toHaveTextContent('网络异常，CSV 未导出 → 请检查网络后稍后手动重试。'));
  expect(clickedLinks).toHaveLength(0);
});

test('F216 前置仓到货列表切仓/卸载中断导出并隔离迟到响应，新仓独立导出', async () => {
  const pending = deferred();
  const listItems = [makePalletGroup(900, { pallet_no: 'P-LIST' })];
  installPalletGroupsServer({
    listItems,
    exportHandler: (url) => {
      if (warehouseState.warehouseId === 1) return pending.promise;
      return pageResponse('pallet_groups', [makePalletGroup(80, { pallet_no: 'P-WH2' })], url);
    },
  });
  const view = renderPalletGroups();
  await screen.findByText('P-LIST');
  fireEvent.click(screen.getByTestId('prewarehouse-pallet-groups-export'));
  await waitFor(() => expect(exportCalls(PATHS.palletGroups)).toHaveLength(1));
  warehouseState.warehouseId = 2;
  view.rerender(
    <MemoryRouter initialEntries={['/shipyard-prewarehouse']}>
      <ShipyardPrewarehouse />
    </MemoryRouter>,
  );
  await waitFor(() => expect(listCalls(PATHS.palletGroups).at(-1).query.get('warehouse_id')).toBe('2'));
  await act(async () => {
    pending.resolve(okJson({
      pallet_groups: [makePalletGroup(81, { pallet_no: 'P-LATE-OLD' })],
      total: 1,
    }));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(clickedLinks).toHaveLength(0);
  expect(URL.createObjectURL).not.toHaveBeenCalled();

  fireEvent.click(screen.getByTestId('prewarehouse-pallet-groups-export'));
  await waitForDownloadCount(1);
  expect(exportCalls(PATHS.palletGroups).at(-1).query.get('warehouse_id')).toBe('2');
  const rows = csvRows(await downloadedCsv());
  expect(rows[1]).toContain('P-WH2');
  expect(rows.join('\n')).not.toContain('P-LATE-OLD');
});

test('F216 前置仓到货列表导出权限门控、英文表头与英文本地错误', async () => {
  authState.user = { role: 'VIEWER', allowed_pages: ['shipyard-outbound'] };
  installPalletGroupsServer({
    listItems: [makePalletGroup(900, { pallet_no: 'P-LIST' })],
    exportItems: [makePalletGroup(0)],
  });
  renderPalletGroups();
  await screen.findByText('P-LIST');
  expect(screen.queryByTestId('prewarehouse-pallet-groups-export')).toBeNull();

  cleanup();
  api.get.mockClear();
  authState.user = { ...ADMIN_USER };
  await i18n.changeLanguage('en');
  const exportItems = [makePalletGroup(0, {
    ship_no: 'H-EN',
    pallet_no: 'P-EN',
    actual_storage_location: 'LOC-EN',
    item_count: 4,
    listed_quantity_total: '12.0000',
    actual_quantity_total: '9.5000',
  })];
  installPalletGroupsServer({
    listItems: [makePalletGroup(900, { pallet_no: 'P-LIST' })],
    exportItems,
  });
  renderPalletGroups();
  await screen.findByText('P-LIST');
  expect(screen.getByTestId('prewarehouse-pallet-groups-export')).toHaveTextContent('Export CSV');
  fireEvent.click(screen.getByTestId('prewarehouse-pallet-groups-export'));
  await waitForDownloadCount(1);
  const rows = csvRows(await downloadedCsv());
  expect(rows[0]).toBe(palletGroupsCsvHeader(i18n.t.bind(i18n)));
  expect(rows[0]).toBe('Project / ship no.,Pallet no.,Actual location,Items,Listed quantity,Actual quantity');
  expect(rows[1]).toBe('H-EN,P-EN,LOC-EN,4,12.0000,9.5000');

  server.handler = (path) => {
    const url = urlOf(path);
    if (url.pathname === PATHS.palletGroups && url.searchParams.get('limit') === '200') {
      return errorJson(401);
    }
    return okJson({ pallet_groups: [makePalletGroup(900, { pallet_no: 'P-LIST' })], total: 1 });
  };
  fireEvent.click(screen.getByTestId('prewarehouse-pallet-groups-export'));
  await waitFor(() => expect(screen.getByTestId('prewarehouse-pallet-groups-export-feedback'))
    .toHaveTextContent('Sign-in expired or this account cannot export → sign in again and retry.'));
});

// ── Outbound imports history ─────────────────────────────────────────────────

function makeImport(index = 0, overrides = {}) {
  return {
    import_id: `import-${index}`,
    status: 'PARSED',
    file_name: `导入-${index}.xlsx`,
    file_size: 2048,
    source_document_no: `DOC-${index}`,
    row_count: 3,
    error_count: 0,
    uploaded_by: 'outbound1',
    uploaded_at: '2026-12-28T10:00:00',
    confirmed_by: null,
    confirmed_at: null,
    created_order_id: null,
    ...overrides,
  };
}

function outboundImportCsvHeader(t) {
  return [
    t('shipyardPrewarehouse.outboundImport.history.columns.status'),
    t('shipyardPrewarehouse.outboundImport.history.columns.fileName'),
    t('shipyardPrewarehouse.csvExport.columns.fileSize'),
    t('shipyardPrewarehouse.outboundImport.history.columns.sourceDocumentNo'),
    t('shipyardPrewarehouse.csvExport.columns.rowCount'),
    t('shipyardPrewarehouse.csvExport.columns.errorCount'),
    t('shipyardPrewarehouse.csvExport.columns.uploadedBy'),
    t('shipyardPrewarehouse.csvExport.columns.uploadedAt'),
    t('shipyardPrewarehouse.csvExport.columns.confirmedBy'),
    t('shipyardPrewarehouse.csvExport.columns.confirmedAt'),
    t('shipyardPrewarehouse.outboundImport.history.columns.createdOrderId'),
  ].join(',');
}

function renderOutboundImports(props = {}) {
  return render(
    <MemoryRouter>
      <ShipyardPrewarehouseOutboundImports
        warehouseId={1}
        canWrite={false}
        onClose={() => {}}
        onOpenOrder={() => {}}
        onConfirmed={() => {}}
        {...props}
      />
    </MemoryRouter>,
  );
}

function installOutboundImportsServer({
  listItems,
  exportItems,
  exportHandler,
  listHandler,
}) {
  server.handler = (path, options) => {
    const url = urlOf(path);
    if (url.pathname !== PATHS.outboundImports) return okJson({});
    if (url.searchParams.get('limit') === '200') {
      if (exportHandler) return exportHandler(url, options);
      return pageResponse('imports', exportItems, url);
    }
    if (listHandler) return listHandler(url, options);
    return pageResponse('imports', listItems, url, listItems.length);
  };
}

test('F216 出库导入记录按状态筛选分页拉全 205 行导出，CSV 关键列/顺序锁定，列表分页不变', async () => {
  const listItems = [makeImport(900, { source_document_no: 'IMPORT-LIST' })];
  const exportItems = Array.from({ length: 205 }, (_, index) => makeImport(index));
  exportItems[0] = makeImport(0, {
    status: 'CONFIRMED',
    file_name: '出库导入A.xlsx',
    file_size: 2048,
    source_document_no: 'DOC-A',
    row_count: 3,
    error_count: 1,
    uploaded_by: 'outbound1',
    uploaded_at: '2026-12-28T10:00:00',
    confirmed_by: 'manager1',
    confirmed_at: '2026-12-28T11:00:00',
    created_order_id: '11111111-1111-4111-8111-111111111111',
  });
  exportItems[1] = makeImport(2, { file_size: null, error_count: 2 });
  installOutboundImportsServer({ listItems, exportItems });
  renderOutboundImports();
  await screen.findByText('IMPORT-LIST');

  const statusSelect = document.getElementById('prewarehouse-outbound-import-status-filter');
  fireEvent.change(statusSelect, { target: { value: 'CONFIRMED' } });
  await waitFor(() => {
    const last = listCalls(PATHS.outboundImports).at(-1);
    expect(last.query.get('warehouse_id')).toBe('1');
    expect(last.query.get('status')).toBe('CONFIRMED');
    expect(last.query.get('offset')).toBe('0');
  });
  const listCallsBefore = listCalls(PATHS.outboundImports).length;

  fireEvent.click(screen.getByTestId('prewarehouse-outbound-imports-export'));
  await waitForDownloadCount(1);
  await waitFor(() => expect(screen.getByTestId('prewarehouse-outbound-imports-export-feedback'))
    .toHaveTextContent('已开始下载导出文件：prewarehouse-outbound-imports-'));
  const exportRequests = exportCalls(PATHS.outboundImports);
  expect(exportRequests.map(({ query }) => query.get('offset'))).toEqual(['0', '200']);
  for (const { query } of exportRequests) {
    expect(query.get('warehouse_id')).toBe('1');
    expect(query.get('status')).toBe('CONFIRMED');
  }
  expect(listCalls(PATHS.outboundImports)).toHaveLength(listCallsBefore);
  expect(listCalls(PATHS.outboundImports).at(-1).query.get('status')).toBe('CONFIRMED');
  expect(screen.getByText('IMPORT-LIST')).toBeInTheDocument();

  const rows = csvRows(await downloadedCsv());
  expect(rows[0]).toBe(outboundImportCsvHeader(i18n.t.bind(i18n)));
  expect(rows[0]).toBe(
    '导入状态,文件名,文件大小,来源单据号,行数,错误数,上传人,上传时间,确认人,确认时间,已生成出库单',
  );
  expect(rows).toHaveLength(206);
  expect(rows[1]).toBe(
    '已确认,出库导入A.xlsx,2.0 KB,DOC-A,3,1,outbound1,2026-12-28T10:00:00,'
    + 'manager1,2026-12-28T11:00:00,11111111-1111-4111-8111-111111111111',
  );
  expect(rows[2]).toBe(
    '待确认,导入-2.xlsx,,DOC-2,3,2,outbound1,2026-12-28T10:00:00,,,',
  );
  expect(rows.some((line) => line.startsWith('导入-204.xlsx') || line.startsWith('待确认,导入-204.xlsx,')))
    .toBe(true);
  expect(clickedLinks[0].download).toMatch(/^prewarehouse-outbound-imports-\d{8}-\d{6}\.csv$/);
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
});

test('F216 出库导入记录导出 loading/防双击；5xx 本地文案不自动重发、列表不受影响、手动重试成功', async () => {
  const listItems = [makeImport(900, { source_document_no: 'IMPORT-LIST' })];
  const pending = deferred();
  let exportAttempt = 0;
  installOutboundImportsServer({
    listItems,
    exportHandler: (url) => {
      exportAttempt += 1;
      if (exportAttempt === 1) return pending.promise;
      return pageResponse('imports', [makeImport(70, { source_document_no: 'DOC-EXPORT-OK' })], url);
    },
  });
  renderOutboundImports();
  await screen.findByText('IMPORT-LIST');
  const listCallsBefore = listCalls(PATHS.outboundImports).length;
  const button = screen.getByTestId('prewarehouse-outbound-imports-export');
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() => expect(button).toBeDisabled());
  expect(button).toHaveTextContent('正在导出 CSV…');
  expect(exportCalls(PATHS.outboundImports)).toHaveLength(1);
  await act(async () => {
    pending.resolve(okJson({
      imports: [makeImport(60, { source_document_no: 'DOC-EXPORT' })],
      total: 1,
    }));
    await Promise.resolve();
  });
  await waitForDownloadCount(1);
  await waitFor(() => expect(button).toBeEnabled());

  server.handler = (path) => {
    const url = urlOf(path);
    if (url.pathname !== PATHS.outboundImports) return okJson({});
    if (url.searchParams.get('limit') === '200') return errorJson(500);
    return okJson({ imports: listItems, total: listItems.length });
  };
  fireEvent.click(button);
  await waitFor(() => expect(screen.getByTestId('prewarehouse-outbound-imports-export-feedback'))
    .toHaveTextContent('导出服务暂时不可用 → 请稍后手动重试。'));
  expect(screen.getByTestId('prewarehouse-outbound-imports-export-feedback'))
    .not.toHaveTextContent('server-secret-text');
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(exportCalls(PATHS.outboundImports)).toHaveLength(2);
  expect(clickedLinks).toHaveLength(1);
  expect(listCalls(PATHS.outboundImports)).toHaveLength(listCallsBefore);
  expect(screen.getByText('IMPORT-LIST')).toBeInTheDocument();
  expect(button).toBeEnabled();

  server.handler = (path) => {
    const url = urlOf(path);
    if (url.pathname !== PATHS.outboundImports) return okJson({});
    if (url.searchParams.get('limit') === '200') {
      return pageResponse('imports', [makeImport(71, { source_document_no: 'DOC-RETRY' })], url);
    }
    return okJson({ imports: listItems, total: listItems.length });
  };
  fireEvent.click(button);
  await waitForDownloadCount(2);
  expect(csvRows(await downloadedCsv(1))[1]).toContain('DOC-RETRY');
});

test('F216 出库导入记录导出 401/403/422/5xx/网络均为本地文案、不下载、不自动重发', async () => {
  const listItems = [makeImport(900, { source_document_no: 'IMPORT-LIST' })];
  installOutboundImportsServer({ listItems, exportItems: [makeImport(0)] });
  renderOutboundImports();
  await screen.findByText('IMPORT-LIST');
  const button = screen.getByTestId('prewarehouse-outbound-imports-export');
  const feedback = () => screen.getByTestId('prewarehouse-outbound-imports-export-feedback');
  for (const [status, text] of EXPORT_ERROR_CASES) {
    server.handler = (path) => {
      const url = urlOf(path);
      if (url.pathname !== PATHS.outboundImports) return okJson({});
      if (url.searchParams.get('limit') === '200') return errorJson(status);
      return okJson({ imports: listItems, total: listItems.length });
    };
    const before = exportCalls(PATHS.outboundImports).length;
    fireEvent.click(button);
    await waitFor(() => expect(feedback()).toHaveTextContent(text));
    expect(feedback()).not.toHaveTextContent('server-secret-text');
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(exportCalls(PATHS.outboundImports)).toHaveLength(before + 1);
    expect(clickedLinks).toHaveLength(0);
    expect(button).toBeEnabled();
  }
  server.handler = (path) => {
    const url = urlOf(path);
    if (url.pathname === PATHS.outboundImports && url.searchParams.get('limit') === '200') {
      return Promise.reject(new TypeError('Failed to fetch'));
    }
    return okJson({ imports: listItems, total: listItems.length });
  };
  fireEvent.click(button);
  await waitFor(() => expect(feedback())
    .toHaveTextContent('网络异常，CSV 未导出 → 请检查网络后稍后手动重试。'));
  expect(clickedLinks).toHaveLength(0);
});

test('F216 关闭出库导入面板中断导出并隔离迟到响应，重新打开后可独立导出', async () => {
  const pending = deferred();
  let exportAttempt = 0;
  const listItems = [makeImport(900, { source_document_no: 'IMPORT-LIST' })];
  server.handler = (path) => {
    const url = urlOf(path);
    if (url.pathname === PATHS.outboundOrders) {
      return okJson({ orders: [makeOrder(0, { source_document_no: 'SRC-LIST' })], total: 1 });
    }
    if (url.pathname !== PATHS.outboundImports) return okJson({});
    if (url.searchParams.get('limit') === '200') {
      exportAttempt += 1;
      if (exportAttempt === 1) return pending.promise;
      return pageResponse('imports', [makeImport(80, { source_document_no: 'DOC-REOPEN' })], url);
    }
    return okJson({ imports: listItems, total: listItems.length });
  };
  renderOutboundOrders();
  await screen.findByText('SRC-LIST');
  fireEvent.click(screen.getByTestId('prewarehouse-outbound-imports-toggle'));
  await screen.findByText('IMPORT-LIST');
  fireEvent.click(screen.getByTestId('prewarehouse-outbound-imports-export'));
  await waitFor(() => expect(exportCalls(PATHS.outboundImports)).toHaveLength(1));
  expect(screen.getByTestId('prewarehouse-outbound-imports-export')).toBeDisabled();

  // Closing the panel unmounts the import history and must abort its export.
  fireEvent.click(screen.getByTestId('prewarehouse-outbound-imports-toggle'));
  await waitFor(() => expect(screen.queryByTestId('prewarehouse-outbound-imports')).toBeNull());
  await act(async () => {
    pending.resolve(okJson({
      imports: [makeImport(81, { source_document_no: 'DOC-LATE-OLD' })],
      total: 1,
    }));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(clickedLinks).toHaveLength(0);
  expect(URL.createObjectURL).not.toHaveBeenCalled();

  fireEvent.click(screen.getByTestId('prewarehouse-outbound-imports-toggle'));
  await screen.findByText('IMPORT-LIST');
  fireEvent.click(screen.getByTestId('prewarehouse-outbound-imports-export'));
  await waitForDownloadCount(1);
  expect(exportCalls(PATHS.outboundImports).at(-1).query.get('warehouse_id')).toBe('1');
  const rows = csvRows(await downloadedCsv());
  expect(rows[1]).toContain('DOC-REOPEN');
  expect(rows.join('\n')).not.toContain('DOC-LATE-OLD');
  expect(screen.getByText('SRC-LIST')).toBeInTheDocument();
});

test('F216 出库导入记录导出权限门控、英文表头与英文本地错误', async () => {
  authState.user = { role: 'VIEWER', allowed_pages: ['inbound'] };
  installOutboundImportsServer({
    listItems: [makeImport(900, { source_document_no: 'IMPORT-LIST' })],
    exportItems: [makeImport(0)],
  });
  renderOutboundImports();
  await screen.findByText('IMPORT-LIST');
  expect(screen.queryByTestId('prewarehouse-outbound-imports-export')).toBeNull();

  cleanup();
  api.get.mockClear();
  authState.user = { ...ADMIN_USER };
  await i18n.changeLanguage('en');
  const exportItems = [makeImport(0, {
    status: 'CONFIRMED',
    file_name: 'outbound-import-en.xlsx',
    file_size: 2048,
    source_document_no: 'DOC-EN',
    row_count: 5,
    error_count: 1,
    uploaded_by: 'outbound-en',
    uploaded_at: '2026-12-28T10:00:00',
    confirmed_by: 'manager-en',
    confirmed_at: '2026-12-28T11:00:00',
    created_order_id: 'order-en',
  })];
  installOutboundImportsServer({
    listItems: [makeImport(900, { source_document_no: 'IMPORT-LIST' })],
    exportItems,
  });
  renderOutboundImports();
  await screen.findByText('IMPORT-LIST');
  expect(screen.getByTestId('prewarehouse-outbound-imports-export')).toHaveTextContent('Export CSV');
  fireEvent.click(screen.getByTestId('prewarehouse-outbound-imports-export'));
  await waitForDownloadCount(1);
  const rows = csvRows(await downloadedCsv());
  expect(rows[0]).toBe(outboundImportCsvHeader(i18n.t.bind(i18n)));
  expect(rows[0]).toBe(
    'Import status,File name,File size,Source document no.,Rows,Errors,Uploaded by,'
    + 'Uploaded at,Confirmed by,Confirmed at,Created outbound order',
  );
  expect(rows[1]).toBe(
    'Confirmed,outbound-import-en.xlsx,2.0 KB,DOC-EN,5,1,outbound-en,2026-12-28T10:00:00,'
    + 'manager-en,2026-12-28T11:00:00,order-en',
  );

  server.handler = (path) => {
    const url = urlOf(path);
    if (url.pathname === PATHS.outboundImports && url.searchParams.get('limit') === '200') {
      return Promise.reject(new TypeError('Failed to fetch'));
    }
    return okJson({ imports: [makeImport(900, { source_document_no: 'IMPORT-LIST' })], total: 1 });
  };
  fireEvent.click(screen.getByTestId('prewarehouse-outbound-imports-export'));
  await waitFor(() => expect(screen.getByTestId('prewarehouse-outbound-imports-export-feedback'))
    .toHaveTextContent('Network error, CSV was not exported → check the connection and retry manually later.'));
});

test('F216 出库单导出 401/403/422/5xx/网络均为本地文案、不下载、不自动重发', async () => {
  const listItems = [makeOrder(900, { source_document_no: 'SRC-LIST' })];
  installOutboundOrdersServer({ listItems, exportItems: [makeOrder(0)] });
  renderOutboundOrders();
  await screen.findByText('SRC-LIST');
  const button = screen.getByTestId('prewarehouse-outbound-export');
  const feedback = () => screen.getByTestId('prewarehouse-outbound-export-feedback');
  for (const [status, text] of EXPORT_ERROR_CASES) {
    server.handler = (path) => {
      const url = urlOf(path);
      if (url.pathname !== PATHS.outboundOrders) return okJson({});
      if (url.searchParams.get('limit') === '200') return errorJson(status);
      return okJson({ orders: listItems, total: listItems.length });
    };
    const before = exportCalls(PATHS.outboundOrders).length;
    fireEvent.click(button);
    await waitFor(() => expect(feedback()).toHaveTextContent(text));
    expect(feedback()).not.toHaveTextContent('server-secret-text');
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(exportCalls(PATHS.outboundOrders)).toHaveLength(before + 1);
    expect(clickedLinks).toHaveLength(0);
    expect(button).toBeEnabled();
  }
  server.handler = (path) => {
    const url = urlOf(path);
    if (url.pathname === PATHS.outboundOrders && url.searchParams.get('limit') === '200') {
      return Promise.reject(new TypeError('Failed to fetch'));
    }
    return okJson({ orders: listItems, total: listItems.length });
  };
  fireEvent.click(button);
  await waitFor(() => expect(feedback())
    .toHaveTextContent('网络异常，CSV 未导出 → 请检查网络后稍后手动重试。'));
  expect(clickedLinks).toHaveLength(0);
});

// ── List request failure must not block export ───────────────────────────────

test('F216 日需表列表加载失败时仍可导出当前已应用筛选的匹配行', async () => {
  installDailyNeedsServer({
    listItems: [],
    exportItems: [makeDailyNeed(0, { ship_no: 'EXPORT-AFTER-LIST-FAIL' })],
    listHandler: () => errorJson(500),
  });
  renderDailyNeeds();
  const button = await screen.findByTestId('daily-needs-export');
  await waitFor(() => expect(listCalls(PATHS.dailyNeeds)).toHaveLength(1));
  fireEvent.click(button);
  await waitForDownloadCount(1);
  expect(csvRows(await downloadedCsv())[1]).toContain('EXPORT-AFTER-LIST-FAIL');
});

test('F216 出库单列表加载失败时仍可导出当前已应用筛选的匹配单', async () => {
  installOutboundOrdersServer({
    listItems: [],
    exportItems: [makeOrder(0, { source_document_no: 'EXPORT-AFTER-LIST-FAIL' })],
    listHandler: () => errorJson(500),
  });
  renderOutboundOrders();
  const button = await screen.findByTestId('prewarehouse-outbound-export');
  await waitFor(() => expect(listCalls(PATHS.outboundOrders)).toHaveLength(1));
  fireEvent.click(button);
  await waitForDownloadCount(1);
  expect(csvRows(await downloadedCsv())[1]).toContain('EXPORT-AFTER-LIST-FAIL');
});

test('F216 入库异常列表加载失败时仍可导出当前已应用筛选的匹配异常', async () => {
  installInboundExceptionsServer({
    listItems: [],
    exportItems: [makeException(0, { delivery_note_no: 'EXPORT-AFTER-LIST-FAIL' })],
    listHandler: () => errorJson(500),
  });
  renderInboundExceptions();
  const button = await screen.findByTestId('inbound-exceptions-export');
  await waitFor(() => expect(listCalls(PATHS.inboundExceptions)).toHaveLength(1));
  fireEvent.click(button);
  await waitForDownloadCount(1);
  expect(csvRows(await downloadedCsv())[1]).toContain('EXPORT-AFTER-LIST-FAIL');
});

test('F216 前置仓到货列表加载失败时仍可导出当前已应用筛选的匹配托盘组', async () => {
  installPalletGroupsServer({
    listItems: [],
    exportItems: [makePalletGroup(0, { pallet_no: 'EXPORT-AFTER-LIST-FAIL' })],
    listHandler: () => errorJson(500),
  });
  renderPalletGroups();
  const button = await screen.findByTestId('prewarehouse-pallet-groups-export');
  await waitFor(() => expect(listCalls(PATHS.palletGroups)).toHaveLength(1));
  fireEvent.click(button);
  await waitForDownloadCount(1);
  expect(csvRows(await downloadedCsv())[1]).toContain('EXPORT-AFTER-LIST-FAIL');
});

test('F216 出库导入记录加载失败时仍可导出当前已应用筛选的匹配记录', async () => {
  installOutboundImportsServer({
    listItems: [],
    exportItems: [makeImport(0, { source_document_no: 'EXPORT-AFTER-LIST-FAIL' })],
    listHandler: () => errorJson(500),
  });
  renderOutboundImports();
  const button = await screen.findByTestId('prewarehouse-outbound-imports-export');
  await waitFor(() => expect(listCalls(PATHS.outboundImports)).toHaveLength(1));
  fireEvent.click(button);
  await waitForDownloadCount(1);
  expect(csvRows(await downloadedCsv())[1]).toContain('EXPORT-AFTER-LIST-FAIL');
});

import {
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

vi.mock('../auth.jsx', () => ({
  useAuth: () => ({ user: { role: 'SHIPYARD_MANAGER' } }),
}));

import i18n from '../i18n/index.js';
import { api } from '../api.js';
import ShipyardPrewarehouseOutbound from '../pages/ShipyardPrewarehouseOutbound.jsx';

const ROUTE = '/shipyard-prewarehouse/outbound';
const ORDERS_PATH = '/shipyard/prewarehouse/outbound-orders';
const DAILY_PATH = '/shipyard/prewarehouse/daily-needs';

let server;
let listCalls;
let dailyCalls;
let postCalls;

function jsonResponse(payload, status = 200) {
  const body = payload === undefined ? null : JSON.parse(JSON.stringify(payload));
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  };
}

function urlParts(path) {
  return new URL(path, 'http://localhost');
}

function makeOrder(id, overrides = {}) {
  return {
    order_id: id,
    warehouse_id: 1,
    origin_type: 'PICKUP',
    daily_needs: [],
    daily_need_count: 0,
    source_document_no: `SRC-${id}`,
    status: 'PENDING',
    loading_status: 'NOT_LOADED',
    logistics_status: 'NOT_LOADED',
    requested_quantity_total: '1.0000',
    fulfilled_quantity_total: '0.0000',
    remaining_quantity_total: '1.0000',
    created_by: 'tester',
    created_at: '2026-12-28T10:00:00+08:00',
    ...overrides,
  };
}

function makeDetail(order, lines = [], overrides = {}) {
  return {
    ...order,
    lines: lines.map((line, index) => ({
      line_id: `line-${order.order_id}-${index}`,
      order_id: order.order_id,
      ship_no: line.ship_no,
      pallet_no: line.pallet_no ?? null,
      material_spec: line.material_spec ?? null,
      requested_quantity: '1.0000',
      fulfilled_quantity: '0.0000',
      remaining_quantity: '1.0000',
      status: 'PENDING',
    })),
    confirmations: [],
    allocations: [],
    photos: [],
    loading: null,
    loading_history: [],
    shipment_status: 'NOT_SHIPPED',
    shipment: null,
    shipment_history: [],
    handover_status: 'NOT_HANDED_OVER',
    handover: null,
    handover_history: [],
    signoff_status: 'NOT_SIGNED',
    signoff: null,
    signoff_history: [],
    ...overrides,
  };
}

function makeNeed(id, shipNo, palletNo, overrides = {}) {
  return {
    id,
    warehouse_id: 1,
    application_status: 'APPROVED',
    ship_no: shipNo,
    pallet_no: palletNo,
    outbound_order_id: null,
    outbound_order_status: null,
    outbound_logistics_status: null,
    outbound_signed_at: null,
    ...overrides,
  };
}

function resetServer() {
  server = {
    orders: [],
    details: {},
    needs: [],
    needsFailures: 0,
    needsInvalid: false,
    postHandler: null,
  };
  listCalls = [];
  dailyCalls = [];
  postCalls = [];
  api.get.mockImplementation((path) => {
    const url = urlParts(path);
    if (url.pathname === ORDERS_PATH) {
      listCalls.push({ path, params: url.searchParams });
      const status = url.searchParams.get('status') || '';
      const origin = url.searchParams.get('origin_type') || '';
      const limit = Number(url.searchParams.get('limit') || '0');
      const offset = Number(url.searchParams.get('offset') || '0');
      const filtered = server.orders.filter((order) => (
        (!status || order.status === status)
        && (!origin || order.origin_type === origin)
      ));
      return Promise.resolve(jsonResponse({
        warehouse_id: 1,
        orders: filtered.slice(offset, offset + limit),
        total: filtered.length,
        limit,
        offset,
      }));
    }
    if (url.pathname === DAILY_PATH) {
      dailyCalls.push({ path, params: url.searchParams });
      if (server.needsFailures > 0) {
        server.needsFailures -= 1;
        return Promise.resolve(jsonResponse({ error: 'temporary_failure' }, 500));
      }
      if (server.needsInvalid) {
        return Promise.resolve(jsonResponse({ items: [], total: null }));
      }
      const status = url.searchParams.get('application_status') || '';
      const limit = Number(url.searchParams.get('limit') || '50');
      const offset = Number(url.searchParams.get('offset') || '0');
      const filtered = server.needs.filter((need) => (
        !status || need.application_status === status
      ));
      return Promise.resolve(jsonResponse({
        items: filtered.slice(offset, offset + limit),
        total: filtered.length,
      }));
    }
    if (url.pathname.startsWith(`${ORDERS_PATH}/`)) {
      const orderId = decodeURIComponent(url.pathname.slice(ORDERS_PATH.length + 1));
      if (server.details[orderId]) {
        return Promise.resolve(jsonResponse(server.details[orderId]));
      }
      return Promise.resolve(jsonResponse({ error: 'not_found' }, 404));
    }
    throw new Error(`Unexpected api.get call: ${path}`);
  });
  api.post.mockImplementation((path, payload) => {
    postCalls.push({ path, payload });
    if (urlParts(path).pathname === ORDERS_PATH && server.postHandler) {
      return server.postHandler(payload);
    }
    throw new Error(`Unexpected api.post call: ${path}`);
  });
}

function routerTree() {
  return (
    <MemoryRouter initialEntries={[ROUTE]}>
      <Routes>
        <Route path={ROUTE} element={<ShipyardPrewarehouseOutbound />} />
      </Routes>
    </MemoryRouter>
  );
}

function rowFor(text) {
  return screen.getAllByText(text)
    .map((node) => node.closest('tr'))
    .find(Boolean);
}

async function waitForInitialList(text) {
  await screen.findByText(text);
  await waitFor(() => expect(screen.queryByText('正在加载出库单…')).toBeNull());
}

async function openCreate() {
  fireEvent.click(screen.getByRole('button', { name: '新建出库单' }));
  const dialog = await screen.findByRole('dialog', { name: '新建手工出库单' });
  return dialog;
}

async function openNeedsPicker(dialog) {
  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-create-needs-toggle'));
  await within(dialog).findByTestId('prewarehouse-outbound-create-needs-candidates');
}

function fillLine(lineNode, { ship, pallet, quantity }) {
  fireEvent.change(within(lineNode).getByLabelText('船号'), { target: { value: ship } });
  if (pallet !== undefined) {
    fireEvent.change(within(lineNode).getByLabelText('托盘号（可选）'), { target: { value: pallet } });
  }
  fireEvent.change(within(lineNode).getByLabelText(/需求数量/), { target: { value: quantity } });
}

beforeEach(async () => {
  vi.clearAllMocks();
  warehouseState.warehouseId = 1;
  window.localStorage.clear();
  resetServer();
  await i18n.changeLanguage('zh-CN');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test('F200 列表来源筛选：旧响应按提货单展示，日需送货按接口值显示数量，切换来源回到第一页并与状态共存', async () => {
  const oldOrder = makeOrder('old-order', { source_document_no: 'SRC-OLD', status: 'PENDING' });
  delete oldOrder.origin_type;
  delete oldOrder.daily_need_count;
  delete oldOrder.daily_needs;
  const pickup = makeOrder('pickup-order', { source_document_no: 'SRC-PICKUP', origin_type: 'PICKUP' });
  const daily = makeOrder('daily-order', {
    source_document_no: 'SRC-DAILY',
    origin_type: 'DAILY_DELIVERY',
    daily_need_count: 3,
    daily_needs: [
      { id: 'n1', ship_no: 'S1', pallet_no: 'P1', application_status: 'APPROVED' },
    ],
  });
  const dailyZero = makeOrder('daily-zero', {
    source_document_no: 'SRC-ZERO',
    origin_type: 'DAILY_DELIVERY',
    daily_need_count: 0,
    status: 'COMPLETED',
  });
  const many = [];
  for (let i = 0; i < 60; i += 1) {
    many.push(makeOrder(`page-order-${i}`, {
      source_document_no: `SRC-PAGE-${i}`,
      origin_type: i === 0 ? 'DAILY_DELIVERY' : 'PICKUP',
      status: i === 0 ? 'COMPLETED' : 'PENDING',
    }));
  }
  server.orders = [oldOrder, pickup, daily, dailyZero, ...many];
  for (const order of server.orders) {
    server.details[order.order_id] = makeDetail(order);
  }

  render(routerTree());
  await waitForInitialList('SRC-OLD');

  expect(within(screen.getByTestId('prewarehouse-outbound-origin-old-order')).getByText('提货单'))
    .toBeInTheDocument();
  expect(screen.queryByTestId('prewarehouse-outbound-origin-count-old-order')).toBeNull();
  expect(within(screen.getByTestId('prewarehouse-outbound-origin-pickup-order')).getByText('提货单'))
    .toBeInTheDocument();
  expect(screen.queryByTestId('prewarehouse-outbound-origin-count-pickup-order')).toBeNull();
  expect(screen.getByTestId('prewarehouse-outbound-origin-count-daily-order')).toHaveTextContent('3 条日需');
  expect(screen.getByTestId('prewarehouse-outbound-origin-count-daily-zero')).toHaveTextContent('0 条日需');

  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await waitFor(() => expect(urlParts(listCalls.at(-1).path).searchParams.get('offset')).toBe('50'));
  await screen.findByText('SRC-PAGE-50');

  fireEvent.change(screen.getByLabelText('按来源筛选'), { target: { value: 'DAILY_DELIVERY' } });
  await waitFor(() => {
    const params = urlParts(listCalls.at(-1).path).searchParams;
    expect(params.get('origin_type')).toBe('DAILY_DELIVERY');
    expect(params.get('offset')).toBe('0');
  });
  await screen.findByText('SRC-DAILY');
  expect(screen.getByText('SRC-ZERO')).toBeInTheDocument();
  expect(screen.queryByText('SRC-OLD')).toBeNull();
  expect(screen.queryByText('SRC-PICKUP')).toBeNull();
  expect(screen.getByText('第 1 / 1 页（共 3 条）')).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText('按出库状态筛选'), { target: { value: 'COMPLETED' } });
  await waitFor(() => {
    const params = urlParts(listCalls.at(-1).path).searchParams;
    expect(params.get('origin_type')).toBe('DAILY_DELIVERY');
    expect(params.get('status')).toBe('COMPLETED');
    expect(params.get('offset')).toBe('0');
  });
  await screen.findByText('SRC-ZERO');
  expect(screen.queryByText('SRC-DAILY')).toBeNull();
  expect(screen.getByText('第 1 / 1 页（共 2 条）')).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText('按来源筛选'), { target: { value: '' } });
  await waitFor(() => {
    const params = urlParts(listCalls.at(-1).path).searchParams;
    expect(params.get('origin_type')).toBeNull();
    expect(params.get('status')).toBe('COMPLETED');
  });
  await screen.findByText('SRC-PAGE-0');
  expect(api.post).not.toHaveBeenCalled();
});

test('F200 出库详情显示来源中文与关联日需摘要；无关联旧单显示未关联日需，缺字段不渲染 undefined', async () => {
  const dailyOrder = makeOrder('daily-detail', {
    source_document_no: 'SRC-DAILY-DETAIL',
    origin_type: 'DAILY_DELIVERY',
    daily_need_count: 2,
    daily_needs: [
      { id: 'n1', ship_no: 'SHIP-A', pallet_no: 'PALLET-A', application_status: 'APPROVED' },
      { id: 'n2', ship_no: '<img src=x onerror=alert(1)>', pallet_no: null, application_status: 'REJECTED' },
    ],
  });
  const pickupOrder = makeOrder('pickup-detail', {
    source_document_no: 'SRC-PICKUP-DETAIL',
    origin_type: 'PICKUP',
    daily_need_count: 0,
    daily_needs: [],
  });
  delete pickupOrder.origin_type;
  delete pickupOrder.daily_needs;
  delete pickupOrder.daily_need_count;
  server.orders = [dailyOrder, pickupOrder];
  server.details[dailyOrder.order_id] = makeDetail(dailyOrder);
  server.details[pickupOrder.order_id] = makeDetail(pickupOrder);

  render(routerTree());
  await waitForInitialList('SRC-DAILY-DETAIL');

  fireEvent.click(within(rowFor('daily-detail')).getByRole('button', { name: '查看详情' }));
  let dialog = await screen.findByRole('dialog', { name: '出库单详情' });
  expect(await within(dialog).findByTestId('prewarehouse-outbound-detail-origin'))
    .toHaveTextContent('日需送货');
  const originSection = within(dialog).getByTestId('prewarehouse-outbound-origin');
  expect(within(originSection).getByText('来源与关联日需')).toBeInTheDocument();
  const needItems = within(originSection).getAllByTestId('prewarehouse-outbound-daily-need');
  expect(needItems).toHaveLength(2);
  expect(needItems[0]).toHaveTextContent('SHIP-A');
  expect(needItems[0]).toHaveTextContent('PALLET-A');
  expect(needItems[0]).toHaveTextContent('已同意');
  expect(needItems[1]).toHaveTextContent('<img src=x onerror=alert(1)>');
  expect(needItems[1]).toHaveTextContent('已驳回');
  expect(needItems[1]).not.toHaveTextContent('undefined');
  expect(needItems[1].querySelector('img')).toBeNull();

  fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
  fireEvent.click(within(rowFor('pickup-detail')).getByRole('button', { name: '查看详情' }));
  dialog = await screen.findByRole('dialog', { name: '出库单详情' });
  expect(await within(dialog).findByTestId('prewarehouse-outbound-detail-origin'))
    .toHaveTextContent('提货单');
  const pickupSection = within(dialog).getByTestId('prewarehouse-outbound-origin');
  expect(within(pickupSection).getByText('未关联日需')).toBeInTheDocument();
  expect(within(pickupSection).queryByText('日需送货')).toBeNull();
  expect(pickupSection).not.toHaveTextContent('undefined');
});

test('F200 新建候选按 APPROVED 全量分页读取（>200），筛选已关联，多选、可取消并显示船号托盘号', async () => {
  const order = makeOrder('list-order', { source_document_no: 'SRC-LIST' });
  server.orders = [order];
  server.details[order.order_id] = makeDetail(order);
  const needs = [];
  for (let i = 1; i <= 205; i += 1) {
    needs.push(makeNeed(`need-${String(i).padStart(3, '0')}`, `SHIP-${i}`, `PALLET-${i}`));
  }
  needs.push(makeNeed('need-linked', 'SHIP-LINKED', 'PALLET-LINKED', {
    outbound_order_id: 'some-outbound-order',
  }));
  server.needs = needs;

  render(routerTree());
  await waitForInitialList('SRC-LIST');
  expect(dailyCalls).toHaveLength(0);
  const dialog = await openCreate();
  await openNeedsPicker(dialog);

  expect(dailyCalls).toHaveLength(2);
  const first = urlParts(dailyCalls[0].path).searchParams;
  expect(first.get('warehouse_id')).toBe('1');
  expect(first.get('application_status')).toBe('APPROVED');
  expect(first.get('limit')).toBe('200');
  expect(first.get('offset')).toBe('0');
  const second = urlParts(dailyCalls[1].path).searchParams;
  expect(second.get('offset')).toBe('200');
  expect(second.get('application_status')).toBe('APPROVED');

  const candidates = within(dialog).getAllByRole('checkbox');
  expect(candidates).toHaveLength(205);
  expect(within(dialog).getByRole('checkbox', { name: '选择 SHIP-205 / PALLET-205' })).toBeInTheDocument();
  expect(within(dialog).queryByRole('checkbox', { name: '选择 SHIP-LINKED / PALLET-LINKED' })).toBeNull();

  fireEvent.change(within(dialog).getByLabelText('按船号 / 托盘号查找'), { target: { value: 'PALLET-205' } });
  expect(within(dialog).getAllByRole('checkbox')).toHaveLength(1);
  expect(within(dialog).getByRole('checkbox', { name: '选择 SHIP-205 / PALLET-205' })).toBeInTheDocument();
  fireEvent.change(within(dialog).getByLabelText('按船号 / 托盘号查找'), { target: { value: 'NO-SUCH-KEYWORD' } });
  expect(within(dialog).getByTestId('prewarehouse-outbound-create-needs-empty'))
    .toHaveTextContent('没有匹配关键字的可关联日需。');
  fireEvent.change(within(dialog).getByLabelText('按船号 / 托盘号查找'), { target: { value: '' } });

  for (const index of ['001', '002', '003', '004']) {
    fireEvent.click(within(dialog).getByTestId(`prewarehouse-outbound-create-need-need-${index}`));
  }
  const selected = within(dialog).getByTestId('prewarehouse-outbound-create-selected-needs');
  expect(selected).toHaveTextContent('已选日需（4）');
  expect(selected).toHaveTextContent('SHIP-1 / PALLET-1');
  expect(selected).toHaveTextContent('SHIP-4 / PALLET-4');
  expect(selected).not.toHaveTextContent('SHIP-5 / PALLET-5');

  fireEvent.click(within(selected).getByRole('button', { name: '取消选择 SHIP-2 / PALLET-2' }));
  expect(within(dialog).getByTestId('prewarehouse-outbound-create-selected-needs'))
    .toHaveTextContent('已选日需（3）');
  expect(within(dialog).getByTestId('prewarehouse-outbound-create-selected-needs'))
    .not.toHaveTextContent('SHIP-2 / PALLET-2');
  expect(within(dialog).getByTestId('prewarehouse-outbound-create-need-need-002')).not.toBeChecked();
  expect(api.post).not.toHaveBeenCalled();
});

test('F200 新建候选加载失败显示错误可重试，字段缺失不当成空候选', async () => {
  const order = makeOrder('list-order', { source_document_no: 'SRC-LIST' });
  server.orders = [order];
  server.details[order.order_id] = makeDetail(order);
  server.needs = [makeNeed('need-a', 'SHIP-A', 'PALLET-A')];
  server.needsFailures = 1;

  render(routerTree());
  await waitForInitialList('SRC-LIST');
  const dialog = await openCreate();
  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-create-needs-toggle'));
  const alert = await within(dialog).findByTestId('prewarehouse-outbound-create-needs-error');
  expect(alert).toHaveTextContent('可关联日需加载失败');
  expect(alert).not.toHaveTextContent('temporary_failure');
  expect(within(dialog).queryByTestId('prewarehouse-outbound-create-needs-empty')).toBeNull();
  expect(within(dialog).queryByRole('checkbox')).toBeNull();

  fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
  await within(dialog).findByTestId('prewarehouse-outbound-create-needs-candidates');
  expect(within(dialog).getByRole('checkbox', { name: '选择 SHIP-A / PALLET-A' })).toBeInTheDocument();
  expect(within(dialog).queryByTestId('prewarehouse-outbound-create-needs-error')).toBeNull();

  server.needsInvalid = true;
  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
  const reopened = await openCreate();
  fireEvent.click(within(reopened).getByTestId('prewarehouse-outbound-create-needs-toggle'));
  const invalidAlert = await within(reopened).findByTestId('prewarehouse-outbound-create-needs-error');
  expect(invalidAlert).toHaveTextContent('可关联日需加载失败');
  expect(within(reopened).queryByTestId('prewarehouse-outbound-create-needs-empty')).toBeNull();
  expect(api.post).not.toHaveBeenCalled();
});

test('F200 新建本地拦截缺/多/错船托且不发 POST；集合一致只带 daily_need_ids，成功后打开日需送货详情', async () => {
  const listOrder = makeOrder('list-order', { source_document_no: 'SRC-LIST' });
  server.orders = [listOrder];
  server.details[listOrder.order_id] = makeDetail(listOrder);
  const needA = makeNeed('need-a', 'SHIP-A', 'PALLET-A');
  const needB = makeNeed('need-b', 'SHIP-B', 'PALLET-B');
  const needC = makeNeed('need-c', 'SHIP-C', 'PALLET-C');
  server.needs = [needA, needB, needC];
  let captured = null;
  server.postHandler = (payload) => {
    captured = payload;
    const created = makeOrder('created-daily', {
      source_document_no: payload.source_document_no,
      origin_type: 'DAILY_DELIVERY',
      daily_need_count: 2,
      daily_needs: [
        { id: needA.id, ship_no: needA.ship_no, pallet_no: needA.pallet_no, application_status: 'APPROVED' },
        { id: needB.id, ship_no: needB.ship_no, pallet_no: needB.pallet_no, application_status: 'APPROVED' },
      ],
    });
    const detail = makeDetail(created, payload.lines);
    server.orders = [created, ...server.orders];
    server.details[created.order_id] = detail;
    return Promise.resolve(jsonResponse(detail, 201));
  };

  render(routerTree());
  await waitForInitialList('SRC-LIST');
  const dialog = await openCreate();
  await openNeedsPicker(dialog);
  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-create-need-need-a'));
  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-create-need-need-b'));
  expect(within(dialog).getByTestId('prewarehouse-outbound-create-selected-needs'))
    .toHaveTextContent('已选日需（2）');

  let lines = within(dialog).getAllByTestId('prewarehouse-outbound-create-line');
  fillLine(lines[0], { ship: ' SHIP-A ', pallet: ' PALLET-A ', quantity: '1' });
  fireEvent.click(screen.getByRole('button', { name: '创建出库单' }));
  const errorBox = await within(dialog).findByTestId('prewarehouse-outbound-create-error');
  expect(errorBox).toHaveTextContent('所选日需（SHIP-B / PALLET-B）没有任何出库行覆盖');
  expect(postCalls).toHaveLength(0);
  expect(within(lines[0]).getByLabelText('船号')).toHaveValue(' SHIP-A ');
  expect(within(lines[0]).getByLabelText('托盘号（可选）')).toHaveValue(' PALLET-A ');

  fireEvent.click(within(dialog).getByRole('button', { name: '添加一行' }));
  lines = within(dialog).getAllByTestId('prewarehouse-outbound-create-line');
  fillLine(lines[1], { ship: 'SHIP-C', pallet: 'PALLET-C', quantity: '2' });
  fireEvent.click(screen.getByRole('button', { name: '创建出库单' }));
  expect(await within(dialog).findByTestId('prewarehouse-outbound-create-error'))
    .toHaveTextContent('第 2 行（SHIP-C / PALLET-C）不在所选日需中');
  expect(postCalls).toHaveLength(0);
  expect(within(lines[1]).getByLabelText('船号')).toHaveValue('SHIP-C');

  fireEvent.change(within(lines[1]).getByLabelText('船号'), { target: { value: 'SHIP-B' } });
  fireEvent.change(within(lines[1]).getByLabelText('托盘号（可选）'), { target: { value: 'PALLET-B' } });
  fireEvent.click(screen.getByRole('button', { name: '创建出库单' }));
  await waitFor(() => expect(postCalls).toHaveLength(1));

  expect(captured).toEqual({
    warehouse_id: 1,
    source_document_no: null,
    daily_need_ids: ['need-a', 'need-b'],
    lines: [
      { ship_no: 'SHIP-A', pallet_no: 'PALLET-A', material_spec: null, requested_quantity: '1' },
      { ship_no: 'SHIP-B', pallet_no: 'PALLET-B', material_spec: null, requested_quantity: '2' },
    ],
  });
  expect(Object.keys(captured)).not.toContain('origin_type');
  expect(Object.keys(captured.lines[0]).sort()).toEqual([
    'material_spec', 'pallet_no', 'requested_quantity', 'ship_no',
  ]);

  const detailDialog = await screen.findByRole('dialog', { name: '出库单详情' });
  expect(await within(detailDialog).findByTestId('prewarehouse-outbound-detail-origin'))
    .toHaveTextContent('日需送货');
  const needItems = within(detailDialog).getAllByTestId('prewarehouse-outbound-daily-need');
  expect(needItems).toHaveLength(2);
  expect(needItems[0]).toHaveTextContent('SHIP-A');
  expect(needItems[1]).toHaveTextContent('SHIP-B');
  expect(screen.queryByRole('dialog', { name: '新建手工出库单' })).toBeNull();
  expect(dailyCalls).toHaveLength(1);
  await waitFor(() => expect(listCalls.length).toBeGreaterThanOrEqual(2));
});

test('F200 不选日需时保持 PICKUP：POST 不带 daily_need_ids', async () => {
  const listOrder = makeOrder('list-order', { source_document_no: 'SRC-LIST' });
  server.orders = [listOrder];
  server.details[listOrder.order_id] = makeDetail(listOrder);
  let captured = null;
  server.postHandler = (payload) => {
    captured = payload;
    const created = makeOrder('created-pickup', { source_document_no: payload.source_document_no });
    server.orders = [created, ...server.orders];
    server.details[created.order_id] = makeDetail(created, payload.lines);
    return Promise.resolve(jsonResponse(server.details[created.order_id], 201));
  };

  render(routerTree());
  await waitForInitialList('SRC-LIST');
  const dialog = await openCreate();
  expect(within(dialog).getByTestId('prewarehouse-outbound-create-selected-empty'))
    .toHaveTextContent('未选择日需');
  const lines = within(dialog).getAllByTestId('prewarehouse-outbound-create-line');
  fillLine(lines[0], { ship: 'SHIP-PICKUP', pallet: '', quantity: '1' });
  fireEvent.click(screen.getByRole('button', { name: '创建出库单' }));
  await waitFor(() => expect(postCalls).toHaveLength(1));
  expect(captured).toEqual({
    warehouse_id: 1,
    source_document_no: null,
    lines: [
      { ship_no: 'SHIP-PICKUP', pallet_no: null, material_spec: null, requested_quantity: '1' },
    ],
  });
  expect(Object.keys(captured)).not.toContain('daily_need_ids');
  expect(dailyCalls).toHaveLength(0);
});

test('F200 409 已关联：说明原因、保留 lines、刷新列表与候选并剪除失效选择，允许手动重选提交且不自动重试', async () => {
  const listOrder = makeOrder('list-order', { source_document_no: 'SRC-LIST' });
  server.orders = [listOrder];
  server.details[listOrder.order_id] = makeDetail(listOrder);
  const needA = makeNeed('need-a', 'SHIP-A', 'PALLET-A');
  const needB = makeNeed('need-b', 'SHIP-B', 'PALLET-B');
  server.needs = [needA, needB];
  let attempts = 0;
  server.postHandler = (payload) => {
    attempts += 1;
    if (attempts === 1) {
      server.needs = [
        makeNeed('need-a', 'SHIP-A', 'PALLET-A', { outbound_order_id: 'another-order' }),
        makeNeed('need-b', 'SHIP-B', 'PALLET-B'),
      ];
      return Promise.resolve(jsonResponse({
        error: 'prewarehouse_outbound_conflict',
        reason: 'DAILY_NEED_ALREADY_LINKED',
        message: '日需已被其他出库单关联',
      }, 409));
    }
    const created = makeOrder('created-after-409', {
      source_document_no: payload.source_document_no,
      origin_type: 'DAILY_DELIVERY',
      daily_need_count: 1,
      daily_needs: [
        { id: needB.id, ship_no: needB.ship_no, pallet_no: needB.pallet_no, application_status: 'APPROVED' },
      ],
    });
    server.orders = [created, ...server.orders];
    server.details[created.order_id] = makeDetail(created, payload.lines);
    return Promise.resolve(jsonResponse(server.details[created.order_id], 201));
  };

  render(routerTree());
  await waitForInitialList('SRC-LIST');
  const dialog = await openCreate();
  await openNeedsPicker(dialog);
  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-create-need-need-a'));
  const lines = within(dialog).getAllByTestId('prewarehouse-outbound-create-line');
  fillLine(lines[0], { ship: 'SHIP-A', pallet: 'PALLET-A', quantity: '1.5' });
  const dailyBefore = dailyCalls.length;
  const listBefore = listCalls.length;

  fireEvent.click(screen.getByRole('button', { name: '创建出库单' }));
  const errorBox = await within(dialog).findByTestId('prewarehouse-outbound-create-error');
  expect(errorBox).toHaveTextContent('所选日需已被其他出库单关联');
  expect(errorBox).toHaveTextContent('日需已被其他出库单关联');
  expect(errorBox).toHaveTextContent('已刷新可关联日需与出库列表');

  await waitFor(() => expect(dailyCalls.length).toBeGreaterThan(dailyBefore));
  await waitFor(() => expect(listCalls.length).toBeGreaterThan(listBefore));
  await waitFor(() => expect(screen.getByRole('button', { name: '创建出库单' })).toBeEnabled());
  expect(within(dialog).getByLabelText('船号')).toHaveValue('SHIP-A');
  expect(within(dialog).getByLabelText('托盘号（可选）')).toHaveValue('PALLET-A');
  expect(within(dialog).getByLabelText(/需求数量/)).toHaveValue('1.5');
  expect(within(dialog).getByTestId('prewarehouse-outbound-create-selected-empty'))
    .toHaveTextContent('未选择日需');
  expect(within(dialog).queryByTestId('prewarehouse-outbound-create-need-need-a')).toBeNull();
  expect(within(dialog).getByTestId('prewarehouse-outbound-create-need-need-b')).toBeInTheDocument();
  expect(postCalls).toHaveLength(1);
  expect(screen.getByRole('dialog', { name: '新建手工出库单' })).toBeInTheDocument();

  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-create-need-need-b'));
  fireEvent.change(within(dialog).getByLabelText('船号'), { target: { value: 'SHIP-B' } });
  fireEvent.change(within(dialog).getByLabelText('托盘号（可选）'), { target: { value: 'PALLET-B' } });
  fireEvent.click(screen.getByRole('button', { name: '创建出库单' }));
  await waitFor(() => expect(postCalls).toHaveLength(2));
  expect(postCalls[1].payload.daily_need_ids).toEqual(['need-b']);
  await screen.findByRole('dialog', { name: '出库单详情' });
});

test('F200 422 校验失败：显示后端原因与字段、刷新列表与候选、保留输入，手动重试成功后关闭浮窗', async () => {
  const listOrder = makeOrder('list-order', { source_document_no: 'SRC-LIST' });
  server.orders = [listOrder];
  server.details[listOrder.order_id] = makeDetail(listOrder);
  const needA = makeNeed('need-a', 'SHIP-A', 'PALLET-A');
  server.needs = [needA];
  let attempts = 0;
  server.postHandler = (payload) => {
    attempts += 1;
    if (attempts === 1) {
      return Promise.resolve(jsonResponse({
        error: 'prewarehouse_outbound_invalid',
        messages: [{ field: 'lines', message: '日需关联校验失败' }],
      }, 422));
    }
    const created = makeOrder('created-after-422', {
      source_document_no: 'SRC-422',
      origin_type: 'DAILY_DELIVERY',
      daily_need_count: 1,
      daily_needs: [
        { id: needA.id, ship_no: needA.ship_no, pallet_no: needA.pallet_no, application_status: 'APPROVED' },
      ],
    });
    server.orders = [created, ...server.orders];
    server.details[created.order_id] = makeDetail(created, payload.lines);
    return Promise.resolve(jsonResponse(server.details[created.order_id], 201));
  };

  render(routerTree());
  await waitForInitialList('SRC-LIST');
  const dialog = await openCreate();
  await openNeedsPicker(dialog);
  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-create-need-need-a'));
  fireEvent.change(within(dialog).getByLabelText('来源单据号（可选）'), { target: { value: 'SRC-422' } });
  const lines = within(dialog).getAllByTestId('prewarehouse-outbound-create-line');
  fillLine(lines[0], { ship: 'SHIP-A', pallet: 'PALLET-A', quantity: '2' });
  const dailyBefore = dailyCalls.length;
  const listBefore = listCalls.length;

  fireEvent.click(screen.getByRole('button', { name: '创建出库单' }));
  const errorBox = await within(dialog).findByTestId('prewarehouse-outbound-create-error');
  expect(errorBox).toHaveTextContent('日需关联校验失败');
  expect(errorBox).toHaveTextContent('字段：lines');
  expect(errorBox).toHaveTextContent('已刷新可关联日需与出库列表');
  expect(within(dialog).getByLabelText('来源单据号（可选）')).toHaveValue('SRC-422');
  expect(within(dialog).getByLabelText('船号')).toHaveValue('SHIP-A');
  expect(within(dialog).getByLabelText(/需求数量/)).toHaveValue('2');
  expect(within(dialog).getByTestId('prewarehouse-outbound-create-selected-needs'))
    .toHaveTextContent('已选日需（1）');
  expect(within(dialog).getByTestId('prewarehouse-outbound-create-need-need-a')).toBeChecked();
  await waitFor(() => expect(dailyCalls.length).toBeGreaterThan(dailyBefore));
  await waitFor(() => expect(listCalls.length).toBeGreaterThan(listBefore));
  await waitFor(() => expect(postCalls).toHaveLength(1));
  await waitFor(() => expect(screen.getByRole('button', { name: '创建出库单' })).toBeEnabled());
  expect(screen.getByRole('dialog', { name: '新建手工出库单' })).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: '创建出库单' }));
  await waitFor(() => expect(postCalls).toHaveLength(2));
  await screen.findByRole('dialog', { name: '出库单详情' });
  expect(screen.queryByRole('dialog', { name: '新建手工出库单' })).toBeNull();
});

test('F200 英文界面：来源列、徽标、数量、筛选与详情来源区使用英文文案', async () => {
  await i18n.changeLanguage('en');
  const daily = makeOrder('en-daily', {
    source_document_no: 'SRC-EN-DAILY',
    origin_type: 'DAILY_DELIVERY',
    daily_need_count: 3,
    daily_needs: [
      { id: 'en-need', ship_no: 'SHIP-EN', pallet_no: 'PALLET-EN', application_status: 'APPROVED' },
    ],
  });
  const pickup = makeOrder('en-pickup', {
    source_document_no: 'SRC-EN-PICKUP',
    origin_type: 'PICKUP',
  });
  server.orders = [daily, pickup];
  server.details[daily.order_id] = makeDetail(daily);
  server.details[pickup.order_id] = makeDetail(pickup);

  render(routerTree());
  await screen.findByText('SRC-EN-DAILY');
  expect(screen.getByText('Filter by origin')).toBeInTheDocument();
  expect(screen.getByText('All origins')).toBeInTheDocument();
  expect(screen.getByTestId('prewarehouse-outbound-origin-en-daily')).toHaveTextContent('Daily delivery');
  expect(screen.getByTestId('prewarehouse-outbound-origin-count-en-daily')).toHaveTextContent('3 daily needs');
  expect(screen.getByTestId('prewarehouse-outbound-origin-en-pickup')).toHaveTextContent('Pickup');
  expect(screen.queryByTestId('prewarehouse-outbound-origin-count-en-pickup')).toBeNull();

  fireEvent.click(within(rowFor('en-daily')).getByRole('button', { name: 'View details' }));
  const dialog = await screen.findByRole('dialog', { name: 'Outbound order details' });
  expect(await within(dialog).findByTestId('prewarehouse-outbound-detail-origin'))
    .toHaveTextContent('Daily delivery');
  const originSection = within(dialog).getByTestId('prewarehouse-outbound-origin');
  expect(within(originSection).getByText('Origin and linked daily needs')).toBeInTheDocument();
  expect(within(originSection).getByTestId('prewarehouse-outbound-daily-need'))
    .toHaveTextContent('Approved');

  fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
  fireEvent.click(screen.getByRole('button', { name: 'New outbound order' }));
  const createDialog = await screen.findByRole('dialog', { name: 'New manual outbound order' });
  expect(within(createDialog).getByText('Origin / linked daily needs')).toBeInTheDocument();
  expect(within(createDialog).getByTestId('prewarehouse-outbound-create-needs-toggle'))
    .toHaveTextContent('Select linked daily needs');
});

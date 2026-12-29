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

const authState = vi.hoisted(() => ({ user: null }));
vi.mock('../auth.jsx', () => ({
  useAuth: () => ({ user: authState.user }),
}));

import i18n from '../i18n/index.js';
import { api } from '../api.js';
import ShipyardPrewarehouseInboundExceptions from '../pages/ShipyardPrewarehouseInboundExceptions.jsx';

const ROUTE = '/shipyard-prewarehouse/inbound-exceptions';
const BASE = '/shipyard/prewarehouse/inbound-exceptions';
const ID_ARR = '11111111-1111-4111-8111-111111111111';
const ID_SHORT = '22222222-2222-4222-8222-222222222222';
const ID_OVER = '33333333-3333-4333-8333-333333333333';
const ID_UNEXP = '44444444-4444-4444-8444-444444444444';
const ID_PROC_REASSIGN = '55555555-5555-4555-8555-555555555555';
const ID_PROC_RETURN = '66666666-6666-4666-8666-666666666666';
const ID_UNEXP_NO_CANDIDATE = '77777777-7777-4777-8777-777777777777';
const DEFAULT_WAREHOUSES = [1, 2];

let server;
let getCalls;
let postCalls;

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

function listCalls() {
  return getCalls.filter(({ path }) => urlParts(path).pathname === BASE);
}

function detailCalls(exceptionId) {
  return getCalls.filter(({ path }) => {
    const pathname = urlParts(path).pathname;
    return pathname === `${BASE}/${encodeURIComponent(exceptionId)}`;
  });
}

function queryParams(path) {
  return urlParts(path).searchParams;
}

function objectFields(detail) {
  const kind = detail.target_kind;
  return {
    target_kind: kind,
    ship_no: detail.ship_no,
    pallet_no: kind === 'PALLET' ? detail.pallet_no : null,
    drawing_no: kind === 'DRAWING' ? detail.drawing_no : null,
    item_name: kind === 'MANUAL' ? detail.item_name : detail.item_name ?? null,
    material_spec: detail.material_spec,
  };
}

function makeSource(detail, index = 1) {
  return {
    source_kind: 'IMPORT_LINE',
    line_kind: detail.target_kind,
    line_id: `source-line-${detail.exception_id.slice(0, 8)}-${index}`,
    import_id: `import-${detail.exception_id.slice(0, 8)}`,
    source_row_no: index + 2,
    delivery_note_no: detail.delivery_note_no,
    ...objectFields(detail),
    listed_quantity: detail.expected_quantity,
    effective_quantity: detail.expected_quantity,
  };
}

function makeReceipt(detail) {
  return {
    receipt_id: `receipt-${detail.exception_id.slice(0, 8)}`,
    event_id: `event-${detail.exception_id.slice(0, 8)}`,
    ...objectFields(detail),
    actual_quantity: detail.actual_quantity,
    actual_storage_location: 'A-01-01',
  };
}

function makeDetail(exceptionId, overrides = {}) {
  const base = {
    exception_id: exceptionId,
    case_id: `case-${exceptionId.slice(0, 8)}`,
    session_id: `session-${exceptionId.slice(0, 8)}`,
    delivery_note_no: `DN-${exceptionId.slice(0, 4)}`,
    type: 'NOT_ARRIVED',
    status: 'OPEN',
    target_kind: 'PALLET',
    ship_no: 'H-188',
    pallet_no: 'P-188',
    drawing_no: null,
    item_name: '物资甲',
    material_spec: '规格甲',
    expected_quantity: '10.0000',
    actual_quantity: '0.0000',
    difference_quantity: '-10.0000',
    resolution: null,
    source_delivery_note_no: null,
    target_delivery_note_no: null,
    note: null,
    generated_at: '2026-12-28T09:00:00',
    resolved_by: null,
    resolved_at: null,
    source_refs: [],
    receipt_refs: [],
    transfer: null,
    return: null,
    reassign_candidates: [],
    ...overrides,
  };
  if (!Object.hasOwn(overrides, 'source_refs') && Number(base.expected_quantity) > 0) {
    base.source_refs = [makeSource(base)];
  }
  if (!Object.hasOwn(overrides, 'receipt_refs') && Number(base.actual_quantity) > 0) {
    base.receipt_refs = [makeReceipt(base)];
  }
  return base;
}

function transferFor(detail, action, payload) {
  return {
    transfer_id: `transfer-${detail.exception_id.slice(0, 8)}`,
    kind: action,
    source_exception_id: detail.exception_id,
    from_delivery_note_no: action === 'REASSIGN'
      ? payload.source_delivery_note_no
      : detail.delivery_note_no,
    to_delivery_note_no: action === 'REASSIGN'
      ? detail.delivery_note_no
      : payload.target_delivery_note_no,
    ...objectFields(detail),
    quantity: detail.difference_quantity.startsWith('-')
      ? detail.difference_quantity.slice(1)
      : detail.difference_quantity,
    created_by: 'manager1',
    created_at: '2026-12-28T11:20:00',
  };
}

function returnFor(detail, payload) {
  return {
    return_id: `return-${detail.exception_id.slice(0, 8)}`,
    source_exception_id: detail.exception_id,
    delivery_note_no: detail.delivery_note_no,
    ...objectFields(detail),
    quantity: detail.type === 'OVER'
      ? detail.difference_quantity
      : detail.actual_quantity,
    returned_by: 'manager1',
    returned_at: '2026-12-28T11:20:00',
    note: payload.note ?? null,
  };
}

function completeInServer(exceptionId, payload, status = 200, extra = {}) {
  const current = server.details[exceptionId];
  const action = payload.action;
  const next = {
    ...current,
    status: 'PROCESSED',
    resolution: action,
    note: payload.note ?? null,
    resolved_by: 'manager1',
    resolved_at: '2026-12-28T11:20:00',
    source_delivery_note_no: action === 'REASSIGN'
      ? payload.source_delivery_note_no
      : action === 'RESHIP'
        ? current.delivery_note_no
        : current.source_delivery_note_no,
    target_delivery_note_no: action === 'RESHIP'
      ? payload.target_delivery_note_no
      : null,
    transfer: action === 'RESHIP' || action === 'REASSIGN'
      ? transferFor(current, action, payload)
      : null,
    return: action === 'RETURN' ? returnFor(current, payload) : null,
    reassign_candidates: [],
    ...extra,
  };
  server.details[exceptionId] = next;
  return okJson(next, status);
}

function sourceTransferRef(detail) {
  return {
    source_kind: 'EXPECTED_TRANSFER',
    transfer_id: `transfer-${detail.exception_id.slice(0, 8)}`,
    kind: 'REASSIGN',
    source_exception_id: 'source-exception-188',
    from_delivery_note_no: 'DN-SOURCE-1',
    to_delivery_note_no: detail.delivery_note_no,
    quantity: detail.actual_quantity,
    created_by: 'manager2',
    created_at: '2026-12-28T10:20:00',
  };
}

const DETAIL_ARR = makeDetail(ID_ARR, {
  delivery_note_no: 'DN-ARR-001',
  type: 'NOT_ARRIVED',
  expected_quantity: '10.0000',
  actual_quantity: '0.0000',
  difference_quantity: '-10.0000',
});

const DETAIL_SHORT = makeDetail(ID_SHORT, {
  delivery_note_no: 'DN-SHORT-002',
  type: 'SHORT',
  ship_no: 'H-SHORT',
  pallet_no: 'P-SHORT',
  item_name: '少收物资',
  material_spec: '规格乙',
  expected_quantity: '10.0000',
  actual_quantity: '7.0000',
  difference_quantity: '-3.0000',
});

const DETAIL_OVER = makeDetail(ID_OVER, {
  delivery_note_no: 'DN-OVER-003',
  type: 'OVER',
  target_kind: 'DRAWING',
  ship_no: 'H-OVER',
  pallet_no: null,
  drawing_no: 'D-OVER-003',
  item_name: '图号物资',
  material_spec: '规格丙',
  expected_quantity: '5.0000',
  actual_quantity: '8.0000',
  difference_quantity: '3.0000',
});

const DETAIL_UNEXP = makeDetail(ID_UNEXP, {
  delivery_note_no: 'DN-UNEXP-004',
  type: 'UNEXPECTED',
  target_kind: 'MANUAL',
  ship_no: 'H-UNEXP',
  pallet_no: null,
  drawing_no: null,
  item_name: '计划外物资',
  material_spec: '规格丁',
  expected_quantity: '0.0000',
  actual_quantity: '3.5000',
  difference_quantity: '3.5000',
  source_refs: [],
  reassign_candidates: [
    { delivery_note_no: 'DN-SOURCE-1', available_quantity: '5.0000' },
    { delivery_note_no: 'DN-SOURCE-2', available_quantity: '2.2500' },
  ],
});

const DETAIL_UNEXP_NO_CANDIDATE = makeDetail(ID_UNEXP_NO_CANDIDATE, {
  delivery_note_no: 'DN-UNEXP-NOCAND',
  type: 'UNEXPECTED',
  target_kind: 'MANUAL',
  ship_no: 'H-UNEXP2',
  pallet_no: null,
  drawing_no: null,
  item_name: '无候选物资',
  material_spec: null,
  expected_quantity: '0.0000',
  actual_quantity: '2.0000',
  difference_quantity: '2.0000',
  source_refs: [],
  reassign_candidates: [],
});

function makeProcessedReassignDetail() {
  const base = makeDetail(ID_PROC_REASSIGN, {
    delivery_note_no: 'DN-UNEXP-004-DONE',
    type: 'UNEXPECTED',
    status: 'PROCESSED',
    target_kind: 'MANUAL',
    ship_no: 'H-UNEXP',
    pallet_no: null,
    drawing_no: null,
    item_name: '计划外物资',
    material_spec: '规格丁',
    expected_quantity: '0.0000',
    actual_quantity: '2.0000',
    difference_quantity: '2.0000',
    resolution: 'REASSIGN',
    source_delivery_note_no: 'DN-SOURCE-1',
    note: '已转单处理',
    generated_at: '2026-12-28T09:10:00',
    resolved_by: 'manager2',
    resolved_at: '2026-12-28T10:30:00',
    reassign_candidates: [],
    source_refs: [],
  });
  base.source_refs = [sourceTransferRef(base)];
  base.transfer = {
    transfer_id: `transfer-${ID_PROC_REASSIGN.slice(0, 8)}`,
    kind: 'REASSIGN',
    source_exception_id: 'source-exception-188',
    from_delivery_note_no: 'DN-SOURCE-1',
    to_delivery_note_no: base.delivery_note_no,
    ...objectFields(base),
    quantity: '2.0000',
    created_by: 'manager2',
    created_at: '2026-12-28T10:30:00',
  };
  return base;
}

function makeProcessedReturnDetail() {
  const base = makeDetail(ID_PROC_RETURN, {
    delivery_note_no: 'DN-OVER-DONE-006',
    type: 'OVER',
    status: 'PROCESSED',
    ship_no: 'H-RETURN',
    pallet_no: 'P-RETURN',
    item_name: '退回物资',
    material_spec: '规格戊',
    expected_quantity: '5.0000',
    actual_quantity: '8.0000',
    difference_quantity: '3.0000',
    resolution: 'RETURN',
    note: '超收退回完成',
    generated_at: '2026-12-28T09:20:00',
    resolved_by: 'manager3',
    resolved_at: '2026-12-28T10:40:00',
    reassign_candidates: [],
  });
  base.return = {
    return_id: `return-${ID_PROC_RETURN.slice(0, 8)}`,
    source_exception_id: ID_PROC_RETURN,
    delivery_note_no: base.delivery_note_no,
    ...objectFields(base),
    quantity: '3.0000',
    returned_by: 'manager3',
    returned_at: '2026-12-28T10:40:00',
    note: '超收退回完成',
  };
  return base;
}

function resetServer() {
  const details = {
    [ID_ARR]: DETAIL_ARR,
    [ID_SHORT]: DETAIL_SHORT,
    [ID_OVER]: DETAIL_OVER,
    [ID_UNEXP]: DETAIL_UNEXP,
    [ID_PROC_REASSIGN]: makeProcessedReassignDetail(),
    [ID_PROC_RETURN]: makeProcessedReturnDetail(),
  };
  server = {
    ids: [ID_ARR, ID_SHORT, ID_OVER, ID_UNEXP, ID_PROC_REASSIGN, ID_PROC_RETURN],
    details,
    listFailureCount: 0,
    listHandler: null,
    detailHandler: null,
    resolveHandler: null,
  };
  getCalls = [];
  postCalls = [];
}

function putDetail(detail) {
  if (!server.details[detail.exception_id]) server.ids.push(detail.exception_id);
  server.details[detail.exception_id] = detail;
}

function takeListFailure() {
  if (server.listFailureCount <= 0) return false;
  server.listFailureCount -= 1;
  return true;
}

function handleGet(path, options) {
  getCalls.push({ path, options });
  const url = urlParts(path);
  if (url.pathname === BASE) {
    if (server.listHandler) {
      const custom = server.listHandler(url, path);
      if (custom !== undefined) return custom;
    }
    if (takeListFailure()) return errorJson({ error: 'temporary_failure' }, 500);
    const status = url.searchParams.get('status');
    const type = url.searchParams.get('type');
    const deliveryNote = url.searchParams.get('delivery_note_no');
    const limit = Number(url.searchParams.get('limit') || '0');
    const offset = Number(url.searchParams.get('offset') || '0');
    const all = server.ids
      .map((id) => server.details[id])
      .filter(Boolean)
      .filter((item) => !status || item.status === status)
      .filter((item) => !type || item.type === type)
      .filter((item) => !deliveryNote || item.delivery_note_no === deliveryNote);
    return okJson({
      items: all.slice(offset, offset + limit),
      total: all.length,
    });
  }
  if (url.pathname.startsWith(`${BASE}/`)) {
    const exceptionId = decodeURIComponent(url.pathname.slice(BASE.length + 1));
    if (server.detailHandler) {
      const custom = server.detailHandler(exceptionId, url);
      if (custom !== undefined) return custom;
    }
    const detail = server.details[exceptionId];
    if (!detail) return errorJson({ error: 'not_found' }, 404);
    return okJson(detail);
  }
  throw new Error(`Unexpected api.get call: ${path}`);
}

function handlePost(path, payload) {
  postCalls.push({ path, payload });
  const prefix = `${BASE}/`;
  if (!path.startsWith(prefix) || !path.endsWith('/resolve')) {
    throw new Error(`Unexpected api.post call: ${path}`);
  }
  const exceptionId = decodeURIComponent(path.slice(prefix.length, -'/resolve'.length));
  if (!server.resolveHandler) {
    throw new Error(`Unexpected api.post call: ${path}`);
  }
  return server.resolveHandler(exceptionId, payload);
}

function routerTree() {
  return (
    <MemoryRouter initialEntries={[ROUTE]}>
      <Routes>
        <Route path={ROUTE} element={<ShipyardPrewarehouseInboundExceptions />} />
      </Routes>
    </MemoryRouter>
  );
}

function rowFor(text) {
  return screen.queryAllByText(text)
    .map((node) => node.closest('tr'))
    .find(Boolean);
}

async function waitForListDone() {
  await waitFor(() => expect(listCalls().length).toBeGreaterThan(0));
  await waitFor(() => expect(screen.queryByTestId('inbound-exceptions-loading')).toBeNull());
}

async function openDetailByDelivery(deliveryNoteNo, buttonName = '查看详情') {
  await waitForListDone();
  await waitFor(() => expect(rowFor(deliveryNoteNo)).toBeTruthy());
  fireEvent.click(
    within(rowFor(deliveryNoteNo)).getByRole('button', { name: buttonName }),
  );
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByTestId('inbound-exceptions-detail-content');
  return dialog;
}

async function openActionByDelivery(deliveryNoteNo, action) {
  const detailDialog = await openDetailByDelivery(deliveryNoteNo);
  const button = within(detailDialog).getByTestId(`inbound-exceptions-action-${action}`);
  fireEvent.click(button);
  const submit = await screen.findByTestId('inbound-exceptions-action-submit');
  return {
    detailDialog,
    actionDialog: submit.closest('.modal'),
    submit,
    button,
  };
}

function actionButtons(root) {
  const section = within(root).getByTestId('inbound-exceptions-detail-actions');
  return Array.from(section.querySelectorAll('[data-testid^="inbound-exceptions-action-"]'))
    .map((node) => node.getAttribute('data-testid').replace('inbound-exceptions-action-', ''));
}

beforeEach(async () => {
  vi.clearAllMocks();
  resetServer();
  warehouseState.warehouseId = 1;
  authState.user = {
    role: 'SHIPYARD_MANAGER',
    allowed_pages: ['inbound'],
    warehouse_ids: DEFAULT_WAREHOUSES,
  };
  window.localStorage.clear();
  api.get.mockImplementation(handleGet);
  api.post.mockImplementation(handlePost);
  await i18n.changeLanguage('zh-CN');
});

afterEach(() => {
  cleanup();
});

test('F188 无页面权限、未选仓、越权仓都不请求也不展示异常数据', async () => {
  authState.user = {
    role: 'VIEWER',
    allowed_pages: ['shipyard-outbound'],
    warehouse_ids: [1],
  };
  render(routerTree());
  expect(await screen.findByText('当前账号没有入库异常页面权限 → 请联系管理员。'))
    .toBeInTheDocument();
  expect(api.get).not.toHaveBeenCalled();
  expect(screen.queryByRole('table')).toBeNull();

  cleanup();
  authState.user = {
    role: 'SHIPYARD_MANAGER',
    allowed_pages: ['inbound'],
    warehouse_ids: [1],
  };
  warehouseState.warehouseId = null;
  render(routerTree());
  expect(await screen.findByText('未选择仓库 → 请先在顶部选择仓库。')).toBeInTheDocument();
  expect(api.get).not.toHaveBeenCalled();

  cleanup();
  warehouseState.warehouseId = 1;
  authState.user = {
    role: 'SHIPYARD_MANAGER',
    allowed_pages: ['inbound'],
    warehouse_ids: [2],
  };
  render(routerTree());
  expect(await screen.findByText('当前账号无权查看该仓库的入库异常。')).toBeInTheDocument();
  expect(api.get).not.toHaveBeenCalled();
  expect(screen.queryByRole('table')).toBeNull();
});

test('F188 默认 OPEN 列表：五类列字段、数量分别格式化、无记录副作用', async () => {
  render(routerTree());
  await screen.findByText('DN-ARR-001');

  expect(listCalls()).toHaveLength(1);
  expect(listCalls()[0].path).toBe(
    `${BASE}?warehouse_id=1&limit=50&offset=0&status=OPEN`,
  );
  expect(screen.getAllByRole('columnheader').map((node) => node.textContent)).toEqual([
    '送货单号',
    '异常类型',
    '对象 / 船号',
    '品名 / 规格',
    '预期数量',
    '实收数量',
    '差额',
    '状态',
    '操作',
  ]);

  const arrived = rowFor('DN-ARR-001');
  expect(arrived).toHaveTextContent('该到未到');
  expect(arrived).toHaveTextContent('托盘 · P-188');
  expect(arrived).toHaveTextContent('H-188');
  expect(arrived).toHaveTextContent('物资甲');
  expect(arrived).toHaveTextContent('规格甲');
  expect(arrived).toHaveTextContent('10');
  expect(arrived).toHaveTextContent('0');
  expect(arrived).toHaveTextContent('-10');
  expect(arrived).not.toHaveTextContent('10.0000');
  expect(arrived).toHaveTextContent('待处理');
  expect(screen.getByText('DN-UNEXP-004')).toBeInTheDocument();
  expect(screen.queryByText('DN-OVER-DONE-006')).toBeNull();
  expect(api.post).not.toHaveBeenCalled();
});

test('F188 已处理仍在 PROCESSED 可查；详情只读并显示退回关联', async () => {
  render(routerTree());
  await waitForListDone();
  expect(screen.queryByText('DN-OVER-DONE-006')).toBeNull();

  fireEvent.click(screen.getByTestId('inbound-exceptions-status-PROCESSED'));
  await screen.findByText('DN-OVER-DONE-006');
  const lastList = listCalls().at(-1);
  expect(queryParams(lastList.path).get('status')).toBe('PROCESSED');
  expect(queryParams(lastList.path).get('offset')).toBe('0');
  expect(rowFor('DN-OVER-DONE-006')).toHaveTextContent('已处理');
  expect(rowFor('DN-OVER-DONE-006')).toHaveTextContent('退回');
  expect(rowFor('DN-OVER-DONE-006')).toHaveTextContent('3');
  expect(screen.queryByText('DN-ARR-001')).toBeNull();

  const detail = await openDetailByDelivery('DN-OVER-DONE-006');
  expect(within(detail).getByTestId('inbound-exceptions-processed-hint'))
    .toHaveTextContent('该异常已处理，仅可查看记录，不能重新处理或撤销。');
  expect(actionButtons(detail)).toEqual([]);
  expect(within(detail).queryByTestId('inbound-exceptions-action-ACCEPT_STOCK')).toBeNull();
  const returnSection = within(detail).getByTestId('inbound-exceptions-return');
  expect(returnSection).toHaveTextContent('return-66666666');
  expect(returnSection).toHaveTextContent('DN-OVER-DONE-006');
  expect(returnSection).toHaveTextContent('3');
  expect(returnSection).toHaveTextContent('manager3');
  expect(returnSection).toHaveTextContent('2026-12-28 10:40');
  expect(returnSection).toHaveTextContent('超收退回完成');

  fireEvent.click(within(detail).getByRole('button', { name: '关闭', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.click(screen.getByTestId('inbound-exceptions-status-OPEN'));
  await screen.findByText('DN-ARR-001');
  expect(screen.queryByText('DN-OVER-DONE-006')).toBeNull();
});

test('F188 类型、送货单号、状态、仓库筛选都回第一页；50 分页与 total', async () => {
  server.ids = [];
  server.details = {};
  for (let index = 0; index < 60; index += 1) {
    const delivery = `DN-PAGE-${String(index).padStart(2, '0')}`;
    putDetail(makeDetail(`page-${index}`, {
      delivery_note_no: delivery,
      type: index % 2 === 0 ? 'NOT_ARRIVED' : 'SHORT',
      expected_quantity: '4.0000',
      actual_quantity: index % 2 === 0 ? '0.0000' : '3.0000',
      difference_quantity: index % 2 === 0 ? '-4.0000' : '-1.0000',
      source_refs: [],
      receipt_refs: [],
    }));
  }
  const view = render(routerTree());
  await screen.findByText('DN-PAGE-00');
  expect(screen.getAllByRole('button', { name: '查看详情' })).toHaveLength(50);
  expect(screen.getByText('第 1 / 2 页（共 60 条）')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await screen.findByText('DN-PAGE-50');
  expect(queryParams(listCalls().at(-1).path).get('offset')).toBe('50');
  expect(screen.getAllByRole('button', { name: '查看详情' })).toHaveLength(10);

  fireEvent.change(screen.getByLabelText('异常类型'), { target: { value: 'SHORT' } });
  await waitFor(() => {
    const last = listCalls().at(-1);
    expect(queryParams(last.path).get('type')).toBe('SHORT');
    expect(queryParams(last.path).get('offset')).toBe('0');
  });
  await screen.findByText('DN-PAGE-01');
  expect(screen.queryByText('DN-PAGE-00')).toBeNull();

  fireEvent.change(screen.getByLabelText('送货单号'), { target: { value: ' DN-PAGE-51 ' } });
  fireEvent.click(screen.getByRole('button', { name: '筛选' }));
  await waitFor(() => {
    const last = listCalls().at(-1);
    expect(queryParams(last.path).get('delivery_note_no')).toBe('DN-PAGE-51');
    expect(queryParams(last.path).get('offset')).toBe('0');
  });
  await screen.findByText('DN-PAGE-51');
  expect(screen.getAllByRole('button', { name: '查看详情' })).toHaveLength(1);

  fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
  await waitFor(() => {
    const last = listCalls().at(-1);
    expect(queryParams(last.path).get('type')).toBeNull();
    expect(queryParams(last.path).get('delivery_note_no')).toBeNull();
    expect(queryParams(last.path).get('offset')).toBe('0');
  });
  await screen.findByText('DN-PAGE-00');

  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await screen.findByText('DN-PAGE-50');
  warehouseState.warehouseId = 2;
  view.rerender(routerTree());
  await waitFor(() => {
    const last = listCalls().at(-1);
    expect(queryParams(last.path).get('warehouse_id')).toBe('2');
    expect(queryParams(last.path).get('offset')).toBe('0');
    expect(queryParams(last.path).get('type')).toBeNull();
    expect(queryParams(last.path).get('delivery_note_no')).toBeNull();
    expect(queryParams(last.path).get('status')).toBe('OPEN');
  });
  await screen.findByText('DN-PAGE-00');
});

test('F188 列表失败可重试，空筛选无匹配与自然空态独立', async () => {
  server.listFailureCount = 1;
  render(routerTree());
  await waitForListDone();
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('入库异常加载失败 → 请点击「重试」再试。');
  expect(screen.queryByRole('table')).toBeNull();

  fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
  await screen.findByText('DN-ARR-001');

  fireEvent.change(screen.getByLabelText('送货单号'), { target: { value: 'NO-SUCH-DN' } });
  fireEvent.click(screen.getByRole('button', { name: '筛选' }));
  expect(await screen.findByText('当前筛选下没有匹配的入库异常。')).toBeInTheDocument();
  expect(screen.queryByRole('table')).not.toBeNull();

  cleanup();
  resetServer();
  api.get.mockImplementation(handleGet);
  server.ids = [];
  server.details = {};
  render(routerTree());
  expect(await screen.findByText('当前仓库暂无待处理入库异常。')).toBeInTheDocument();
  expect(api.post).not.toHaveBeenCalled();
});

test('F188 详情显示头、四类说明、数量对象、来源行/实际 receipt 引用及处理信息', async () => {
  const detail = await (async () => {
    render(routerTree());
    return openDetailByDelivery('DN-ARR-001');
  })();
  expect(within(detail).getByText('异常概况')).toBeInTheDocument();
  expect(within(detail).getByText(
    '该到未到：清单有预期，但本次实际实收为 0。',
  )).toBeInTheDocument();
  expect(within(detail).getByText('异常 ID').closest('.prewarehouse-detail-field'))
    .toHaveTextContent(ID_ARR);
  expect(within(detail).getByText('异常批次 ID').closest('.prewarehouse-detail-field'))
    .toHaveTextContent('case-11111111');
  expect(within(detail).getByText('清点会话 ID').closest('.prewarehouse-detail-field'))
    .toHaveTextContent('session-11111111');
  expect(within(detail).getByText('生成时间').closest('.prewarehouse-detail-field'))
    .toHaveTextContent('2026-12-28 09:00');

  const source = within(detail).getByTestId('inbound-exceptions-source-ref');
  expect(source).toHaveTextContent('导入来源行');
  expect(source).toHaveTextContent(`source-line-11111111-1`);
  expect(source).toHaveTextContent('import-11111111');
  expect(source).toHaveTextContent('3');
  expect(source).toHaveTextContent('清单数量');
  expect(source).toHaveTextContent('有效预期数量');
  expect(within(detail).getByText('无实际实收引用。')).toBeInTheDocument();
  expect(within(detail).getByTestId('inbound-exceptions-transfer'))
    .toHaveTextContent('无补发或转单关联。');

  fireEvent.click(within(detail).getByRole('button', { name: '关闭', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  const over = await openDetailByDelivery('DN-OVER-003');
  const receipt = within(over).getByTestId('inbound-exceptions-receipt-ref');
  expect(receipt).toHaveTextContent('receipt-33333333');
  expect(receipt).toHaveTextContent('event-33333333');
  expect(receipt).toHaveTextContent('8');
  expect(receipt).toHaveTextContent('A-01-01');
  expect(within(over).getByText('超收：同一对象与规格的实收数量多于预期。'))
    .toBeInTheDocument();
});

test('F188 已处理转单详情的来源引用与 transfer 关联仍可回查', async () => {
  render(routerTree());
  await waitForListDone();
  fireEvent.click(screen.getByTestId('inbound-exceptions-status-PROCESSED'));
  const detail = await openDetailByDelivery('DN-UNEXP-004-DONE');
  const source = within(detail).getByTestId('inbound-exceptions-source-ref');
  expect(source).toHaveTextContent('补发 / 转单预期');
  expect(source).toHaveTextContent('DN-SOURCE-1');
  expect(source).toHaveTextContent('DN-UNEXP-004-DONE');
  expect(source).toHaveTextContent('transfer-55555555');
  const transfer = within(detail).getByTestId('inbound-exceptions-transfer');
  expect(transfer).toHaveTextContent('transfer-55555555');
  expect(transfer).toHaveTextContent('DN-SOURCE-1');
  expect(transfer).toHaveTextContent('DN-UNEXP-004-DONE');
  expect(transfer).toHaveTextContent('2');
  expect(transfer).toHaveTextContent('manager2');
  expect(within(detail).getByTestId('inbound-exceptions-return'))
    .toHaveTextContent('无退回关联。');
  expect(actionButtons(detail)).toEqual([]);
});

test('F188 四类只显示各自合法动作；处置弹窗数量固定不可编辑', async () => {
  const cases = [
    ['DN-ARR-001', ['RESHIP', 'CANCEL']],
    ['DN-SHORT-002', ['RESHIP', 'ACCEPT_SHORT']],
    ['DN-OVER-003', ['RETURN', 'ACCEPT_STOCK']],
    ['DN-UNEXP-004', ['REASSIGN', 'ADD_EXPECTED', 'RETURN']],
  ];
  for (const [delivery, expected] of cases) {
    cleanup();
    render(routerTree());
    const detail = await openDetailByDelivery(delivery);
    expect(actionButtons(detail)).toEqual(expected);
    const firstAction = expected[0];
    const button = within(detail).getByTestId(`inbound-exceptions-action-${firstAction}`);
    expect(button).toBeEnabled();
    fireEvent.click(button);
    const submit = await screen.findByTestId('inbound-exceptions-action-submit');
    const actionDialog = submit.closest('.modal');
    expect(within(actionDialog).getByText(
      '数量来自异常行固定快照，不能在本次处置中修改。',
    )).toBeInTheDocument();
    expect(within(actionDialog).queryAllByRole('spinbutton')).toHaveLength(0);
    if (delivery === 'DN-UNEXP-004') {
      const select = within(actionDialog).getByLabelText('来源送货单号');
      expect(select.tagName).toBe('SELECT');
      expect(Array.from(select.options).map((option) => option.value)).toEqual([
        '',
        'DN-SOURCE-1',
        'DN-SOURCE-2',
      ]);
      expect(within(actionDialog).queryByRole('textbox', { name: '来源送货单号' })).toBeNull();
    }
    fireEvent.click(within(actionDialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByTestId('inbound-exceptions-action-submit')).toBeNull());
    expect(api.post).not.toHaveBeenCalled();
  }
});

test('F188 写角色按 PREWAREHOUSE_DRAWING_COUNT_WRITE_ROLES + ADMIN；只读无动作', async () => {
  for (const role of ['ADMIN', 'SHIPYARD_MANAGER', 'RECEIVER']) {
    cleanup();
    authState.user = {
      role,
      allowed_pages: ['inbound'],
      warehouse_ids: [1],
    };
    render(routerTree());
    const detail = await openDetailByDelivery('DN-ARR-001');
    expect(within(detail).getByTestId('inbound-exceptions-action-RESHIP')).toBeEnabled();
  }
  cleanup();
  authState.user = {
    role: 'VIEWER',
    allowed_pages: ['inbound'],
    warehouse_ids: [1],
  };
  render(routerTree());
  const detail = await openDetailByDelivery('DN-ARR-001');
  expect(actionButtons(detail)).toEqual([]);
  expect(within(detail).getByTestId('inbound-exceptions-readonly-hint'))
    .toHaveTextContent('当前账号只读，不能提交处置。');
  expect(api.post).not.toHaveBeenCalled();
});

test('F188 无 reassign_candidates 时 REASSIGN 禁用，ADD_EXPECTED/RETURN 仍可打开', async () => {
  putDetail(DETAIL_UNEXP_NO_CANDIDATE);
  render(routerTree());
  const detail = await openDetailByDelivery('DN-UNEXP-NOCAND');
  expect(actionButtons(detail)).toEqual(['REASSIGN', 'ADD_EXPECTED', 'RETURN']);
  expect(within(detail).getByTestId('inbound-exceptions-action-REASSIGN')).toBeDisabled();
  expect(within(detail).getByTestId('inbound-exceptions-action-ADD_EXPECTED')).toBeEnabled();
  expect(within(detail).getByTestId('inbound-exceptions-action-RETURN')).toBeEnabled();
  expect(within(detail).getByTestId('inbound-exceptions-no-candidates'))
    .toHaveTextContent('暂无可转入的其他未关闭送货单来源');

  fireEvent.click(within(detail).getByTestId('inbound-exceptions-action-ADD_EXPECTED'));
  const submit = await screen.findByTestId('inbound-exceptions-action-submit');
  expect(screen.queryByLabelText('来源送货单号')).toBeNull();
  fireEvent.click(within(submit.closest('.modal')).getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByTestId('inbound-exceptions-action-submit')).toBeNull());
});

test('F188 RESHIP 取消不发、本地 trim/空/同单/超长校验，201 成功刷新并移入已处理', async () => {
  let captured;
  server.resolveHandler = (exceptionId, payload) => {
    captured = { exceptionId, payload };
    return completeInServer(exceptionId, payload, 201);
  };
  render(routerTree());
  const { detailDialog, actionDialog } = await openActionByDelivery('DN-ARR-001', 'RESHIP');

  fireEvent.change(within(actionDialog).getByLabelText('目标送货单号'), {
    target: { value: 'DN-TEMP-001' },
  });
  fireEvent.click(within(actionDialog).getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByTestId('inbound-exceptions-action-submit')).toBeNull());
  expect(api.post).not.toHaveBeenCalled();

  fireEvent.click(within(detailDialog).getByTestId('inbound-exceptions-action-RESHIP'));
  const submit = await screen.findByTestId('inbound-exceptions-action-submit');
  const dialog = submit.closest('.modal');
  const targetInput = within(dialog).getByLabelText('目标送货单号');
  expect(targetInput).toHaveValue('');

  fireEvent.click(submit);
  expect(await within(dialog).findByTestId('inbound-exceptions-action-error'))
    .toHaveTextContent('请填写目标送货单号。');
  expect(targetInput).toHaveAttribute('aria-invalid', 'true');
  expect(api.post).not.toHaveBeenCalled();

  fireEvent.change(targetInput, { target: { value: 'DN-ARR-001' } });
  fireEvent.click(submit);
  expect(await within(dialog).findByTestId('inbound-exceptions-action-error'))
    .toHaveTextContent('目标送货单号不能与当前送货单相同。');
  expect(api.post).not.toHaveBeenCalled();

  fireEvent.change(targetInput, { target: { value: 'x'.repeat(129) } });
  fireEvent.click(submit);
  expect(await within(dialog).findByTestId('inbound-exceptions-action-error'))
    .toHaveTextContent('目标送货单号不能超过 128 个字符。');
  expect(api.post).not.toHaveBeenCalled();

  fireEvent.change(targetInput, { target: { value: '  DN-NEXT-001  ' } });
  fireEvent.change(within(dialog).getByLabelText('备注（可选，≤500 字）'), {
    target: { value: '  补发下一批  ' },
  });
  fireEvent.click(submit);
  await waitFor(() => expect(postCalls).toHaveLength(1));
  expect(captured).toEqual({
    exceptionId: ID_ARR,
    payload: {
      client_request_id: expect.any(String),
      action: 'RESHIP',
      target_delivery_note_no: 'DN-NEXT-001',
      note: '补发下一批',
    },
  });
  expect(Object.keys(captured.payload).sort()).toEqual([
    'action',
    'client_request_id',
    'note',
    'target_delivery_note_no',
  ]);
  expect(postCalls[0].path).toBe(`${BASE}/${ID_ARR}/resolve`);
  expect(captured.payload.client_request_id.length).toBeLessThanOrEqual(255);

  await waitFor(() => expect(screen.queryByTestId('inbound-exceptions-action-submit')).toBeNull());
  expect(within(detailDialog).getByTestId('inbound-exceptions-processed-hint'))
    .toBeInTheDocument();
  expect(actionButtons(detailDialog)).toEqual([]);
  const transfer = within(detailDialog).getByTestId('inbound-exceptions-transfer');
  expect(transfer).toHaveTextContent('DN-NEXT-001');
  expect(transfer).toHaveTextContent('补发');
  expect(within(detailDialog).getByText('补发下一批')).toBeInTheDocument();
  await waitFor(() => expect(listCalls().length).toBeGreaterThanOrEqual(2));
  await waitFor(() => expect(rowFor('DN-ARR-001')).toBeUndefined());

  fireEvent.click(within(detailDialog).getByRole('button', { name: '关闭', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.click(screen.getByTestId('inbound-exceptions-status-PROCESSED'));
  await screen.findByText('DN-ARR-001');
  expect(rowFor('DN-ARR-001')).toHaveTextContent('已处理');
  fireEvent.click(within(rowFor('DN-ARR-001')).getByRole('button', { name: '查看详情' }));
  const detail = await screen.findByTestId('inbound-exceptions-detail');
  expect((await within(detail).findAllByText('补发')).length).toBeGreaterThan(0);
});

test('F188 其余六动作严格字段、200 成功、不夹带额外字段并保留关联', async () => {
  const scenarios = [
    {
      delivery: 'DN-ARR-001',
      action: 'CANCEL',
      prepare: null,
      body: { action: 'CANCEL' },
      relation: null,
    },
    {
      delivery: 'DN-SHORT-002',
      action: 'ACCEPT_SHORT',
      prepare: (dialog) => {
        fireEvent.change(within(dialog).getByLabelText('备注（可选，≤500 字）'), {
          target: { value: '  按实收确认  ' },
        });
      },
      body: { action: 'ACCEPT_SHORT', note: '按实收确认' },
      relation: null,
    },
    {
      delivery: 'DN-OVER-003',
      action: 'ACCEPT_STOCK',
      prepare: null,
      body: { action: 'ACCEPT_STOCK' },
      relation: null,
    },
    {
      delivery: 'DN-OVER-003',
      action: 'RETURN',
      prepare: null,
      body: { action: 'RETURN' },
      relation: 'return',
    },
    {
      delivery: 'DN-UNEXP-004',
      action: 'REASSIGN',
      prepare: (dialog) => {
        fireEvent.change(within(dialog).getByLabelText('来源送货单号'), {
          target: { value: 'DN-SOURCE-1' },
        });
        fireEvent.change(within(dialog).getByLabelText('备注（可选，≤500 字）'), {
          target: { value: '转单来源' },
        });
      },
      body: {
        action: 'REASSIGN',
        source_delivery_note_no: 'DN-SOURCE-1',
        note: '转单来源',
      },
      relation: 'transfer',
    },
    {
      delivery: 'DN-UNEXP-004',
      action: 'ADD_EXPECTED',
      prepare: null,
      body: { action: 'ADD_EXPECTED' },
      relation: null,
    },
    {
      delivery: 'DN-UNEXP-004',
      action: 'RETURN',
      prepare: null,
      body: { action: 'RETURN' },
      relation: 'return',
    },
  ];
  for (const scenario of scenarios) {
    cleanup();
    resetServer();
    api.get.mockImplementation(handleGet);
    api.post.mockImplementation(handlePost);
    let captured;
    server.resolveHandler = (exceptionId, payload) => {
      captured = { exceptionId, payload };
      return completeInServer(exceptionId, payload, 200);
    };
    render(routerTree());
    const { detailDialog, actionDialog } = await openActionByDelivery(
      scenario.delivery,
      scenario.action,
    );
    if (scenario.prepare) scenario.prepare(actionDialog);
    fireEvent.click(within(actionDialog).getByTestId('inbound-exceptions-action-submit'));
    await waitFor(() => expect(postCalls).toHaveLength(1));
    expect(captured.payload).toEqual({
      client_request_id: expect.any(String),
      ...scenario.body,
    });
    expect(Object.keys(captured.payload).sort()).toEqual(
      Object.keys({ client_request_id: '', ...scenario.body }).sort(),
    );
    await waitFor(() => {
      expect(screen.queryByTestId('inbound-exceptions-action-submit')).toBeNull();
    });
    expect(within(detailDialog).getByTestId('inbound-exceptions-processed-hint'))
      .toBeInTheDocument();
    expect(actionButtons(detailDialog)).toEqual([]);
    if (scenario.relation === 'return') {
      const returnSection = within(detailDialog).getByTestId('inbound-exceptions-return');
      expect(returnSection).toHaveTextContent(scenario.delivery);
      expect(returnSection).toHaveTextContent('manager1');
      expect(returnSection).not.toHaveTextContent('无退回关联。');
    }
    if (scenario.relation === 'transfer') {
      const transfer = within(detailDialog).getByTestId('inbound-exceptions-transfer');
      expect(transfer).toHaveTextContent('DN-SOURCE-1');
      expect(transfer).toHaveTextContent(scenario.delivery);
      expect(transfer).toHaveTextContent('manager1');
      expect(transfer).not.toHaveTextContent('无补发或转单关联。');
    }
    if (!scenario.relation) {
      expect(within(detailDialog).getByTestId('inbound-exceptions-transfer'))
        .toHaveTextContent('无补发或转单关联。');
      expect(within(detailDialog).getByTestId('inbound-exceptions-return'))
        .toHaveTextContent('无退回关联。');
    }
  }
});

test('F188 备注>500、REASSIGN 未选/伪造来源均在本地拦截且不发 POST', async () => {
  render(routerTree());
  const short = await openActionByDelivery('DN-SHORT-002', 'ACCEPT_SHORT');
  const note = within(short.actionDialog).getByLabelText('备注（可选，≤500 字）');
  fireEvent.change(note, { target: { value: 'a'.repeat(501) } });
  fireEvent.click(short.submit);
  expect(await within(short.actionDialog).findByTestId('inbound-exceptions-action-error'))
    .toHaveTextContent('备注不能超过 500 个字符。');
  expect(note).toHaveAttribute('aria-invalid', 'true');
  expect(api.post).not.toHaveBeenCalled();

  cleanup();
  render(routerTree());
  const unexpected = await openActionByDelivery('DN-UNEXP-004', 'REASSIGN');
  const select = within(unexpected.actionDialog).getByLabelText('来源送货单号');
  fireEvent.click(unexpected.submit);
  expect(await within(unexpected.actionDialog).findByTestId('inbound-exceptions-action-error'))
    .toHaveTextContent('请选择来源送货单。');
  expect(select).toHaveAttribute('aria-invalid', 'true');
  expect(api.post).not.toHaveBeenCalled();

  fireEvent.change(select, { target: { value: 'DN-FAKE-SOURCE' } });
  fireEvent.click(unexpected.submit);
  expect(await within(unexpected.actionDialog).findByTestId('inbound-exceptions-action-error'))
    .toHaveTextContent('请选择来源送货单。');
  expect(api.post).not.toHaveBeenCalled();
});

test('F188 422 显示 message/field/reason，重取详情/列表，修正后生成新 key 重试成功', async () => {
  let calls = 0;
  let firstPayload;
  let secondPayload;
  server.resolveHandler = (exceptionId, payload) => {
    calls += 1;
    if (calls === 1) {
      firstPayload = payload;
      return errorJson({
        message: '目标送货单号不合法',
        field: 'target_delivery_note_no',
        reason: 'TARGET_DELIVERY_NOTE_INVALID',
      }, 422);
    }
    secondPayload = payload;
    return completeInServer(exceptionId, payload, 200);
  };
  render(routerTree());
  const { detailDialog, actionDialog, submit } = await openActionByDelivery(
    'DN-ARR-001',
    'RESHIP',
  );
  const target = within(actionDialog).getByLabelText('目标送货单号');
  fireEvent.change(target, { target: { value: 'DN-BAD-002' } });
  fireEvent.click(submit);
  await waitFor(() => expect(postCalls).toHaveLength(1));
  const error = await within(actionDialog).findByTestId('inbound-exceptions-action-error');
  expect(error).toHaveTextContent('目标送货单号不合法');
  expect(error).toHaveTextContent('TARGET_DELIVERY_NOTE_INVALID');
  expect(error).toHaveTextContent('target_delivery_note_no');
  await waitFor(() => expect(detailCalls(ID_ARR)).toHaveLength(2));
  await waitFor(() => expect(listCalls().length).toBeGreaterThanOrEqual(2));
  expect(within(actionDialog).getByTestId('inbound-exceptions-action-submit')).toBeEnabled();

  fireEvent.change(target, { target: { value: 'DN-FIXED-002' } });
  fireEvent.click(within(actionDialog).getByTestId('inbound-exceptions-action-submit'));
  await waitFor(() => expect(postCalls).toHaveLength(2));
  expect(secondPayload.client_request_id).not.toBe(firstPayload.client_request_id);
  expect(secondPayload).toEqual({
    client_request_id: expect.any(String),
    action: 'RESHIP',
    target_delivery_note_no: 'DN-FIXED-002',
  });
  await waitFor(() => expect(screen.queryByTestId('inbound-exceptions-action-submit')).toBeNull());
  expect(within(detailDialog).getByTestId('inbound-exceptions-processed-hint'))
    .toBeInTheDocument();
});

test('F188 409 已处理显示 message/field/reason，重取后隐藏提交且不再重开', async () => {
  server.resolveHandler = (exceptionId) => {
    server.details[exceptionId] = {
      ...server.details[exceptionId],
      status: 'PROCESSED',
      resolution: 'RETURN',
      resolved_by: 'other1',
      resolved_at: '2026-12-28T10:50:00',
      note: '另一位主管已退回',
      reassign_candidates: [],
    };
    return errorJson({
      message: '该异常已处理，不能重复操作',
      field: 'status',
      reason: 'EXCEPTION_ALREADY_PROCESSED',
    }, 409);
  };
  render(routerTree());
  const { detailDialog, actionDialog, submit } = await openActionByDelivery(
    'DN-OVER-003',
    'ACCEPT_STOCK',
  );
  fireEvent.click(submit);
  await waitFor(() => expect(postCalls).toHaveLength(1));
  const error = await within(actionDialog).findByTestId('inbound-exceptions-action-error');
  expect(error).toHaveTextContent('该异常已处理，不能重复操作');
  expect(error).toHaveTextContent('EXCEPTION_ALREADY_PROCESSED');
  expect(error).toHaveTextContent('status');
  expect(await within(actionDialog).findByTestId('inbound-exceptions-action-state-changed'))
    .toHaveTextContent('服务端异常状态已更新，不能继续提交或重新处理。');
  expect(screen.queryByTestId('inbound-exceptions-action-submit')).toBeNull();
  await waitFor(() => expect(detailCalls(ID_OVER)).toHaveLength(2));
  await waitFor(() => expect(listCalls().length).toBeGreaterThanOrEqual(2));
  expect(actionButtons(detailDialog)).toEqual([]);
  expect(within(detailDialog).getByTestId('inbound-exceptions-processed-hint'))
    .toBeInTheDocument();

  fireEvent.click(within(actionDialog).getByRole('button', { name: '关闭', exact: true }));
  await waitFor(() => expect(screen.queryByTestId('inbound-exceptions-action-state-changed')).toBeNull());
  expect(screen.queryByTestId('inbound-exceptions-action-ACCEPT_STOCK')).toBeNull();
  expect(screen.queryByTestId('inbound-exceptions-action-RETURN')).toBeNull();
  expect(within(detailDialog).getByTestId('inbound-exceptions-processed-hint'))
    .toBeInTheDocument();
  expect(postCalls).toHaveLength(1);
});

test('F188 网络不明：不自动重发，锁字段，同 key 同 payload 手动原样重试，防双击', async () => {
  const second = deferred();
  let calls = 0;
  const sent = [];
  server.resolveHandler = (exceptionId, payload) => {
    calls += 1;
    sent.push(payload);
    if (calls === 1) return Promise.reject(new Error('network down'));
    if (calls === 2) return second.promise;
    throw new Error('unexpected third call');
  };
  render(routerTree());
  const { detailDialog, actionDialog, submit } = await openActionByDelivery(
    'DN-ARR-001',
    'RESHIP',
  );
  const target = within(actionDialog).getByLabelText('目标送货单号');
  const note = within(actionDialog).getByLabelText('备注（可选，≤500 字）');
  fireEvent.change(target, { target: { value: '  DN-RETRY-001  ' } });
  fireEvent.change(note, { target: { value: '  不明结果  ' } });
  fireEvent.click(submit);
  await waitFor(() => expect(postCalls).toHaveLength(1));
  const lock = await within(actionDialog).findByTestId('inbound-exceptions-action-lock');
  expect(lock).toHaveTextContent('网络结果未确认：内容已锁定');
  expect(within(actionDialog).getByTestId('inbound-exceptions-action-error'))
    .toHaveTextContent('网络结果未确认');
  expect(target).toBeDisabled();
  expect(note).toBeDisabled();
  expect(within(actionDialog).getByTestId('inbound-exceptions-action-submit'))
    .toHaveTextContent('原样重试');
  expect(within(actionDialog).getByTestId('inbound-exceptions-action-submit')).toBeEnabled();
  await waitFor(() => expect(detailCalls(ID_ARR)).toHaveLength(2));
  await waitFor(() => expect(listCalls().length).toBeGreaterThanOrEqual(2));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(postCalls).toHaveLength(1);

  fireEvent.click(within(actionDialog).getByTestId('inbound-exceptions-action-submit'));
  await waitFor(() => expect(postCalls).toHaveLength(2));
  expect(sent[1]).toEqual(sent[0]);
  expect(sent[1]).toEqual({
    client_request_id: expect.any(String),
    action: 'RESHIP',
    target_delivery_note_no: 'DN-RETRY-001',
    note: '不明结果',
  });
  expect(sent[1].client_request_id).toBe(sent[0].client_request_id);
  const busyButton = within(actionDialog).getByTestId('inbound-exceptions-action-submit');
  expect(busyButton).toBeDisabled();
  expect(busyButton).toHaveTextContent('提交中…');
  fireEvent.click(busyButton);
  expect(postCalls).toHaveLength(2);

  await act(async () => {
    second.resolve(completeInServer(ID_ARR, sent[1], 200));
    await second.promise;
  });
  await waitFor(() => expect(screen.queryByTestId('inbound-exceptions-action-submit')).toBeNull());
  expect(within(detailDialog).getByTestId('inbound-exceptions-processed-hint'))
    .toBeInTheDocument();
  expect(postCalls).toHaveLength(2);
});

test('F188 网络不明后重取发现服务端已处理：隐藏重试，不再提交', async () => {
  server.resolveHandler = (exceptionId, payload) => {
    server.details[exceptionId] = {
      ...server.details[exceptionId],
      status: 'PROCESSED',
      resolution: payload.action,
      resolved_by: 'manager1',
      resolved_at: '2026-12-28T11:20:00',
      note: payload.note ?? null,
      reassign_candidates: [],
    };
    return Promise.reject(new Error('connection reset'));
  };
  render(routerTree());
  const { detailDialog, actionDialog, submit } = await openActionByDelivery(
    'DN-SHORT-002',
    'ACCEPT_SHORT',
  );
  fireEvent.click(submit);
  await waitFor(() => expect(postCalls).toHaveLength(1));
  expect(await within(actionDialog).findByTestId('inbound-exceptions-action-state-changed'))
    .toHaveTextContent('服务端异常状态已更新');
  expect(screen.queryByTestId('inbound-exceptions-action-submit')).toBeNull();
  expect(within(actionDialog).queryByTestId('inbound-exceptions-action-lock')).toBeNull();
  await waitFor(() => expect(detailCalls(ID_SHORT)).toHaveLength(2));
  await waitFor(() => expect(listCalls().length).toBeGreaterThanOrEqual(2));
  expect(actionButtons(detailDialog)).toEqual([]);
  expect(postCalls).toHaveLength(1);

  fireEvent.click(within(actionDialog).getByRole('button', { name: '关闭', exact: true }));
  await waitFor(() => expect(screen.queryByTestId('inbound-exceptions-action-state-changed')).toBeNull());
  expect(within(detailDialog).getByTestId('inbound-exceptions-processed-hint'))
    .toBeInTheDocument();
  expect(screen.queryByTestId('inbound-exceptions-action-ACCEPT_SHORT')).toBeNull();
  expect(postCalls).toHaveLength(1);
});

test('F188 网络不明关闭后重开该动作：恢复锁定的同 key 同 payload 供手动重试', async () => {
  const sent = [];
  server.resolveHandler = (exceptionId, payload) => {
    sent.push(payload);
    if (sent.length === 1) return Promise.reject(new Error('network down'));
    return completeInServer(exceptionId, payload, 200);
  };
  render(routerTree());
  const first = await openActionByDelivery('DN-ARR-001', 'RESHIP');
  fireEvent.change(within(first.actionDialog).getByLabelText('目标送货单号'), {
    target: { value: 'DN-REOPEN-001' },
  });
  fireEvent.change(within(first.actionDialog).getByLabelText('备注（可选，≤500 字）'), {
    target: { value: '重开仍原样' },
  });
  fireEvent.click(first.submit);
  await waitFor(() => expect(postCalls).toHaveLength(1));
  await within(first.actionDialog).findByTestId('inbound-exceptions-action-lock');

  fireEvent.click(within(first.actionDialog).getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByTestId('inbound-exceptions-action-submit')).toBeNull());
  fireEvent.click(within(first.detailDialog).getByTestId('inbound-exceptions-action-RESHIP'));
  const submit = await screen.findByTestId('inbound-exceptions-action-submit');
  const reopened = submit.closest('.modal');
  expect(within(reopened).getByLabelText('目标送货单号')).toBeDisabled();
  expect(within(reopened).getByLabelText('目标送货单号')).toHaveValue('DN-REOPEN-001');
  expect(within(reopened).getByLabelText('备注（可选，≤500 字）')).toHaveValue('重开仍原样');
  expect(within(reopened).getByTestId('inbound-exceptions-action-lock')).toBeInTheDocument();
  expect(submit).toHaveTextContent('原样重试');
  fireEvent.click(submit);
  await waitFor(() => expect(postCalls).toHaveLength(2));
  expect(sent[1]).toEqual(sent[0]);
  expect(sent[1]).toEqual({
    client_request_id: expect.any(String),
    action: 'RESHIP',
    target_delivery_note_no: 'DN-REOPEN-001',
    note: '重开仍原样',
  });
  await waitFor(() => expect(screen.queryByTestId('inbound-exceptions-action-submit')).toBeNull());
  expect(within(first.detailDialog).getByTestId('inbound-exceptions-processed-hint'))
    .toBeInTheDocument();
});

test('F188 切单/关闭后迟到详情不覆盖当前，关闭后不重新打开', async () => {
  const first = deferred();
  server.detailHandler = (exceptionId) => (
    exceptionId === ID_ARR ? first.promise : undefined
  );
  render(routerTree());
  await waitForListDone();
  fireEvent.click(within(rowFor('DN-ARR-001')).getByRole('button', { name: '查看详情' }));
  expect(await screen.findByText('正在加载异常详情…')).toBeInTheDocument();
  fireEvent.click(within(rowFor('DN-SHORT-002')).getByRole('button', { name: '查看详情' }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByTestId('inbound-exceptions-detail-content');
  expect(within(dialog).getAllByText('DN-SHORT-002').length).toBeGreaterThan(0);

  await act(async () => {
    first.resolve(okJson(DETAIL_ARR));
    await first.promise;
  });
  expect(within(dialog).getAllByText('DN-SHORT-002').length).toBeGreaterThan(0);
  expect(within(dialog).queryAllByText('DN-ARR-001')).toHaveLength(0);
  expect(within(dialog).getByText('少收：本次有实收，但实收数量少于预期。'))
    .toBeInTheDocument();

  fireEvent.click(within(dialog).getByRole('button', { name: '关闭', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  const late = deferred();
  server.detailHandler = (exceptionId) => (
    exceptionId === ID_ARR ? late.promise : undefined
  );
  fireEvent.click(within(rowFor('DN-ARR-001')).getByRole('button', { name: '查看详情' }));
  const loadingDialog = await screen.findByRole('dialog');
  fireEvent.click(within(loadingDialog).getByRole('button', { name: '关闭', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await act(async () => {
    late.resolve(okJson(DETAIL_ARR));
    await late.promise;
  });
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('F188 处置提交中切单：迟到 200 不覆盖新单、不重开动作弹窗', async () => {
  const pending = deferred();
  server.resolveHandler = (exceptionId, payload) => {
    if (exceptionId === ID_ARR) return pending.promise;
    return completeInServer(exceptionId, payload, 200);
  };
  render(routerTree());
  const { actionDialog, submit } = await openActionByDelivery('DN-ARR-001', 'RESHIP');
  fireEvent.change(within(actionDialog).getByLabelText('目标送货单号'), {
    target: { value: 'DN-LATE-001' },
  });
  fireEvent.click(submit);
  await waitFor(() => expect(postCalls).toHaveLength(1));

  fireEvent.click(within(rowFor('DN-SHORT-002')).getByRole('button', { name: '查看详情' }));
  const newDialog = await screen.findByRole('dialog');
  await within(newDialog).findByTestId('inbound-exceptions-detail-content');
  expect(within(newDialog).getAllByText('DN-SHORT-002').length).toBeGreaterThan(0);
  expect(screen.queryByTestId('inbound-exceptions-action-submit')).toBeNull();

  await act(async () => {
    pending.resolve(completeInServer(ID_ARR, {
      action: 'RESHIP',
      target_delivery_note_no: 'DN-LATE-001',
    }, 200));
    await pending.promise;
  });
  const currentDialog = screen.getByRole('dialog');
  expect(within(currentDialog).getAllByText('DN-SHORT-002').length).toBeGreaterThan(0);
  expect(within(currentDialog).queryAllByText('DN-ARR-001')).toHaveLength(0);
  expect(screen.queryByTestId('inbound-exceptions-action-submit')).toBeNull();
  expect(actionButtons(currentDialog)).toContain('ACCEPT_SHORT');
});

test('F188 切仓后旧仓迟到列表不覆盖新仓，列表回第一页', async () => {
  const oldWarehouse = deferred();
  server.listHandler = (url) => {
    if (url.searchParams.get('warehouse_id') === '1') return oldWarehouse.promise;
    return undefined;
  };
  const view = render(routerTree());
  await waitFor(() => expect(listCalls()).toHaveLength(1));
  warehouseState.warehouseId = 2;
  view.rerender(routerTree());
  await screen.findByText('DN-ARR-001');
  expect(queryParams(listCalls().at(-1).path).get('warehouse_id')).toBe('2');
  await act(async () => {
    oldWarehouse.resolve(okJson({
      items: [{ ...DETAIL_ARR, delivery_note_no: 'DN-OLD-WAREHOUSE-LEAK' }],
      total: 1,
    }));
    await oldWarehouse.promise;
  });
  expect(screen.queryByText('DN-OLD-WAREHOUSE-LEAK')).toBeNull();
  expect(screen.getByText('DN-ARR-001')).toBeInTheDocument();
});

test('F188 英文页面、四类/动作/错误与弹窗文案同步', async () => {
  await i18n.changeLanguage('en');
  render(routerTree());
  await screen.findByText('DN-ARR-001');
  expect(screen.getByRole('heading', { name: 'Inbound exceptions' })).toBeInTheDocument();
  expect(screen.getByTestId('inbound-exceptions-status-OPEN')).toHaveTextContent('Open');
  expect(screen.getByTestId('inbound-exceptions-status-PROCESSED')).toHaveTextContent('Processed');
  expect(screen.getAllByRole('columnheader').map((node) => node.textContent))
    .toContain('Actually received');
  expect(rowFor('DN-ARR-001')).toHaveTextContent('Not arrived');
  expect(rowFor('DN-OVER-003')).toHaveTextContent('Over received');

  const detail = await openDetailByDelivery('DN-ARR-001', 'View details');
  expect(within(detail).getByText('Inbound exception details')).toBeInTheDocument();
  expect(within(detail).getByText('Expected quantity')).toBeInTheDocument();
  expect(within(detail).getByTestId('inbound-exceptions-action-RESHIP')).toHaveTextContent('Reship');
  fireEvent.click(within(detail).getByTestId('inbound-exceptions-action-RESHIP'));
  const submit = await screen.findByTestId('inbound-exceptions-action-submit');
  const dialog = submit.closest('.modal');
  expect(within(dialog).getByText('Reship', { selector: 'h2' })).toBeInTheDocument();
  expect(within(dialog).getByText('Target delivery note no.')).toBeInTheDocument();
  expect(within(dialog).getByLabelText('Note (optional, 500 characters max)'))
    .toBeInTheDocument();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm and submit' }));
  expect(await within(dialog).findByTestId('inbound-exceptions-action-error'))
    .toHaveTextContent('Enter the target delivery note no.');
  expect(api.post).not.toHaveBeenCalled();
});

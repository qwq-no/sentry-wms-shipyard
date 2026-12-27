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

const authState = vi.hoisted(() => ({ user: { role: 'SHIPYARD_MANAGER' } }));
vi.mock('../auth.jsx', () => ({
  useAuth: () => ({ user: authState.user }),
}));

import i18n from '../i18n/index.js';
import { api } from '../api.js';
import PrewarehouseLabelPhotoViewer from '../components/PrewarehouseLabelPhotoViewer.jsx';
import ShipyardPrewarehouseOutbound from '../pages/ShipyardPrewarehouseOutbound.jsx';

const ROUTE = '/shipyard-prewarehouse/outbound';
const BASE = '/shipyard/prewarehouse';
const ORDERS_PATH = `${BASE}/outbound-orders`;
const PHOTO_PATH = `${BASE}/outbound-label-photos`;
const INBOUND_PHOTO_PATH = `${BASE}/drawing-counting/label-photos`;

const ORDER_PARTIAL_ID = '11111111-1111-4111-8111-111111111111';
const ORDER_COMPLETED_ID = '22222222-2222-4222-8222-222222222222';
const ORDER_PENDING_ID = '33333333-3333-4333-8333-333333333333';
const ORDER_NEW_ID = '44444444-4444-4444-8444-444444444444';
const LINE_PALLET = 'a1111111-1111-4111-8111-111111111111';
const LINE_SPEC = 'a2222222-2222-4222-8222-222222222222';
const LINE_EMPTY_PALLET = 'a3333333-3333-4333-8333-333333333333';
const LINE_NO_CANDIDATES = 'a4444444-4444-4444-8444-444444444444';
const LINE_DONE = 'a5555555-5555-4555-8555-555555555555';
const LINE_WAIT = 'a6666666-6666-4666-8666-666666666666';
const CONFIRMATION_PARTIAL_ID = 'c1111111-1111-4111-8111-111111111111';
const CONFIRMATION_DONE_ID = 'c2222222-2222-4222-8222-222222222222';
const ALLOCATION_IDS = [
  'd1111111-1111-4111-8111-111111111111',
  'd2222222-2222-4222-8222-222222222222',
  'd3333333-3333-4333-8333-333333333333',
  'd4444444-4444-4444-8444-444444444444',
];
const PHOTO_A_ID = 'b1111111-1111-4111-8111-111111111111';
const PHOTO_B_ID = 'b2222222-2222-4222-8222-222222222222';
const PHOTO_C_ID = 'b3333333-3333-4333-8333-333333333333';

function photo(photoId, recordId, fileName, overrides = {}) {
  return {
    photo_id: photoId,
    order_id: ORDER_PARTIAL_ID,
    record_id: recordId,
    file_name: fileName,
    content_type: 'image/png',
    file_size: 4096,
    created_at: '2026-12-27T11:01:00',
    uploaded_by: 'outbound1',
    ...overrides,
  };
}

const PHOTO_A = photo(PHOTO_A_ID, CONFIRMATION_PARTIAL_ID, '出库照一.png');
const PHOTO_B = photo(PHOTO_B_ID, CONFIRMATION_PARTIAL_ID, '出库照二.png');
const PHOTO_C = photo(PHOTO_C_ID, CONFIRMATION_DONE_ID, '整托出库照.png', {
  order_id: ORDER_COMPLETED_ID,
  uploaded_by: 'outbound2',
  created_at: '2026-12-27T12:01:00',
});

function allocation(allocationId, overrides = {}) {
  return {
    allocation_id: allocationId,
    record_id: CONFIRMATION_PARTIAL_ID,
    order_id: ORDER_PARTIAL_ID,
    line_id: LINE_SPEC,
    object_id: `object:${allocationId}`,
    object_type: 'PALLET',
    ship_no: 'H-OUT-A',
    pallet_no: null,
    drawing_no: null,
    item_name: null,
    delivery_note_no: null,
    material_spec: '规格甲',
    quantity: '1.0000',
    ...overrides,
  };
}

const ALLOCATION_PALLET = allocation(ALLOCATION_IDS[0], { pallet_no: 'P-CAND' });
const ALLOCATION_DRAWING = allocation(ALLOCATION_IDS[1], {
  object_type: 'DRAWING',
  drawing_no: 'D-CAND',
});
const ALLOCATION_MANUAL = allocation(ALLOCATION_IDS[2], {
  object_type: 'MANUAL',
  item_name: '手工候选',
});
const ALLOCATION_DONE = allocation(ALLOCATION_IDS[3], {
  record_id: CONFIRMATION_DONE_ID,
  order_id: ORDER_COMPLETED_ID,
  line_id: LINE_DONE,
  ship_no: 'H-DONE',
  pallet_no: 'P-DONE',
  material_spec: null,
  quantity: '5.0000',
});

const CONFIRMATION_PARTIAL = {
  record_id: CONFIRMATION_PARTIAL_ID,
  order_id: ORDER_PARTIAL_ID,
  line_id: LINE_SPEC,
  mode: 'SPEC',
  client_request_id: 'request-partial-1',
  created_by: 'outbound1',
  created_at: '2026-12-27T11:00:00',
  allocations: [ALLOCATION_PALLET, ALLOCATION_DRAWING, ALLOCATION_MANUAL],
  photos: [PHOTO_A, PHOTO_B],
};

const CONFIRMATION_DONE = {
  record_id: CONFIRMATION_DONE_ID,
  order_id: ORDER_COMPLETED_ID,
  line_id: LINE_DONE,
  mode: 'PALLET',
  client_request_id: 'request-done-1',
  created_by: 'outbound2',
  created_at: '2026-12-27T12:00:00',
  allocations: [ALLOCATION_DONE],
  photos: [PHOTO_C],
};

function outboundLine(lineId, lineNo, overrides = {}) {
  return {
    line_id: lineId,
    order_id: ORDER_PARTIAL_ID,
    line_no: lineNo,
    ship_no: 'H-OUT-A',
    pallet_no: null,
    material_spec: '规格甲',
    requested_quantity: '1.0000',
    fulfilled_quantity: '0.0000',
    remaining_quantity: '1.0000',
    status: 'PENDING',
    confirmations: [],
    allocations: [],
    ...overrides,
  };
}

const LINE_PARTIAL_PALLET = outboundLine(LINE_PALLET, 1, {
  pallet_no: 'P-1',
  requested_quantity: '10.0000',
  fulfilled_quantity: '5.0000',
  remaining_quantity: '5.0000',
  status: 'PARTIAL',
});
const LINE_PARTIAL_SPEC = outboundLine(LINE_SPEC, 2, {
  requested_quantity: '5.0000',
  fulfilled_quantity: '3.0000',
  remaining_quantity: '2.0000',
  status: 'PARTIAL',
  confirmations: [CONFIRMATION_PARTIAL],
  allocations: [ALLOCATION_PALLET, ALLOCATION_DRAWING, ALLOCATION_MANUAL],
});
const LINE_PARTIAL_EMPTY_PALLET = outboundLine(LINE_EMPTY_PALLET, 3, {
  ship_no: 'H-OUT-B',
  pallet_no: 'P-EMPTY',
  material_spec: '规格乙',
  requested_quantity: '2.0000',
  remaining_quantity: '2.0000',
});
const LINE_PARTIAL_NO_CANDIDATES = outboundLine(LINE_NO_CANDIDATES, 4, {
  ship_no: 'H-OUT-C',
  material_spec: '无库存规格',
});
const LINE_COMPLETED = outboundLine(LINE_DONE, 1, {
  order_id: ORDER_COMPLETED_ID,
  ship_no: 'H-DONE',
  pallet_no: 'P-DONE',
  material_spec: null,
  requested_quantity: '5.0000',
  fulfilled_quantity: '5.0000',
  remaining_quantity: '0.0000',
  status: 'COMPLETED',
  confirmations: [CONFIRMATION_DONE],
  allocations: [ALLOCATION_DONE],
});
const LINE_PENDING = outboundLine(LINE_WAIT, 1, {
  order_id: ORDER_PENDING_ID,
  ship_no: 'H-WAIT',
  material_spec: '规格丙',
  requested_quantity: '4.0000',
  remaining_quantity: '4.0000',
});

const PARTIAL_DETAIL = {
  order_id: ORDER_PARTIAL_ID,
  warehouse_id: 1,
  source_document_no: 'SRC-PARTIAL',
  status: 'PARTIAL',
  requested_quantity_total: '18.0000',
  fulfilled_quantity_total: '8.0000',
  remaining_quantity_total: '10.0000',
  created_by: 'manager1',
  created_at: '2026-12-27T10:00:00',
  lines: [LINE_PARTIAL_PALLET, LINE_PARTIAL_SPEC, LINE_PARTIAL_EMPTY_PALLET, LINE_PARTIAL_NO_CANDIDATES],
  confirmations: [CONFIRMATION_PARTIAL],
  allocations: [ALLOCATION_PALLET, ALLOCATION_DRAWING, ALLOCATION_MANUAL],
  photos: [PHOTO_A, PHOTO_B],
};

const COMPLETED_DETAIL = {
  order_id: ORDER_COMPLETED_ID,
  warehouse_id: 1,
  source_document_no: 'SRC-DONE',
  status: 'COMPLETED',
  requested_quantity_total: '5.0000',
  fulfilled_quantity_total: '5.0000',
  remaining_quantity_total: '0.0000',
  created_by: 'manager2',
  created_at: '2026-12-27T09:00:00',
  lines: [LINE_COMPLETED],
  confirmations: [CONFIRMATION_DONE],
  allocations: [ALLOCATION_DONE],
  photos: [PHOTO_C],
};

const PENDING_DETAIL = {
  order_id: ORDER_PENDING_ID,
  warehouse_id: 1,
  source_document_no: null,
  status: 'PENDING',
  requested_quantity_total: '4.0000',
  fulfilled_quantity_total: '0.0000',
  remaining_quantity_total: '4.0000',
  created_by: 'manager3',
  created_at: '2026-12-27T08:00:00',
  lines: [LINE_PENDING],
  confirmations: [],
  allocations: [],
  photos: [],
};

const PALLET_CANDIDATE = {
  order_id: ORDER_PARTIAL_ID,
  line_id: LINE_PALLET,
  mode: 'PALLET',
  object_id: 'object:candidate-pallet',
  object_type: 'PALLET',
  ship_no: 'H-OUT-A',
  pallet_no: 'P-1',
  specifications: [
    {
      material_spec: '规格甲',
      actual_quantity: '7.0000',
      outbound_quantity: '2.0000',
      remaining_quantity: '5.0000',
      stock_status: 'PARTIAL_OUT',
    },
    {
      material_spec: '规格乙',
      actual_quantity: '3.0000',
      outbound_quantity: '3.0000',
      remaining_quantity: '0.0000',
      stock_status: 'OUTBOUND',
    },
    {
      material_spec: null,
      actual_quantity: '1.0000',
      outbound_quantity: '0.0000',
      remaining_quantity: '1.0000',
      stock_status: 'IN_STOCK',
    },
  ],
  available_quantity: '6.0000',
  line: LINE_PARTIAL_PALLET,
};

const SPEC_CANDIDATE = {
  order_id: ORDER_PARTIAL_ID,
  line_id: LINE_SPEC,
  mode: 'SPEC',
  candidates: [
    {
      object_id: 'candidate:pallet',
      object_type: 'PALLET',
      ship_no: 'H-OUT-A',
      pallet_no: 'P-CAND',
      drawing_no: null,
      item_name: null,
      material_spec: '规格甲',
      actual_quantity: '7.0000',
      outbound_quantity: '2.0000',
      remaining_quantity: '5.0000',
    },
    {
      object_id: 'candidate:drawing',
      object_type: 'DRAWING',
      ship_no: 'H-OUT-A',
      pallet_no: null,
      drawing_no: 'D-CAND',
      item_name: null,
      material_spec: '规格甲',
      actual_quantity: '6.0000',
      outbound_quantity: '1.0000',
      remaining_quantity: '5.0000',
    },
    {
      object_id: 'candidate:manual',
      object_type: 'MANUAL',
      ship_no: 'H-OUT-A',
      pallet_no: null,
      drawing_no: null,
      item_name: '手工候选',
      material_spec: '规格甲',
      actual_quantity: '4.0000',
      outbound_quantity: '0.0000',
      remaining_quantity: '4.0000',
    },
  ],
  line: LINE_PARTIAL_SPEC,
};

const EMPTY_PALLET_CANDIDATE = {
  ...PALLET_CANDIDATE,
  line_id: LINE_EMPTY_PALLET,
  pallet_no: 'P-EMPTY',
  specifications: [
    {
      material_spec: '规格乙',
      actual_quantity: '2.0000',
      outbound_quantity: '2.0000',
      remaining_quantity: '0.0000',
      stock_status: 'OUTBOUND',
    },
    {
      material_spec: '规格空',
      actual_quantity: '0.5000',
      outbound_quantity: '0.5000',
      remaining_quantity: '0.0000',
      stock_status: 'OUTBOUND',
    },
  ],
  available_quantity: '0.0000',
  line: LINE_PARTIAL_EMPTY_PALLET,
};

const EMPTY_SPEC_CANDIDATE = {
  order_id: ORDER_PARTIAL_ID,
  line_id: LINE_NO_CANDIDATES,
  mode: 'SPEC',
  candidates: [],
  line: LINE_PARTIAL_NO_CANDIDATES,
};

let server;
let getCalls;
let postCalls;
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

function takeFailure(name) {
  const remaining = server.failures[name] || 0;
  if (remaining <= 0) return false;
  server.failures[name] = remaining - 1;
  return true;
}

function ordersForWarehouse(warehouseId) {
  if (
    server.ordersByWarehouse
    && Object.hasOwn(server.ordersByWarehouse, warehouseId)
  ) {
    return server.ordersByWarehouse[warehouseId];
  }
  return String(warehouseId) === '1' ? server.orders : [];
}

function handleGet(path, options) {
  const url = urlParts(path);
  if (server.override) {
    const result = server.override(path, url, options);
    if (result !== undefined && result !== null) return result;
  }
  if (url.pathname.startsWith(`${INBOUND_PHOTO_PATH}/`)) {
    return okBlob(new Blob(['inbound-photo-bytes'], { type: 'image/png' }));
  }
  if (url.pathname.startsWith(`${PHOTO_PATH}/`)) {
    const photoId = decodeURIComponent(url.pathname.slice(PHOTO_PATH.length + 1));
    if (server.photoHandler) return server.photoHandler(photoId, options);
    if (![PHOTO_A_ID, PHOTO_B_ID, PHOTO_C_ID].includes(photoId)) {
      return errorJson({ error: 'prewarehouse_outbound_label_photo_not_found' }, 404);
    }
    return okBlob(new Blob([`outbound-photo:${photoId}`], { type: 'image/png' }));
  }
  if (url.pathname === ORDERS_PATH) {
    if (takeFailure('list')) return errorJson({ error: 'temporary_failure' });
    const warehouseId = url.searchParams.get('warehouse_id') || '';
    const status = url.searchParams.get('status') || '';
    const limit = Number(url.searchParams.get('limit') || '0');
    const offset = Number(url.searchParams.get('offset') || '0');
    const all = ordersForWarehouse(warehouseId)
      .filter((order) => !status || order.status === status);
    return okJson({
      warehouse_id: Number(warehouseId),
      orders: all.slice(offset, offset + limit),
      total: all.length,
      limit,
      offset,
    });
  }
  if (url.pathname.startsWith(`${ORDERS_PATH}/`) && url.pathname.endsWith('/candidates')) {
    const match = new RegExp(
      `^${ORDERS_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/([^/]+)/lines/([^/]+)/candidates$`,
    ).exec(url.pathname);
    if (!match) return errorJson({ error: 'temporary_failure' }, 400);
    const orderId = decodeURIComponent(match[1]);
    const lineId = decodeURIComponent(match[2]);
    if ((server.candidateFailures[lineId] || 0) > 0) {
      server.candidateFailures[lineId] -= 1;
      return errorJson({ error: 'temporary_failure' });
    }
    if (server.candidateHandler) {
      const result = server.candidateHandler(orderId, lineId);
      if (result !== undefined && result !== null) return result;
    }
    const payload = server.candidates[lineId];
    if (!payload) return errorJson({ error: 'prewarehouse_outbound_line_not_found' }, 404);
    return okJson(payload);
  }
  if (url.pathname.startsWith(`${ORDERS_PATH}/`)) {
    const orderId = decodeURIComponent(url.pathname.slice(ORDERS_PATH.length + 1));
    if ((server.detailFailures[orderId] || 0) > 0) {
      server.detailFailures[orderId] -= 1;
      return errorJson({ error: 'temporary_failure' });
    }
    const detail = server.details[orderId];
    if (!detail) return errorJson({ error: 'prewarehouse_outbound_not_found' }, 404);
    return okJson(detail);
  }
  throw new Error(`Unexpected api.get call: ${path}`);
}

function resetServer() {
  server = {
    orders: [PARTIAL_DETAIL, COMPLETED_DETAIL, PENDING_DETAIL],
    ordersByWarehouse: null,
    details: {
      [ORDER_PARTIAL_ID]: PARTIAL_DETAIL,
      [ORDER_COMPLETED_ID]: COMPLETED_DETAIL,
      [ORDER_PENDING_ID]: PENDING_DETAIL,
    },
    candidates: {
      [LINE_PALLET]: PALLET_CANDIDATE,
      [LINE_SPEC]: SPEC_CANDIDATE,
      [LINE_EMPTY_PALLET]: EMPTY_PALLET_CANDIDATE,
      [LINE_NO_CANDIDATES]: EMPTY_SPEC_CANDIDATE,
    },
    candidateFailures: {},
    detailFailures: {},
    failures: {},
    override: null,
    candidateHandler: null,
    createHandler: null,
    photoHandler: null,
  };
  getCalls = [];
  postCalls = [];
  api.get.mockImplementation((path, options) => {
    getCalls.push({ path, options });
    return handleGet(path, options);
  });
  api.post.mockImplementation((path, payload) => {
    postCalls.push({ path, payload });
    if (path !== ORDERS_PATH || !server.createHandler) {
      throw new Error(`Unexpected api.post call: ${path}`);
    }
    return server.createHandler(payload);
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

function callsFor(pathname) {
  return getCalls.filter(({ path }) => urlParts(path).pathname === pathname);
}

function listCalls() {
  return getCalls.filter(({ path }) => urlParts(path).pathname === ORDERS_PATH);
}

function candidateCalls(lineId) {
  return getCalls.filter(({ path }) => {
    const pathname = urlParts(path).pathname;
    return pathname.startsWith(`${ORDERS_PATH}/`)
      && pathname.endsWith('/candidates')
      && (!lineId || decodeURIComponent(pathname.split('/lines/')[1].split('/')[0]) === lineId);
  });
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

async function waitForInitialList() {
  await screen.findByText('SRC-PARTIAL');
  await waitFor(() => expect(screen.queryByText('正在加载出库单…')).toBeNull());
}

async function openPartialDetail() {
  render(routerTree());
  await waitForInitialList();
  fireEvent.click(within(rowFor(ORDER_PARTIAL_ID)).getByRole('button', { name: '查看详情' }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('出库单概况');
  return dialog;
}

beforeEach(async () => {
  vi.clearAllMocks();
  warehouseState.warehouseId = 1;
  authState.user = { role: 'SHIPYARD_MANAGER' };
  window.localStorage.clear();
  resetServer();
  originalCreateObjectURL = URL.createObjectURL;
  originalRevokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = vi.fn(() => 'blob:outbound-photo-original');
  URL.revokeObjectURL = vi.fn();
  await i18n.changeLanguage('zh-CN');
});

afterEach(() => {
  cleanup();
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
});

test('F171 首屏只读列表：状态、单号/来源、需求/已出/剩余合计、创建人时与刷新', async () => {
  render(routerTree());
  await waitForInitialList();

  expect(screen.getByRole('heading', { name: '前置仓出库' })).toBeInTheDocument();
  expect(getCalls.map(({ path }) => path)).toEqual([
    `${ORDERS_PATH}?warehouse_id=1&limit=50&offset=0`,
  ]);
  expect(screen.getAllByRole('columnheader').map((node) => node.textContent)).toEqual([
    '出库单号',
    '来源单据号',
    '出库状态',
    '需求合计',
    '已出合计',
    '剩余合计',
    '创建人 / 时间',
    '操作',
  ]);

  const partialRow = rowFor(ORDER_PARTIAL_ID);
  expect(partialRow).toHaveTextContent(ORDER_PARTIAL_ID);
  expect(partialRow).toHaveTextContent('SRC-PARTIAL');
  expect(partialRow).toHaveTextContent('部分出库');
  expect(partialRow).toHaveTextContent('18');
  expect(partialRow).toHaveTextContent('8');
  expect(partialRow).toHaveTextContent('10');
  expect(partialRow).toHaveTextContent('manager1');
  expect(partialRow).toHaveTextContent('2026-12-27 10:00');
  expect(within(partialRow).getByRole('button', { name: '查看详情' })).toBeInTheDocument();

  expect(rowFor(ORDER_COMPLETED_ID)).toHaveTextContent('已出库');
  expect(rowFor(ORDER_COMPLETED_ID)).toHaveTextContent('SRC-DONE');
  expect(rowFor(ORDER_PENDING_ID)).toHaveTextContent('待出库');
  expect(rowFor(ORDER_PENDING_ID)).toHaveTextContent('—');
  expect(screen.getByRole('button', { name: '新建出库单' })).toBeInTheDocument();
  expect(api.post).not.toHaveBeenCalled();
  expect(api.postForm).not.toHaveBeenCalled();
});

test('F171 只有 ADMIN/SHIPYARD_MANAGER/OUTBOUND 可见新建；VIEWER 等只读且无确认 POST', async () => {
  for (const role of ['ADMIN', 'SHIPYARD_MANAGER', 'OUTBOUND']) {
    cleanup();
    resetServer();
    authState.user = { role };
    render(routerTree());
    await waitForInitialList();
    expect(screen.getByRole('button', { name: '新建出库单' })).toBeInTheDocument();
  }
  for (const role of ['VIEWER', 'RECEIVER', 'USER']) {
    cleanup();
    resetServer();
    authState.user = { role };
    render(routerTree());
    await waitForInitialList();
    expect(screen.queryByRole('button', { name: '新建出库单' })).toBeNull();
    fireEvent.click(within(rowFor(ORDER_PARTIAL_ID)).getByRole('button', { name: '查看详情' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('出库单概况');
    const lines = within(dialog).getAllByTestId('prewarehouse-outbound-line');
    fireEvent.click(within(lines[0]).getByRole('button', { name: '查看候选' }));
    const panel = await within(lines[0]).findByTestId('prewarehouse-outbound-candidates');
    await waitFor(() => expect(panel).toHaveAttribute('data-mode', 'PALLET'));
    expect(api.post).not.toHaveBeenCalled();
    expect(api.postForm).not.toHaveBeenCalled();
  }
});

test('F171 状态筛选回到第一页，分页每页 50，刷新保留状态与 offset', async () => {
  server.orders = Array.from({ length: 51 }, (_, index) => ({
    ...PENDING_DETAIL,
    order_id: `page-order-${String(index).padStart(2, '0')}`,
    source_document_no: `SRC-PAGE-${index}`,
    status: index === 0 ? 'COMPLETED' : 'PENDING',
    requested_quantity_total: '4.0000',
    remaining_quantity_total: '4.0000',
  }));
  render(routerTree());
  await screen.findByText('SRC-PAGE-0');
  expect(screen.getAllByRole('button', { name: '查看详情' })).toHaveLength(50);
  expect(screen.getByText('第 1 / 2 页（共 51 条）')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await waitFor(() => {
    const last = listCalls().at(-1);
    expect(queryParams(last.path).get('offset')).toBe('50');
  });
  await screen.findByText('SRC-PAGE-50');
  expect(screen.queryByText('SRC-PAGE-0')).toBeNull();
  expect(screen.getAllByRole('button', { name: '查看详情' })).toHaveLength(1);

  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  await waitFor(() => expect(listCalls()).toHaveLength(3));
  expect(queryParams(listCalls().at(-1).path).get('offset')).toBe('50');

  fireEvent.change(screen.getByLabelText('按出库状态筛选'), {
    target: { value: 'COMPLETED' },
  });
  await waitFor(() => {
    const last = listCalls().at(-1);
    expect(queryParams(last.path).get('status')).toBe('COMPLETED');
    expect(queryParams(last.path).get('offset')).toBe('0');
  });
  await screen.findByText('SRC-PAGE-0');
  expect(screen.queryByText('SRC-PAGE-50')).toBeNull();
  expect(screen.getAllByRole('button', { name: '查看详情' })).toHaveLength(1);
  expect(api.post).not.toHaveBeenCalled();
});

test('F171 列表加载失败显示本地可读错误，重试恢复原筛选并显示行', async () => {
  server.failures.list = 1;
  render(routerTree());
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('出库单加载失败 → 请点击「重试」再试。');
  expect(alert).not.toHaveTextContent('temporary_failure');
  expect(screen.queryByRole('columnheader')).toBeNull();
  fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
  await screen.findByText('SRC-PARTIAL');
  expect(listCalls()).toHaveLength(2);
  expect(screen.queryByRole('alert')).toBeNull();
});

test('F171 新建浮窗本地校验空行/坏数/增减行，可选托盘和规格不先验', async () => {
  render(routerTree());
  await waitForInitialList();
  fireEvent.click(screen.getByRole('button', { name: '新建出库单' }));
  expect(await screen.findByRole('heading', { name: '新建手工出库单' })).toBeInTheDocument();
  let lines = screen.getAllByTestId('prewarehouse-outbound-create-line');
  expect(lines).toHaveLength(1);
  let first = lines[0];
  expect(within(first).getByRole('button', { name: '移除第 1 行' })).toBeDisabled();

  const submit = screen.getByRole('button', { name: '创建出库单' });
  fireEvent.click(submit);
  expect(await screen.findByTestId('prewarehouse-outbound-create-error'))
    .toHaveTextContent('第 1 行：请填写船号。');
  expect(postCalls).toHaveLength(0);

  fireEvent.change(within(first).getByLabelText('船号'), { target: { value: 'H-LOCAL' } });
  for (const bad of ['', '0', '-1', 'abc', '1.23456', 'Infinity']) {
    fireEvent.change(within(first).getByLabelText(/需求数量/), { target: { value: bad } });
    fireEvent.click(submit);
    expect(await screen.findByTestId('prewarehouse-outbound-create-error'))
      .toHaveTextContent('第 1 行：需求数量必须是大于 0 且最多 4 位小数的数字。');
  }
  expect(postCalls).toHaveLength(0);

  fireEvent.change(within(first).getByLabelText(/需求数量/), { target: { value: '1.5' } });
  fireEvent.click(screen.getByRole('button', { name: '添加一行' }));
  lines = screen.getAllByTestId('prewarehouse-outbound-create-line');
  expect(lines).toHaveLength(2);
  expect(within(lines[0]).getByRole('button', { name: '移除第 1 行' })).toBeEnabled();
  fireEvent.change(within(lines[1]).getByLabelText(/需求数量/), {
    target: { value: '0.0001' },
  });
  fireEvent.click(submit);
  expect(await screen.findByTestId('prewarehouse-outbound-create-error'))
    .toHaveTextContent('第 2 行：请填写船号。');
  expect(screen.getByTestId('prewarehouse-outbound-create-error'))
    .toHaveTextContent('字段：lines[1].ship_no');
  expect(lines[1]).toHaveAttribute('aria-invalid', 'true');
  expect(postCalls).toHaveLength(0);

  fireEvent.click(within(lines[1]).getByRole('button', { name: '移除第 2 行' }));
  lines = screen.getAllByTestId('prewarehouse-outbound-create-line');
  expect(lines).toHaveLength(1);
  expect(within(lines[0]).getByRole('button', { name: '移除第 1 行' })).toBeDisabled();
});

test('F171 新建成功只发约定 POST，关窗刷新并打开新单', async () => {
  let capturedPayload = null;
  server.createHandler = (payload) => {
    capturedPayload = payload;
    const lines = payload.lines.map((line, index) => outboundLine(`new-line-${index}`, index + 1, {
      order_id: ORDER_NEW_ID,
      ship_no: line.ship_no,
      pallet_no: line.pallet_no,
      material_spec: line.material_spec,
      requested_quantity: Number(line.requested_quantity).toFixed(4),
      remaining_quantity: Number(line.requested_quantity).toFixed(4),
    }));
    const created = {
      ...PENDING_DETAIL,
      order_id: ORDER_NEW_ID,
      source_document_no: payload.source_document_no,
      requested_quantity_total: '2.5001',
      remaining_quantity_total: '2.5001',
      lines,
      created_by: 'manager1',
    };
    server.orders = [created, ...server.orders];
    server.details[ORDER_NEW_ID] = created;
    return okJson(created, 201);
  };

  render(routerTree());
  await waitForInitialList();
  fireEvent.click(screen.getByRole('button', { name: '新建出库单' }));
  const createDialog = await screen.findByRole('dialog', { name: '新建手工出库单' });
  fireEvent.change(within(createDialog).getByLabelText('来源单据号（可选）'), {
    target: { value: '  SRC-NEW  ' },
  });
  let lines = within(createDialog).getAllByTestId('prewarehouse-outbound-create-line');
  fireEvent.change(within(lines[0]).getByLabelText('船号'), { target: { value: ' H-NEW ' } });
  fireEvent.change(within(lines[0]).getByLabelText('托盘号（可选）'), { target: { value: '   ' } });
  fireEvent.change(within(lines[0]).getByLabelText('物资规格（可选）'), { target: { value: ' 规格甲 ' } });
  fireEvent.change(within(lines[0]).getByLabelText(/需求数量/), { target: { value: '2.5' } });
  fireEvent.click(within(createDialog).getByRole('button', { name: '添加一行' }));
  lines = within(createDialog).getAllByTestId('prewarehouse-outbound-create-line');
  fireEvent.change(within(lines[1]).getByLabelText('船号'), { target: { value: 'H-NEW-2' } });
  fireEvent.change(within(lines[1]).getByLabelText('托盘号（可选）'), { target: { value: ' P-2 ' } });
  fireEvent.change(within(lines[1]).getByLabelText('物资规格（可选）'), { target: { value: '  ' } });
  fireEvent.change(within(lines[1]).getByLabelText(/需求数量/), { target: { value: '0.0001' } });
  fireEvent.click(screen.getByRole('button', { name: '创建出库单' }));

  await waitFor(() => expect(postCalls).toHaveLength(1));
  expect(capturedPayload).toEqual({
    warehouse_id: 1,
    source_document_no: 'SRC-NEW',
    lines: [
      {
        ship_no: 'H-NEW',
        pallet_no: null,
        material_spec: '规格甲',
        requested_quantity: '2.5',
      },
      {
        ship_no: 'H-NEW-2',
        pallet_no: 'P-2',
        material_spec: null,
        requested_quantity: '0.0001',
      },
    ],
  });
  expect(Object.keys(capturedPayload).sort()).toEqual([
    'lines',
    'source_document_no',
    'warehouse_id',
  ]);
  expect(Object.keys(capturedPayload.lines[0]).sort()).toEqual([
    'material_spec',
    'pallet_no',
    'requested_quantity',
    'ship_no',
  ]);

  const detail = await screen.findByRole('dialog', { name: '出库单详情' });
  await within(detail).findByText('H-NEW');
  expect(within(detail).getByText('H-NEW-2')).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: '新建手工出库单' })).toBeNull();
  await waitFor(() => expect(listCalls().length).toBeGreaterThanOrEqual(2));
  expect(callsFor(`${ORDERS_PATH}/${ORDER_NEW_ID}`)).toHaveLength(1);
  expect(queryParams(listCalls().at(-1).path).get('offset')).toBe('0');
  expect(postCalls[0].path).toBe(ORDERS_PATH);
  expect(api.postForm).not.toHaveBeenCalled();
});

test('F171 创建 422 按后端 message/field 定位并保留全部输入，不刷新不打开错误单', async () => {
  const backendMessage = 'lines[1].requested_quantity 超出后端允许的数量上限';
  server.createHandler = () => errorJson({
    error: 'prewarehouse_outbound_invalid',
    messages: [{
      field: 'lines[1].requested_quantity',
      message: backendMessage,
    }],
  }, 422);
  render(routerTree());
  await waitForInitialList();
  fireEvent.click(screen.getByRole('button', { name: '新建出库单' }));
  const createDialog = await screen.findByRole('dialog', { name: '新建手工出库单' });
  fireEvent.change(within(createDialog).getByLabelText('来源单据号（可选）'), {
    target: { value: 'SRC-REJECT' },
  });
  let lines = within(createDialog).getAllByTestId('prewarehouse-outbound-create-line');
  fireEvent.change(within(lines[0]).getByLabelText('船号'), { target: { value: 'H-OK' } });
  fireEvent.change(within(lines[0]).getByLabelText(/需求数量/), { target: { value: '1' } });
  fireEvent.click(within(createDialog).getByRole('button', { name: '添加一行' }));
  lines = within(createDialog).getAllByTestId('prewarehouse-outbound-create-line');
  fireEvent.change(within(lines[1]).getByLabelText('船号'), { target: { value: 'H-BACKEND-BAD' } });
  fireEvent.change(within(lines[1]).getByLabelText('托盘号（可选）'), { target: { value: 'P-BAD' } });
  fireEvent.change(within(lines[1]).getByLabelText('物资规格（可选）'), {
    target: { value: '后端校验规格' },
  });
  fireEvent.change(within(lines[1]).getByLabelText(/需求数量/), {
    target: { value: '999999999999999.9999' },
  });
  fireEvent.click(screen.getByRole('button', { name: '创建出库单' }));

  const alert = await within(createDialog).findByTestId('prewarehouse-outbound-create-error');
  expect(alert).toHaveTextContent(backendMessage);
  expect(alert).toHaveTextContent('字段：lines[1].requested_quantity');
  expect(screen.getByRole('dialog', { name: '新建手工出库单' })).toBeInTheDocument();
  expect(screen.queryByRole('dialog', { name: '出库单详情' })).toBeNull();
  expect(within(createDialog).getByLabelText('来源单据号（可选）')).toHaveValue('SRC-REJECT');
  lines = within(createDialog).getAllByTestId('prewarehouse-outbound-create-line');
  expect(lines).toHaveLength(2);
  expect(within(lines[0]).getByLabelText('船号')).toHaveValue('H-OK');
  expect(within(lines[1]).getByLabelText('船号')).toHaveValue('H-BACKEND-BAD');
  expect(within(lines[1]).getByLabelText('托盘号（可选）')).toHaveValue('P-BAD');
  expect(within(lines[1]).getByLabelText('物资规格（可选）')).toHaveValue('后端校验规格');
  const badQuantity = within(lines[1]).getByLabelText(/需求数量/);
  expect(badQuantity).toHaveValue('999999999999999.9999');
  expect(badQuantity).toHaveAttribute('aria-invalid', 'true');
  expect(screen.getByRole('button', { name: '创建出库单' })).toBeEnabled();
  expect(postCalls).toHaveLength(1);
  expect(listCalls()).toHaveLength(1);
  expect(getCalls.some(({ path }) => path === `${ORDERS_PATH}/${ORDER_NEW_ID}`)).toBe(false);
});

test('F171 详情显示单头、四行原值/三量/状态、确认记录逐 allocation 与照片名，无确认按钮', async () => {
  const dialog = await openPartialDetail();
  expect(within(dialog).getByRole('heading', { name: '出库单详情' })).toBeInTheDocument();
  const summary = within(dialog).getByTestId('prewarehouse-outbound-detail-summary');
  expect(detailField(summary, '出库单号')).toHaveTextContent(ORDER_PARTIAL_ID);
  expect(detailField(summary, '来源单据号')).toHaveTextContent('SRC-PARTIAL');
  expect(detailField(summary, '出库状态')).toHaveTextContent('部分出库');
  expect(detailField(summary, '需求合计')).toHaveTextContent('18');
  expect(detailField(summary, '已出合计')).toHaveTextContent('8');
  expect(detailField(summary, '剩余合计')).toHaveTextContent('10');
  expect(detailField(summary, '创建人')).toHaveTextContent('manager1');
  expect(detailField(summary, '创建时间')).toHaveTextContent('2026-12-27 10:00');

  const lines = within(dialog).getAllByTestId('prewarehouse-outbound-line');
  expect(lines).toHaveLength(4);
  expect(within(lines[0]).getByText('第 1 行')).toBeInTheDocument();
  expect(detailField(lines[0], '船号')).toHaveTextContent('H-OUT-A');
  expect(detailField(lines[0], '原托盘号')).toHaveTextContent('P-1');
  expect(detailField(lines[0], '原物资规格')).toHaveTextContent('规格甲');
  expect(detailField(lines[0], '需求数量')).toHaveTextContent('10');
  expect(detailField(lines[0], '已出数量')).toHaveTextContent('5');
  expect(detailField(lines[0], '剩余数量')).toHaveTextContent('5');
  expect(detailField(lines[0], '行状态')).toHaveTextContent('部分出库');
  expect(detailField(lines[1], '原托盘号')).toHaveTextContent('—');
  expect(detailField(lines[2], '船号')).toHaveTextContent('H-OUT-B');
  expect(detailField(lines[2], '原托盘号')).toHaveTextContent('P-EMPTY');
  expect(detailField(lines[2], '行状态')).toHaveTextContent('待出库');
  expect(detailField(lines[3], '原物资规格')).toHaveTextContent('无库存规格');
  expect(detailField(lines[3], '剩余数量')).toHaveTextContent('1');

  const confirmations = within(dialog).getAllByTestId('prewarehouse-outbound-confirmation');
  expect(confirmations).toHaveLength(1);
  expect(detailField(confirmations[0], '确认模式')).toHaveTextContent('按规格出库');
  expect(detailField(confirmations[0], '操作人')).toHaveTextContent('outbound1');
  expect(detailField(confirmations[0], '操作时间')).toHaveTextContent('2026-12-27 11:00');
  expect(within(confirmations[0]).getByText(CONFIRMATION_PARTIAL_ID)).toBeInTheDocument();
  expect(within(confirmations[0]).getByTestId('prewarehouse-outbound-confirmation-photos'))
    .toHaveTextContent('照片名：出库照一.png、出库照二.png');

  const allocationTable = within(confirmations[0]).getByTestId('prewarehouse-outbound-allocations');
  expect(within(allocationTable).getAllByRole('columnheader').map((node) => node.textContent))
    .toEqual(['对象类型', '对象标识', '物资规格', '出库数量']);
  const allocationRows = within(allocationTable).getAllByRole('row').slice(1);
  expect(allocationRows).toHaveLength(3);
  expect(allocationRows[0]).toHaveTextContent('托盘');
  expect(allocationRows[0]).toHaveTextContent('P-CAND');
  expect(allocationRows[0]).toHaveTextContent('规格甲');
  expect(allocationRows[0]).toHaveTextContent('1');
  expect(allocationRows[0]).not.toHaveTextContent('D-CAND');
  expect(allocationRows[1]).toHaveTextContent('图号');
  expect(allocationRows[1]).toHaveTextContent('D-CAND');
  expect(allocationRows[1]).not.toHaveTextContent('手工候选');
  expect(allocationRows[2]).toHaveTextContent('物资');
  expect(allocationRows[2]).toHaveTextContent('手工候选');
  expect(allocationRows[2]).toHaveTextContent('规格甲');

  expect(within(dialog).getByRole('heading', { name: '出库原图（2）' })).toBeInTheDocument();
  const buttonTexts = within(dialog).getAllByRole('button').map((button) => button.textContent.trim());
  expect(buttonTexts.some((text) => /编辑|删除|确认出库|撤回/.test(text))).toBe(false);
  expect(buttonTexts.filter((text) => text === '查看候选')).toHaveLength(4);
  expect(api.post).not.toHaveBeenCalled();
  expect(api.postForm).not.toHaveBeenCalled();

  fireEvent.click(within(dialog).getByRole('button', { name: '关闭', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.click(within(rowFor(ORDER_PENDING_ID)).getByRole('button', { name: '查看详情' }));
  const pendingDialog = await screen.findByRole('dialog');
  await within(pendingDialog).findByText('出库单概况');
  expect(within(pendingDialog).getByTestId('prewarehouse-outbound-confirmations-empty'))
    .toHaveTextContent('暂无确认记录。');
  expect(within(pendingDialog).getByTestId('prewarehouse-outbound-detail-photos'))
    .toHaveTextContent('暂无出库原图');
  expect(within(pendingDialog).getAllByTestId('prewarehouse-outbound-line')).toHaveLength(1);
});

test('F171 候选只在点击后加载 PALLET：可出合计、多规格三量、剩余/实收和状态', async () => {
  const dialog = await openPartialDetail();
  const lines = within(dialog).getAllByTestId('prewarehouse-outbound-line');
  expect(candidateCalls()).toHaveLength(0);

  const pending = deferred();
  server.candidateHandler = (orderId, lineId) => (lineId === LINE_PALLET
    ? pending.promise
    : null);
  fireEvent.click(within(lines[0]).getByRole('button', { name: '查看候选' }));
  await waitFor(() => expect(candidateCalls(LINE_PALLET)).toHaveLength(1));
  expect(candidateCalls(LINE_PALLET)[0].path)
    .toBe(`${ORDERS_PATH}/${ORDER_PARTIAL_ID}/lines/${LINE_PALLET}/candidates`);
  expect(candidateCalls(LINE_PALLET)[0].options.signal).toBeTruthy();
  expect(within(lines[0]).getByRole('button', { name: '正在加载候选…' })).toBeDisabled();
  expect(within(lines[0]).getAllByText('正在加载候选…')).toHaveLength(2);

  pending.resolve(okJson(PALLET_CANDIDATE));
  const panel = await within(lines[0]).findByTestId('prewarehouse-outbound-candidates');
  await waitFor(() => expect(panel).toHaveAttribute('data-mode', 'PALLET'));
  expect(panel).toHaveTextContent('整托出库候选');
  expect(panel).toHaveTextContent('仅作只读预览');
  expect(detailField(panel, '对象类型')).toHaveTextContent('托盘');
  expect(detailField(panel, '船号')).toHaveTextContent('H-OUT-A');
  expect(detailField(panel, '原托盘号')).toHaveTextContent('P-1');
  expect(detailField(panel, '可出合计')).toHaveTextContent('6');

  const table = within(panel).getByTestId('prewarehouse-outbound-pallet-specs');
  expect(within(table).getAllByRole('columnheader').map((node) => node.textContent)).toEqual([
    '物资规格',
    '实收',
    '已出',
    '剩余',
    '剩余/实收',
    '库存状态',
  ]);
  const rows = within(table).getAllByRole('row').slice(1);
  expect(rows).toHaveLength(3);
  expect(rows[0]).toHaveTextContent('规格甲');
  expect(rows[0]).toHaveTextContent('7');
  expect(rows[0]).toHaveTextContent('2');
  expect(rows[0]).toHaveTextContent('5');
  expect(rows[0]).toHaveTextContent('5/7');
  expect(rows[0]).toHaveTextContent('部分物资已出');
  expect(rows[1]).toHaveTextContent('规格乙');
  expect(rows[1]).toHaveTextContent('0/3');
  expect(rows[1]).toHaveTextContent('已出库');
  expect(rows[2]).toHaveTextContent('未填规格');
  expect(rows[2]).toHaveTextContent('1/1');
  expect(rows[2]).toHaveTextContent('在库');
  expect(within(panel).queryAllByRole('checkbox')).toHaveLength(0);
  expect(within(dialog).queryAllByRole('checkbox')).toHaveLength(0);
  expect(api.post).not.toHaveBeenCalled();
});

test('F171 SPEC 候选只读列真实对象/规格/三量与分数，明确须现场小程序确认且不提供勾选', async () => {
  const dialog = await openPartialDetail();
  const lines = within(dialog).getAllByTestId('prewarehouse-outbound-line');
  fireEvent.click(within(lines[1]).getByRole('button', { name: '查看候选' }));
  const panel = await within(lines[1]).findByTestId('prewarehouse-outbound-candidates');
  await waitFor(() => expect(panel).toHaveAttribute('data-mode', 'SPEC'));
  expect(candidateCalls(LINE_SPEC)).toHaveLength(1);
  expect(panel).toHaveTextContent('按规格候选');
  expect(panel).toHaveTextContent('须由现场在小程序选择并确认');
  expect(panel).toHaveTextContent('本页不勾选、不提交确认');
  expect(within(panel).queryByText('可出合计')).toBeNull();

  const table = within(panel).getByTestId('prewarehouse-outbound-spec-candidates');
  expect(within(table).getAllByRole('columnheader').map((node) => node.textContent)).toEqual([
    '对象类型',
    '对象标识',
    '物资规格',
    '实收',
    '已出',
    '剩余',
    '剩余/实收',
  ]);
  const rows = within(table).getAllByRole('row').slice(1);
  expect(rows).toHaveLength(3);
  expect(rows[0]).toHaveTextContent('托盘');
  expect(rows[0]).toHaveTextContent('P-CAND');
  expect(rows[0]).not.toHaveTextContent('D-CAND');
  expect(rows[0]).toHaveTextContent('规格甲');
  expect(rows[0]).toHaveTextContent('7');
  expect(rows[0]).toHaveTextContent('2');
  expect(rows[0]).toHaveTextContent('5/7');
  expect(rows[1]).toHaveTextContent('图号');
  expect(rows[1]).toHaveTextContent('D-CAND');
  expect(rows[1]).toHaveTextContent('规格甲');
  expect(rows[1]).toHaveTextContent('6');
  expect(rows[1]).toHaveTextContent('1');
  expect(rows[1]).toHaveTextContent('5/6');
  expect(rows[2]).toHaveTextContent('物资');
  expect(rows[2]).toHaveTextContent('手工候选');
  expect(rows[2]).toHaveTextContent('规格甲');
  expect(rows[2]).toHaveTextContent('4');
  expect(rows[2]).toHaveTextContent('0');
  expect(rows[2]).toHaveTextContent('4/4');
  expect(within(panel).queryAllByRole('checkbox')).toHaveLength(0);
  expect(within(panel).queryAllByRole('radio')).toHaveLength(0);
  expect(within(dialog).getByText('出库单概况')).toBeInTheDocument();
  expect(api.post).not.toHaveBeenCalled();
});

test('F171 空候选/已空整托如实显示：SPEC 空数组为无可用库存，PALLET available 0 不造库存', async () => {
  const dialog = await openPartialDetail();
  const lines = within(dialog).getAllByTestId('prewarehouse-outbound-line');

  fireEvent.click(within(lines[2]).getByRole('button', { name: '查看候选' }));
  const exhaustedPanel = await within(lines[2]).findByTestId('prewarehouse-outbound-candidates');
  await waitFor(() => expect(exhaustedPanel).toHaveAttribute('data-mode', 'PALLET'));
  expect(detailField(exhaustedPanel, '原托盘号')).toHaveTextContent('P-EMPTY');
  expect(detailField(exhaustedPanel, '可出合计')).toHaveTextContent('0');
  const exhaustedRows = within(
    within(exhaustedPanel).getByTestId('prewarehouse-outbound-pallet-specs'),
  ).getAllByRole('row').slice(1);
  expect(exhaustedRows).toHaveLength(2);
  expect(exhaustedRows[0]).toHaveTextContent('0/2');
  expect(exhaustedRows[0]).toHaveTextContent('已出库');
  expect(exhaustedRows[1]).toHaveTextContent('0/0.5');
  expect(exhaustedRows[1]).toHaveTextContent('已出库');

  fireEvent.click(within(lines[3]).getByRole('button', { name: '查看候选' }));
  const emptyPanel = await within(lines[3]).findByTestId('prewarehouse-outbound-candidates');
  await waitFor(() => expect(emptyPanel).toHaveAttribute('data-mode', 'SPEC'));
  expect(emptyPanel).toHaveTextContent('须由现场在小程序选择并确认');
  expect(within(emptyPanel).getByTestId('prewarehouse-outbound-candidates-empty'))
    .toHaveTextContent('无可用库存/候选');
  expect(within(emptyPanel).queryByTestId('prewarehouse-outbound-spec-candidates')).toBeNull();
  expect(within(dialog).getByText('出库单概况')).toBeInTheDocument();
  expect(api.post).not.toHaveBeenCalled();
});

test('F171 单个候选失败只在行内提示并可重试，不关闭或重置详情', async () => {
  server.candidateFailures[LINE_SPEC] = 1;
  const dialog = await openPartialDetail();
  const lines = within(dialog).getAllByTestId('prewarehouse-outbound-line');
  fireEvent.click(within(lines[1]).getByRole('button', { name: '查看候选' }));
  const panel = await within(lines[1]).findByTestId('prewarehouse-outbound-candidates');
  const alert = await within(panel).findByRole('alert');
  expect(alert).toHaveTextContent('候选加载失败 → 请点击「重试」再试。');
  expect(alert).not.toHaveTextContent('temporary_failure');
  expect(within(dialog).getByText('出库单概况')).toBeInTheDocument();
  expect(within(dialog).getAllByTestId('prewarehouse-outbound-line')).toHaveLength(4);
  expect(callsFor(`${ORDERS_PATH}/${ORDER_PARTIAL_ID}`)).toHaveLength(1);

  fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
  const table = await within(panel).findByTestId('prewarehouse-outbound-spec-candidates');
  expect(within(table).getAllByRole('row')).toHaveLength(4);
  expect(within(panel).queryByRole('alert')).toBeNull();
  expect(candidateCalls(LINE_SPEC)).toHaveLength(2);
  expect(callsFor(`${ORDERS_PATH}/${ORDER_PARTIAL_ID}`)).toHaveLength(1);
  expect(within(dialog).getByTestId('prewarehouse-outbound-detail-summary')).toBeInTheDocument();
  expect(api.post).not.toHaveBeenCalled();
});

test('F171 详情加载失败弹窗内重试恢复，403/404 不泄露响应原文', async () => {
  server.detailFailures[ORDER_PARTIAL_ID] = 1;
  render(routerTree());
  await waitForInitialList();
  fireEvent.click(within(rowFor(ORDER_PARTIAL_ID)).getByRole('button', { name: '查看详情' }));
  let dialog = await screen.findByRole('dialog');
  const alert = await within(dialog).findByRole('alert');
  expect(alert).toHaveTextContent('出库单详情加载失败 → 请点击「重试」再试。');
  expect(alert).not.toHaveTextContent('temporary_failure');
  fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
  await within(dialog).findByText('出库单概况');
  expect(callsFor(`${ORDERS_PATH}/${ORDER_PARTIAL_ID}`)).toHaveLength(2);
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

  server.override = (path, url) => {
    if (url.pathname === `${ORDERS_PATH}/${ORDER_COMPLETED_ID}`) {
      return errorJson({ error: 'raw-secret-token' }, 404);
    }
    return null;
  };
  fireEvent.click(within(rowFor(ORDER_COMPLETED_ID)).getByRole('button', { name: '查看详情' }));
  dialog = await screen.findByRole('dialog');
  await waitFor(() => expect(within(dialog).getByRole('alert'))
    .toHaveTextContent('出库单详情加载失败 → 请点击「重试」再试。'));
  expect(within(dialog).getByRole('alert')).not.toHaveTextContent('raw-secret-token');
});

test('F171 出库原图只在点击时用 outbound-label-photos 取 Blob，关闭 revoke，不落公开 URL', async () => {
  const dialog = await openPartialDetail();
  expect(within(dialog).getByRole('heading', { name: '出库原图（2）' })).toBeInTheDocument();
  expect(getCalls.some(({ path }) => urlParts(path).pathname.startsWith(`${PHOTO_PATH}/`))).toBe(false);
  expect(getCalls.some(({ path }) => urlParts(path).pathname.startsWith(`${INBOUND_PHOTO_PATH}/`))).toBe(false);
  fireEvent.click(within(dialog).getByRole('button', { name: '查看出库原图 出库照一.png' }));
  const photoHeading = await screen.findByRole('heading', { name: '出库原图 · 出库照一.png' });
  const photoDialog = photoHeading.closest('.modal');
  await waitFor(() => expect(within(photoDialog).getByRole('img', { name: '出库原图 出库照一.png' }))
    .toHaveAttribute('src', 'blob:outbound-photo-original'));
  const photoCalls = getCalls.filter(({ path }) => urlParts(path).pathname.startsWith(`${PHOTO_PATH}/`));
  expect(photoCalls).toHaveLength(1);
  expect(urlParts(photoCalls[0].path).pathname).toBe(`${PHOTO_PATH}/${PHOTO_A_ID}`);
  expect(photoCalls[0].options).toMatchObject({ cache: 'no-store', silentPermissionDenied: true });
  expect(photoCalls[0].options.signal).toBeTruthy();
  expect(getCalls.some(({ path }) => urlParts(path).pathname.startsWith(`${INBOUND_PHOTO_PATH}/`))).toBe(false);
  expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).not.toContain(PHOTO_A_ID);
  for (let index = 0; index < window.localStorage.length; index += 1) {
    expect(window.localStorage.getItem(window.localStorage.key(index)) || '').not.toContain(PHOTO_A_ID);
  }

  fireEvent.click(within(photoDialog).getByRole('button', { name: '关闭', exact: true }));
  await waitFor(() => expect(screen.queryByRole('heading', { name: '出库原图 · 出库照一.png' })).toBeNull());
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:outbound-photo-original');
  expect(within(dialog).getByText('出库单概况')).toBeInTheDocument();
  expect(api.post).not.toHaveBeenCalled();
});

test('F171 原图组件默认入库路径与显式出库路径互不串用', async () => {
  render(
    <>
      <PrewarehouseLabelPhotoViewer photos={[PHOTO_A]} contextKey="inbound-viewer" />
      <PrewarehouseLabelPhotoViewer
        photos={[PHOTO_A]}
        contextKey="outbound-viewer"
        photoPath={PHOTO_PATH}
        i18nPrefix="shipyardPrewarehouse.outbound.photos"
      />
    </>,
  );
  fireEvent.click(screen.getByRole('button', { name: '查看出库原图 出库照一.png' }));
  await screen.findByRole('heading', { name: '出库原图 · 出库照一.png' });
  const outboundImage = await screen.findByRole('img', { name: '出库原图 出库照一.png' });
  expect(outboundImage).toHaveAttribute('src', 'blob:outbound-photo-original');
  expect(urlParts(getCalls.at(-1).path).pathname).toBe(`${PHOTO_PATH}/${PHOTO_A_ID}`);
  const outboundDialog = screen.getByRole('heading', { name: '出库原图 · 出库照一.png' })
    .closest('.modal');
  fireEvent.click(within(outboundDialog).getByRole('button', { name: '关闭', exact: true }));
  await waitFor(() => expect(screen.queryByRole('heading', { name: '出库原图 · 出库照一.png' })).toBeNull());
  await waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1));

  fireEvent.click(screen.getByRole('button', { name: '查看吊牌原图 出库照一.png' }));
  await screen.findByRole('heading', { name: '吊牌原图 · 出库照一.png' });
  const inboundImage = await screen.findByRole('img', { name: '吊牌原图 出库照一.png' });
  expect(inboundImage).toHaveAttribute('src', 'blob:outbound-photo-original');
  expect(urlParts(getCalls.at(-1).path).pathname).toBe(`${INBOUND_PHOTO_PATH}/${PHOTO_A_ID}`);
  const inboundDialog = screen.getByRole('heading', { name: '吊牌原图 · 出库照一.png' })
    .closest('.modal');
  fireEvent.click(within(inboundDialog).getByRole('button', { name: '关闭', exact: true }));
  await waitFor(() => expect(screen.queryByRole('heading', { name: '吊牌原图 · 出库照一.png' })).toBeNull());
  expect(getCalls.filter(({ path }) => urlParts(path).pathname.includes('label-photos'))).toHaveLength(2);
  await waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2));
  expect(api.post).not.toHaveBeenCalled();
});

test('F171 切仓隔离旧仓慢响应，未选仓不发请求并显示仓库提示', async () => {
  const pending = deferred();
  server.override = (path, url) => (
    url.pathname === ORDERS_PATH
      && queryParams(path).get('warehouse_id') === '1'
      ? pending.promise
      : null
  );
  const view = render(routerTree());
  await act(async () => { await Promise.resolve(); });
  warehouseState.warehouseId = 2;
  server.ordersByWarehouse = { 2: [] };
  server.override = null;
  view.rerender(routerTree());
  await waitFor(() => expect(screen.getByText('当前仓库暂无出库单。')).toBeInTheDocument());
  pending.resolve(okJson({
    warehouse_id: 1,
    orders: [PARTIAL_DETAIL],
    total: 1,
    limit: 50,
    offset: 0,
  }));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(screen.queryByText('SRC-PARTIAL')).toBeNull();
  expect(screen.getByText('当前仓库暂无出库单。')).toBeInTheDocument();

  cleanup();
  warehouseState.warehouseId = null;
  resetServer();
  render(routerTree());
  expect(screen.getByRole('heading', { name: '前置仓出库' })).toBeInTheDocument();
  expect(screen.getByText('未选择仓库 → 请先在顶部选择仓库。')).toBeInTheDocument();
  expect(getCalls).toHaveLength(0);
  expect(api.post).not.toHaveBeenCalled();
});

test('F171 英文界面出库状态、详情与候选只读说明使用同步文案', async () => {
  await i18n.changeLanguage('en');
  render(routerTree());
  await screen.findByText('SRC-PARTIAL');
  expect(screen.getByRole('heading', { name: 'Pre-warehouse outbound' })).toBeInTheDocument();
  expect(screen.getAllByRole('columnheader').map((node) => node.textContent)).toContain('Outbound status');
  expect(rowFor(ORDER_PARTIAL_ID)).toHaveTextContent('Partially outbound');
  expect(rowFor(ORDER_COMPLETED_ID)).toHaveTextContent('Outbound complete');
  expect(rowFor(ORDER_PENDING_ID)).toHaveTextContent('Pending outbound');
  expect(screen.getByRole('button', { name: 'New outbound order' })).toBeInTheDocument();

  fireEvent.click(within(rowFor(ORDER_PARTIAL_ID)).getByRole('button', { name: 'View details' }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('Outbound order summary');
  expect(within(dialog).getByRole('heading', { name: 'Outbound order details' })).toBeInTheDocument();
  expect(within(dialog).getByRole('heading', { name: 'Outbound lines (4)' })).toBeInTheDocument();
  expect(detailField(dialog, 'Outbound status')).toHaveTextContent('Partially outbound');
  expect(within(dialog).getByRole('heading', { name: 'Outbound originals (2)' })).toBeInTheDocument();
  const lines = within(dialog).getAllByTestId('prewarehouse-outbound-line');
  fireEvent.click(within(lines[0]).getByRole('button', { name: 'View candidates' }));
  const panel = await within(lines[0]).findByTestId('prewarehouse-outbound-candidates');
  expect(panel).toHaveTextContent('Whole-pallet candidate');
  expect(panel).toHaveTextContent('Available total');
  expect(within(panel).getByText('Partially shipped')).toBeInTheDocument();
  expect(within(panel).getByText('Shipped')).toBeInTheDocument();
  fireEvent.click(within(lines[1]).getByRole('button', { name: 'View candidates' }));
  const specPanel = await within(lines[1]).findByTestId('prewarehouse-outbound-candidates');
  expect(specPanel).toHaveTextContent('Specification candidates');
  expect(specPanel).toHaveTextContent('Nothing is selected or confirmed here');
  expect(api.post).not.toHaveBeenCalled();
});

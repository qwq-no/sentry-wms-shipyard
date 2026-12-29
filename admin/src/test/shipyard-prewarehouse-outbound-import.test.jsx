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
import ShipyardPrewarehouseOutbound from '../pages/ShipyardPrewarehouseOutbound.jsx';

const ROUTE = '/shipyard-prewarehouse/outbound';
const BASE = '/shipyard/prewarehouse';
const ORDERS_PATH = `${BASE}/outbound-orders`;
const IMPORTS_PATH = `${BASE}/outbound-imports`;

const IMPORT_PARSED_ID = 'f1111111-1111-4111-8111-111111111111';
const IMPORT_CONFIRMED_ID = 'f2222222-2222-4222-8222-222222222222';
const IMPORT_ERROR_ID = 'f3333333-3333-4333-8333-333333333333';
const IMPORT_EMPTY_ID = 'f4444444-4444-4444-8444-444444444444';
const IMPORT_W2_ID = 'f5555555-5555-4555-8555-555555555555';
const CREATED_ORDER_ID = 'e1111111-1111-4111-8111-111111111111';
const CREATED_LINE_ONE_ID = 'a1111111-1111-4111-8111-111111111111';
const CREATED_LINE_TWO_ID = 'a2222222-2222-4222-8222-222222222222';

function summary(overrides = {}) {
  return {
    import_id: IMPORT_PARSED_ID,
    warehouse_id: 1,
    status: 'PARSED',
    source_document_no: 'DOC-175',
    source_date_raw: '2026/12/25',
    sheet_name: '启东发货单',
    row_count: 2,
    error_count: 0,
    can_confirm: true,
    created_order_id: null,
    uploaded_by: 'manager1',
    uploaded_at: '2026-12-27T10:00:00',
    confirmed_by: null,
    confirmed_at: null,
    file_name: 'outbound-good.xlsx',
    file_size: 2048,
    file_sha256: 'a'.repeat(64),
    ...overrides,
  };
}

function importRow(rowId, sourceRowNo, sequenceNo, overrides = {}) {
  return {
    row_id: rowId,
    import_id: IMPORT_PARSED_ID,
    source_row_no: sourceRowNo,
    sequence_no: sequenceNo,
    ship_no: 'H-175',
    pallet_no: null,
    material_spec: '规格甲',
    requested_quantity: '1.0000',
    unit: '件',
    keeper: '张三',
    remark: null,
    errors: [],
    raw_row: {},
    created_order_line_id: null,
    ...overrides,
  };
}

const PARSED_SUMMARY = summary();
const PARSED_ROWS = [
  importRow('d1111111-1111-4111-8111-111111111111', 4, 1, {
    pallet_no: 'P-175',
    requested_quantity: '12.5000',
    remark: '首批到货',
  }),
  importRow('d2222222-2222-4222-8222-222222222222', 5, 2, {
    material_spec: '规格乙',
    requested_quantity: '3',
    unit: null,
    keeper: null,
  }),
];
const PARSED_IMPORT = {
  ...PARSED_SUMMARY,
  rows: PARSED_ROWS,
  row_errors: [],
};

const CONFIRMED_SUMMARY = summary({
  import_id: IMPORT_CONFIRMED_ID,
  status: 'CONFIRMED',
  can_confirm: false,
  created_order_id: CREATED_ORDER_ID,
  confirmed_by: 'manager2',
  confirmed_at: '2026-12-27T11:30:00',
  file_name: 'outbound-confirmed.xlsx',
  file_sha256: 'b'.repeat(64),
});
const CONFIRMED_IMPORT = {
  ...CONFIRMED_SUMMARY,
  rows: [
    importRow('d3333333-3333-4333-8333-333333333333', 4, 1, {
      import_id: IMPORT_CONFIRMED_ID,
      requested_quantity: '2.0000',
      created_order_line_id: CREATED_LINE_ONE_ID,
    }),
  ],
  row_errors: [],
  row_count: 1,
};

const ERROR_ONE = {
  row_no: 7,
  field: 'material_spec',
  column: 'E',
  column_label: '物资规格',
  code: 'MATERIAL_SPEC_CONFLICT',
  message: '同一行物资规格与物资描述不一致，需修正后重新上传',
};
const ERROR_TWO = {
  row_no: 9,
  field: 'requested_quantity',
  column: 'F',
  column_label: '数量',
  code: 'INVALID_QUANTITY',
  message: '数量必须大于 0',
};
const ERROR_SUMMARY = summary({
  import_id: IMPORT_ERROR_ID,
  source_document_no: 'DOC-ERR',
  source_date_raw: '2026-12-26',
  file_name: 'outbound-errors.xlsx',
  file_sha256: 'c'.repeat(64),
  row_count: 2,
  error_count: 2,
  can_confirm: false,
});
const ERROR_IMPORT = {
  ...ERROR_SUMMARY,
  rows: [
    importRow('d4444444-4444-4444-8444-444444444444', 7, 1, {
      import_id: IMPORT_ERROR_ID,
      errors: [ERROR_ONE],
    }),
    importRow('d5555555-5555-4555-8555-555555555555', 9, 2, {
      import_id: IMPORT_ERROR_ID,
      errors: [ERROR_TWO],
    }),
  ],
  row_errors: [ERROR_ONE, ERROR_TWO],
};

const EMPTY_SUMMARY = summary({
  import_id: IMPORT_EMPTY_ID,
  source_document_no: null,
  source_date_raw: null,
  sheet_name: '空表',
  file_name: 'outbound-empty.xlsx',
  file_sha256: 'd'.repeat(64),
  row_count: 0,
  error_count: 0,
  can_confirm: false,
});
const EMPTY_IMPORT = { ...EMPTY_SUMMARY, rows: [], row_errors: [] };

const WAREHOUSE_TWO_SUMMARY = summary({
  import_id: IMPORT_W2_ID,
  warehouse_id: 2,
  source_document_no: 'DOC-W2',
  sheet_name: '二仓发货单',
  file_name: 'warehouse-2.xlsx',
  file_sha256: 'e'.repeat(64),
});
const WAREHOUSE_TWO_IMPORT = {
  ...WAREHOUSE_TWO_SUMMARY,
  rows: [
    importRow('d6666666-6666-4666-8666-666666666666', 3, 1, {
      import_id: IMPORT_W2_ID,
      ship_no: 'H-W2',
      material_spec: '二仓规格',
      requested_quantity: '8.0000',
    }),
  ],
  row_errors: [],
  row_count: 1,
};

const CREATED_LINES = [
  {
    line_id: CREATED_LINE_ONE_ID,
    order_id: CREATED_ORDER_ID,
    line_no: 1,
    ship_no: 'H-175',
    pallet_no: 'P-175',
    material_spec: '规格甲',
    requested_quantity: '12.5000',
    fulfilled_quantity: '0.0000',
    remaining_quantity: '12.5000',
    status: 'PENDING',
    confirmations: [],
    allocations: [],
  },
  {
    line_id: CREATED_LINE_TWO_ID,
    order_id: CREATED_ORDER_ID,
    line_no: 2,
    ship_no: 'H-175',
    pallet_no: null,
    material_spec: '规格乙',
    requested_quantity: '3.0000',
    fulfilled_quantity: '0.0000',
    remaining_quantity: '3.0000',
    status: 'PENDING',
    confirmations: [],
    allocations: [],
  },
];
const CREATED_ORDER = {
  order_id: CREATED_ORDER_ID,
  warehouse_id: 1,
  source_document_no: 'DOC-175',
  status: 'PENDING',
  requested_quantity_total: '15.5000',
  fulfilled_quantity_total: '0.0000',
  remaining_quantity_total: '15.5000',
  created_by: 'manager1',
  created_at: '2026-12-27T14:00:00',
  lines: CREATED_LINES,
  confirmations: [],
  allocations: [],
  photos: [],
};
const CONFIRMED_AFTER = {
  ...PARSED_IMPORT,
  status: 'CONFIRMED',
  can_confirm: false,
  created_order_id: CREATED_ORDER_ID,
  confirmed_by: 'manager1',
  confirmed_at: '2026-12-27T14:00:00',
  rows: PARSED_ROWS.map((row, index) => ({
    ...row,
    created_order_line_id: CREATED_LINES[index].line_id,
  })),
};

let server;
let getCalls;
let postCalls;
let postFormCalls;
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

function historyCalls() {
  return getCalls.filter(({ path }) => urlParts(path).pathname === IMPORTS_PATH);
}

function listCalls() {
  return getCalls.filter(({ path }) => urlParts(path).pathname === ORDERS_PATH);
}

function fileCalls() {
  return getCalls.filter(({ path }) => urlParts(path).pathname.endsWith('/file'));
}

function orderDetailCalls(orderId) {
  return getCalls.filter(
    ({ path }) => urlParts(path).pathname === `${ORDERS_PATH}/${orderId}`,
  );
}

function importDetailCalls(importId) {
  return getCalls.filter(
    ({ path }) => urlParts(path).pathname === `${IMPORTS_PATH}/${importId}`,
  );
}

function handleGet(path, options = {}) {
  const url = urlParts(path);
  if (url.pathname === ORDERS_PATH) {
    const warehouseId = Number(url.searchParams.get('warehouse_id') || 0);
    const status = url.searchParams.get('status') || '';
    const limit = Number(url.searchParams.get('limit') || '0');
    const offset = Number(url.searchParams.get('offset') || '0');
    const all = server.orders
      .filter((order) => order.warehouse_id === warehouseId)
      .filter((order) => !status || order.status === status);
    return okJson({
      warehouse_id: warehouseId,
      orders: all.slice(offset, offset + limit),
      total: all.length,
      limit,
      offset,
    });
  }
  if (url.pathname.startsWith(`${ORDERS_PATH}/`)) {
    const orderId = decodeURIComponent(url.pathname.slice(ORDERS_PATH.length + 1));
    const detail = server.orderDetails[orderId];
    if (!detail) return errorJson({ error: 'prewarehouse_outbound_not_found' }, 404);
    return okJson(detail);
  }
  if (url.pathname === IMPORTS_PATH) {
    if (server.historyHandler) {
      const result = server.historyHandler(url, options);
      if (result !== undefined && result !== null) return result;
    }
    if ((server.historyFailures || 0) > 0) {
      server.historyFailures -= 1;
      return errorJson({ error: 'temporary_failure' }, 500);
    }
    const warehouseId = Number(url.searchParams.get('warehouse_id') || 0);
    const status = url.searchParams.get('status') || '';
    const limit = Number(url.searchParams.get('limit') || '0');
    const offset = Number(url.searchParams.get('offset') || '0');
    const all = server.imports
      .filter((item) => item.warehouse_id === warehouseId)
      .filter((item) => !status || item.status === status);
    return okJson({
      warehouse_id: warehouseId,
      imports: all.slice(offset, offset + limit),
      total: all.length,
      limit,
      offset,
    });
  }
  if (url.pathname.startsWith(`${IMPORTS_PATH}/`)) {
    const rest = url.pathname.slice(IMPORTS_PATH.length + 1);
    if (rest.endsWith('/file')) {
      if ((server.fileFailures || 0) > 0) {
        server.fileFailures -= 1;
        return errorJson({ error: 'temporary_failure' }, 500);
      }
      if (server.fileHandler) {
        const result = server.fileHandler(rest, options);
        if (result !== undefined && result !== null) return result;
      }
      return okBlob(new Blob(['xlsx-original-bytes'], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      }));
    }
    const importId = decodeURIComponent(rest);
    if (server.detailHandler) {
      const result = server.detailHandler(importId, options);
      if (result !== undefined && result !== null) return result;
    }
    const detail = server.details[importId];
    if (!detail) return errorJson({ error: 'prewarehouse_outbound_import_not_found' }, 404);
    return okJson(detail);
  }
  throw new Error(`Unexpected api.get call: ${path}`);
}

function resetServer() {
  server = {
    orders: [],
    orderDetails: { [CREATED_ORDER_ID]: CREATED_ORDER },
    imports: [
      PARSED_SUMMARY,
      CONFIRMED_SUMMARY,
      ERROR_SUMMARY,
      EMPTY_SUMMARY,
    ],
    details: {
      [IMPORT_PARSED_ID]: PARSED_IMPORT,
      [IMPORT_CONFIRMED_ID]: CONFIRMED_IMPORT,
      [IMPORT_ERROR_ID]: ERROR_IMPORT,
      [IMPORT_EMPTY_ID]: EMPTY_IMPORT,
      [IMPORT_W2_ID]: WAREHOUSE_TWO_IMPORT,
    },
    historyFailures: 0,
    fileFailures: 0,
    historyHandler: null,
    detailHandler: null,
    uploadHandler: null,
    confirmHandler: null,
    fileHandler: null,
  };
  getCalls = [];
  postCalls = [];
  postFormCalls = [];
  api.get.mockReset();
  api.post.mockReset();
  api.postForm.mockReset();
  api.get.mockImplementation((path, options) => {
    getCalls.push({ path, options });
    return handleGet(path, options);
  });
  api.post.mockImplementation((path, payload, options) => {
    postCalls.push({ path, payload, options });
    const match = new RegExp(
      `^${IMPORTS_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/([^/]+)/confirm$`,
    ).exec(urlParts(path).pathname);
    if (!match || !server.confirmHandler) {
      throw new Error(`Unexpected api.post call: ${path}`);
    }
    return server.confirmHandler(decodeURIComponent(match[1]), payload, options);
  });
  api.postForm.mockImplementation((path, formData, options) => {
    postFormCalls.push({ path, formData, options });
    if (path !== IMPORTS_PATH || !server.uploadHandler) {
      throw new Error(`Unexpected api.postForm call: ${path}`);
    }
    return server.uploadHandler(formData, options);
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

async function renderPageAndWait() {
  const view = render(routerTree());
  await screen.findByText('当前仓库暂无出库单。');
  return view;
}

async function openImports(expectedFileName = 'outbound-good.xlsx') {
  fireEvent.click(screen.getByTestId('prewarehouse-outbound-imports-toggle'));
  const panel = screen.getByTestId('prewarehouse-outbound-imports');
  if (expectedFileName) await within(panel).findByText(expectedFileName);
  return panel;
}

function historyRow(panel, fileName) {
  const history = panel.querySelector('.prewarehouse-import-history');
  return within(history).getByText(fileName).closest('tr');
}

function metaValue(root, label) {
  const labelNode = within(root).getAllByText(label)
    .find((node) => node.classList.contains('detail-label'));
  return labelNode?.closest('.prewarehouse-detail-field')?.textContent || '';
}

function xlsxFile(name = 'outbound-good.xlsx', bytes = '0123456789') {
  return new File([bytes], name, {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
}

function selectFile(panel, file) {
  const input = within(panel).getByLabelText('选择出库清单 .xlsx 文件');
  fireEvent.change(input, { target: { files: [file] } });
}

beforeEach(async () => {
  vi.clearAllMocks();
  warehouseState.warehouseId = 1;
  authState.user = { role: 'SHIPYARD_MANAGER' };
  window.localStorage.clear();
  resetServer();
  originalCreateObjectURL = URL.createObjectURL;
  originalRevokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = vi.fn(() => 'blob:outbound-import-original');
  URL.revokeObjectURL = vi.fn();
  await i18n.changeLanguage('zh-CN');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
});

test('F175 导入清单入口按角色/仓库显示：写角色可上传，读角色可浏览但不能上传或确认', async () => {
  for (const role of ['ADMIN', 'SHIPYARD_MANAGER', 'OUTBOUND']) {
    cleanup();
    resetServer();
    authState.user = { role };
    render(routerTree());
    await screen.findByText('当前仓库暂无出库单。');
    expect(screen.getByRole('button', { name: '导入出库需求 Excel' })).toBeInTheDocument();
    expect(getCalls.some(({ path }) => urlParts(path).pathname === IMPORTS_PATH)).toBe(false);
    const panel = await openImports();
    expect(within(panel).getByLabelText('选择出库清单 .xlsx 文件')).toBeInTheDocument();
    expect(within(panel).getByTestId('prewarehouse-outbound-import-upload-button')).toBeDisabled();
    const confirmedRow = historyRow(panel, 'outbound-confirmed.xlsx');
    fireEvent.click(within(confirmedRow).getByRole('button', { name: '查看详情' }));
    const confirmedDetail = await within(panel).findByTestId('prewarehouse-outbound-import-detail');
    expect(confirmedDetail).toHaveTextContent(CREATED_ORDER_ID);
    expect(within(confirmedDetail).getByRole('button', {
      name: '查看出库单',
    })).toBeInTheDocument();
    expect(historyCalls()).toHaveLength(1);
  }

  for (const role of ['VIEWER', 'RECEIVER', 'USER']) {
    cleanup();
    resetServer();
    authState.user = { role };
    render(routerTree());
    await screen.findByText('当前仓库暂无出库单。');
    const panel = await openImports();
    expect(within(panel).queryByLabelText('选择出库清单 .xlsx 文件')).toBeNull();
    expect(within(panel).queryByTestId('prewarehouse-outbound-import-upload-button')).toBeNull();
    expect(within(panel).getByText(
      '当前角色可查看、下载和核对导入预览，但不能上传或确认导入。',
    )).toBeInTheDocument();
    fireEvent.click(within(historyRow(panel, 'outbound-good.xlsx')).getByRole('button', {
      name: '查看预览',
    }));
    const preview = await within(panel).findByTestId('prewarehouse-outbound-import-preview');
    expect(metaValue(preview, '来源单据号')).toContain('DOC-175');
    expect(within(preview).queryByTestId('prewarehouse-outbound-import-confirm-button')).toBeNull();
  }

  cleanup();
  resetServer();
  authState.user = { role: 'ADMIN' };
  warehouseState.warehouseId = null;
  render(routerTree());
  expect(screen.queryByRole('button', { name: '导入出库需求 Excel' })).toBeNull();
  expect(api.get).not.toHaveBeenCalled();
});

test('F175 导入历史每页 50 条，状态筛选回到第一页并保留总量', async () => {
  server.imports = Array.from({ length: 51 }, (_, index) => ({
    ...PARSED_SUMMARY,
    import_id: `history-${String(index).padStart(2, '0')}`,
    file_name: `history-${String(index).padStart(2, '0')}.xlsx`,
    source_document_no: `DOC-H-${index}`,
    status: index < 25 ? 'PARSED' : 'CONFIRMED',
    can_confirm: index < 25,
    uploaded_at: `2026-12-27T10:${String(index).padStart(2, '0')}:00`,
  }));
  await renderPageAndWait();
  const panel = await openImports('history-00.xlsx');

  expect(within(panel).getAllByRole('button', { name: '查看预览' })).toHaveLength(50);
  expect(within(panel).getByText('第 1 / 2 页（共 51 条）')).toBeInTheDocument();
  fireEvent.click(within(panel).getByRole('button', { name: '下一页' }));
  await within(panel).findByText('history-50.xlsx');
  await waitFor(() => {
    const params = urlParts(historyCalls().at(-1).path).searchParams;
    expect(params.get('offset')).toBe('50');
    expect(params.get('limit')).toBe('50');
    expect(params.get('status')).toBeNull();
  });
  expect(within(panel).queryByText('history-00.xlsx')).toBeNull();

  fireEvent.change(within(panel).getByLabelText('按导入状态筛选'), {
    target: { value: 'CONFIRMED' },
  });
  await within(panel).findByText('history-25.xlsx');
  await waitFor(() => {
    const params = urlParts(historyCalls().at(-1).path).searchParams;
    expect(params.get('status')).toBe('CONFIRMED');
    expect(params.get('offset')).toBe('0');
  });
  expect(within(panel).queryByText('history-00.xlsx')).toBeNull();
  expect(within(panel).getByText('history-50.xlsx')).toBeInTheDocument();
  expect(within(panel).getByText('第 1 / 1 页（共 26 条）')).toBeInTheDocument();
  expect(within(panel).getAllByRole('button', { name: '查看预览' })).toHaveLength(26);
  expect(postCalls).toHaveLength(0);
  expect(postFormCalls).toHaveLength(0);
});

test('F175 导入历史加载失败可重试，空态与筛选空态可读', async () => {
  server.imports = [];
  server.historyFailures = 1;
  await renderPageAndWait();
  fireEvent.click(screen.getByTestId('prewarehouse-outbound-imports-toggle'));
  const panel = screen.getByTestId('prewarehouse-outbound-imports');
  const alert = await within(panel).findByTestId('prewarehouse-outbound-import-history-error');
  expect(alert).toHaveTextContent('导入批次加载失败 → 请点击「重试」再试。');
  fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
  await within(panel).findByText('当前仓库暂无导入批次。');
  expect(historyCalls()).toHaveLength(2);

  server.imports = [PARSED_SUMMARY];
  fireEvent.click(within(panel).getByRole('button', { name: '刷新导入清单' }));
  await within(panel).findByText('outbound-good.xlsx');
  fireEvent.change(within(panel).getByLabelText('按导入状态筛选'), {
    target: { value: 'CONFIRMED' },
  });
  await within(panel).findByText('当前筛选下没有导入批次。');
  expect(within(panel).queryByText('outbound-good.xlsx')).toBeNull();
  expect(historyCalls().at(-1).path).toContain('status=CONFIRMED');
  expect(postCalls).toHaveLength(0);
  expect(postFormCalls).toHaveLength(0);
});

test('F175 选择/拖入 .xlsx 不提前上传；严格 FormData、上传锁重、201 展示只读完整预览', async () => {
  await renderPageAndWait();
  const panel = await openImports();
  const selectedNode = within(panel).getByTestId('prewarehouse-outbound-import-selected-file');
  expect(selectedNode).toHaveTextContent('尚未选择文件');
  expect(within(panel).getByTestId('prewarehouse-outbound-import-upload-button')).toBeDisabled();
  expect(postFormCalls).toHaveLength(0);

  selectFile(panel, xlsxFile('notes.csv', 'not-a-workbook'));
  expect(within(panel).getByTestId('prewarehouse-outbound-import-upload-error'))
    .toHaveTextContent('仅支持 .xlsx 文件 → 请重新选择。');
  expect(selectedNode).toHaveTextContent('尚未选择文件');
  expect(within(panel).getByTestId('prewarehouse-outbound-import-upload-button')).toBeDisabled();
  expect(postFormCalls).toHaveLength(0);

  const file = xlsxFile();
  selectFile(panel, file);
  expect(selectedNode).toHaveTextContent('已选文件：outbound-good.xlsx（10 B）');
  expect(within(panel).queryByTestId('prewarehouse-outbound-import-upload-error')).toBeNull();
  expect(postFormCalls).toHaveLength(0);
  expect(postCalls).toHaveLength(0);

  fireEvent.click(within(panel).getByRole('button', { name: '取消选择' }));
  expect(selectedNode).toHaveTextContent('尚未选择文件');
  expect(within(panel).getByTestId('prewarehouse-outbound-import-upload-button')).toBeDisabled();
  expect(postFormCalls).toHaveLength(0);

  const uploadGate = deferred();
  let capturedForm = null;
  server.uploadHandler = (form) => {
    capturedForm = form;
    return uploadGate.promise;
  };
  fireEvent.drop(within(panel).getByTestId('prewarehouse-outbound-import-dropzone'), {
    dataTransfer: { files: [file], types: ['Files'] },
  });
  expect(selectedNode).toHaveTextContent('已选文件：outbound-good.xlsx（10 B）');
  expect(postFormCalls).toHaveLength(0);

  fireEvent.click(within(panel).getByTestId('prewarehouse-outbound-import-upload-button'));
  const busyButton = await within(panel).findByRole('button', { name: '正在上传…' });
  expect(busyButton).toBeDisabled();
  expect(within(panel).getByRole('button', { name: '取消选择' })).toBeDisabled();
  fireEvent.click(busyButton);
  expect(postFormCalls).toHaveLength(1);
  expect(api.post.mock.calls).toHaveLength(0);
  expect(capturedForm).toBeInstanceOf(FormData);
  expect(Array.from(capturedForm.keys())).toEqual(['warehouse_id', 'file']);
  expect(capturedForm.get('warehouse_id')).toBe('1');
  expect(capturedForm.get('file').name).toBe('outbound-good.xlsx');
  expect(capturedForm.get('file').size).toBe(10);
  expect(postFormCalls[0].path).toBe(IMPORTS_PATH);

  const historyBefore = historyCalls().length;
  await act(async () => {
    uploadGate.resolve(okJson(PARSED_IMPORT, 201));
  });
  const preview = await within(panel).findByTestId('prewarehouse-outbound-import-preview');
  await waitFor(() => expect(historyCalls().length).toBeGreaterThan(historyBefore));
  expect(postFormCalls).toHaveLength(1);
  expect(postCalls).toHaveLength(0);
  expect(within(panel).getByTestId('prewarehouse-outbound-import-selected-file'))
    .toHaveTextContent('尚未选择文件');
  expect(within(panel).getByText('上传成功，已显示完整预览；请核对后再确认导入。'))
    .toBeInTheDocument();

  const meta = within(preview).getByTestId('prewarehouse-outbound-import-meta');
  expect(metaValue(meta, '原文件名')).toContain('outbound-good.xlsx');
  expect(metaValue(meta, '文件大小')).toContain('2.0 KB');
  expect(metaValue(meta, '工作表')).toContain('启东发货单');
  expect(metaValue(meta, '来源单据号')).toContain('DOC-175');
  expect(metaValue(meta, '发放日期（原值）')).toContain('2026/12/25');
  expect(metaValue(meta, '数据行数')).toContain('2');
  expect(metaValue(meta, '错误数')).toContain('0');
  expect(metaValue(meta, '后端允许确认')).toContain('是');
  expect(metaValue(meta, '上传人')).toContain('manager1');
  expect(metaValue(meta, '上传时间')).toContain('2026-12-27 10:00');

  expect(within(preview).getAllByRole('columnheader').map((node) => node.textContent)).toEqual([
    'Excel 行号',
    '序号',
    '工程号',
    '托盘号',
    '物资规格',
    '数量',
    '单位',
    '保管员',
    '备注',
    '行错误',
  ]);
  const rows = within(preview).getAllByTestId('prewarehouse-outbound-import-row');
  expect(rows).toHaveLength(2);
  expect(rows[0]).toHaveTextContent('4');
  expect(rows[0]).toHaveTextContent('12.5');
  expect(rows[0]).toHaveTextContent('H-175');
  expect(rows[0]).toHaveTextContent('P-175');
  expect(rows[0]).toHaveTextContent('规格甲');
  expect(rows[0]).toHaveTextContent('首批到货');
  expect(rows[1]).toHaveTextContent('3');
  expect(rows[1]).toHaveTextContent('规格乙');
  expect(rows[1]).toHaveTextContent('—');
  expect(preview.querySelectorAll('input,select,textarea')).toHaveLength(0);
  expect(within(preview).getByTestId('prewarehouse-outbound-import-confirm-button')).toBeEnabled();
  expect(within(preview).getByText('只读预览：不能修改字段、字段映射或删除行；请修正源文件后重新上传。'))
    .toBeInTheDocument();
  expect(postCalls).toHaveLength(0);
});

test('F175 上传返回 200 的既有待确认预览同样完整展示且不自动确认', async () => {
  server.uploadHandler = () => okJson(PARSED_IMPORT, 200);
  await renderPageAndWait();
  const panel = await openImports();
  selectFile(panel, xlsxFile());
  fireEvent.click(within(panel).getByTestId('prewarehouse-outbound-import-upload-button'));
  const preview = await within(panel).findByTestId('prewarehouse-outbound-import-preview');
  expect(metaValue(preview, '来源单据号')).toContain('DOC-175');
  expect(within(preview).getAllByTestId('prewarehouse-outbound-import-row')).toHaveLength(2);
  expect(within(preview).getByTestId('prewarehouse-outbound-import-confirm-button')).toBeEnabled();
  expect(postFormCalls).toHaveLength(1);
  expect(postCalls).toHaveLength(0);
  expect(orderDetailCalls(CREATED_ORDER_ID)).toHaveLength(0);
});

test('F175 上传 422 全部诊断与行错误可见、网络失败保留文件并可重试', async () => {
  await renderPageAndWait();
  const panel = await openImports();
  const file = xlsxFile('invalid.xlsx', 'invalid-bytes');
  selectFile(panel, file);
  const selectedNode = within(panel).getByTestId('prewarehouse-outbound-import-selected-file');
  expect(selectedNode).toHaveTextContent('invalid.xlsx');

  server.uploadHandler = () => errorJson({
    error: 'prewarehouse_outbound_import_invalid',
    reason: 'HEADER_NOT_FOUND',
    message: '未找到出库导入表头',
    field: 'sheet',
    errors: [{ field: 'file', message: '文件内容不符合模板' }],
    row_errors: [{
      row_no: 7,
      field: 'material_spec',
      column: 'E',
      code: 'MATERIAL_SPEC_CONFLICT',
      message: '规格冲突',
    }],
  }, 422);
  fireEvent.click(within(panel).getByTestId('prewarehouse-outbound-import-upload-button'));
  const uploadError = await within(panel).findByTestId('prewarehouse-outbound-import-upload-error');
  expect(uploadError).toHaveTextContent('未找到出库导入表头');
  expect(uploadError).toHaveTextContent('字段：sheet');
  expect(uploadError).toHaveTextContent('file');
  expect(uploadError).toHaveTextContent('文件内容不符合模板');
  expect(uploadError).toHaveTextContent('第 7 行');
  expect(uploadError).toHaveTextContent('material_spec');
  expect(uploadError).toHaveTextContent('规格冲突');
  expect(within(panel).queryByTestId('prewarehouse-outbound-import-preview')).toBeNull();
  expect(selectedNode).toHaveTextContent('invalid.xlsx');
  expect(within(panel).getByTestId('prewarehouse-outbound-import-upload-button')).toBeEnabled();

  let attempts = 0;
  server.uploadHandler = () => {
    attempts += 1;
    return attempts === 1
      ? Promise.reject(new Error('network down'))
      : okJson(PARSED_IMPORT, 201);
  };
  fireEvent.click(within(panel).getByTestId('prewarehouse-outbound-import-upload-button'));
  await waitFor(() => {
    expect(within(panel).getByTestId('prewarehouse-outbound-import-upload-error'))
      .toHaveTextContent('上传失败 → 请检查文件和网络后重试。');
  });
  expect(within(panel).queryByTestId('prewarehouse-outbound-import-preview')).toBeNull();
  expect(selectedNode).toHaveTextContent('invalid.xlsx');
  expect(within(panel).getByTestId('prewarehouse-outbound-import-upload-button')).toBeEnabled();

  fireEvent.click(within(panel).getByTestId('prewarehouse-outbound-import-upload-button'));
  const preview = await within(panel).findByTestId('prewarehouse-outbound-import-preview');
  expect(metaValue(preview, '原文件名')).toContain('outbound-good.xlsx');
  expect(postFormCalls).toHaveLength(3);
  expect(postFormCalls.every((call) => call.formData.get('file').name === 'invalid.xlsx')).toBe(true);
  expect(within(panel).queryByTestId('prewarehouse-outbound-import-upload-error')).toBeNull();
  expect(postCalls).toHaveLength(0);
});

test('F175 同文件已确认的 409 提示已有订单且可打开，不生成假预览并保留所选文件', async () => {
  server.uploadHandler = () => errorJson({
    error: 'prewarehouse_outbound_import_conflict',
    reason: 'FILE_ALREADY_CONFIRMED',
    message: '同仓同字节的文件已经确认并生成出库单，不能再次导入',
    import_id: IMPORT_CONFIRMED_ID,
    created_order_id: CREATED_ORDER_ID,
  }, 409);
  await renderPageAndWait();
  const panel = await openImports();
  selectFile(panel, xlsxFile());
  fireEvent.click(within(panel).getByTestId('prewarehouse-outbound-import-upload-button'));
  const conflict = await within(panel).findByTestId('prewarehouse-outbound-import-conflict');
  expect(conflict).toHaveTextContent('同仓同字节的文件已经确认并生成出库单，不能再次导入');
  expect(within(panel).queryByTestId('prewarehouse-outbound-import-preview')).toBeNull();
  expect(within(panel).getByTestId('prewarehouse-outbound-import-selected-file'))
    .toHaveTextContent('outbound-good.xlsx');
  expect(within(panel).getByRole('button', { name: '取消选择' })).toBeEnabled();
  expect(postFormCalls).toHaveLength(1);
  expect(postCalls).toHaveLength(0);

  fireEvent.click(within(conflict).getByRole('button', { name: '查看出库单' }));
  const dialog = await screen.findByRole('dialog', { name: '出库单详情' });
  await within(dialog).findByText('出库单概况');
  await within(dialog).findByText('DOC-175');
  expect(within(dialog).getAllByText('待出库').length).toBeGreaterThan(0);
  expect(orderDetailCalls(CREATED_ORDER_ID)).toHaveLength(1);
  expect(postCalls).toHaveLength(0);
});

test('F175 错误批逐行列全 field/原因、禁用确认；0 行批也禁用并说明原因', async () => {
  await renderPageAndWait();
  const panel = await openImports();
  server.uploadHandler = () => okJson(ERROR_IMPORT, 201);
  selectFile(panel, xlsxFile('outbound-errors.xlsx'));
  fireEvent.click(within(panel).getByTestId('prewarehouse-outbound-import-upload-button'));
  let preview = await within(panel).findByTestId('prewarehouse-outbound-import-preview');
  expect(metaValue(preview, '错误数')).toContain('2');
  expect(metaValue(preview, '后端允许确认')).toContain('否');
  expect(within(preview).getByText('导入存在错误行，请按错误明细修正源文件后重新上传。'))
    .toBeInTheDocument();
  const aggregate = within(preview).getByTestId('prewarehouse-outbound-import-row-errors');
  expect(aggregate).toHaveTextContent('错误明细（2 项）');
  expect(aggregate).toHaveTextContent('第 7 行');
  expect(aggregate).toHaveTextContent('material_spec');
  expect(aggregate).toHaveTextContent('MATERIAL_SPEC_CONFLICT');
  expect(aggregate).toHaveTextContent('同一行物资规格与物资描述不一致，需修正后重新上传');
  expect(aggregate).toHaveTextContent('第 9 行');
  expect(aggregate).toHaveTextContent('requested_quantity');
  expect(aggregate).toHaveTextContent('数量必须大于 0');
  const errorRows = within(preview).getAllByTestId('prewarehouse-outbound-import-row');
  expect(errorRows).toHaveLength(2);
  expect(errorRows[0]).toHaveTextContent('MATERIAL_SPEC_CONFLICT');
  expect(errorRows[1]).toHaveTextContent('数量必须大于 0');
  const confirmButton = within(preview).getByTestId('prewarehouse-outbound-import-confirm-button');
  expect(confirmButton).toBeDisabled();
  fireEvent.click(confirmButton);
  expect(postCalls).toHaveLength(0);

  fireEvent.click(within(historyRow(panel, 'outbound-empty.xlsx')).getByRole('button', {
    name: '查看预览',
  }));
  await waitFor(() => {
    expect(within(panel).getByTestId('prewarehouse-outbound-import-preview'))
      .toHaveTextContent('outbound-empty.xlsx');
  });
  preview = within(panel).getByTestId('prewarehouse-outbound-import-preview');
  expect(metaValue(preview, '数据行数')).toContain('0');
  expect(within(preview).getByText('导入没有有效数据行，不能确认建单。')).toBeInTheDocument();
  expect(within(preview).getByText('没有数据行。')).toBeInTheDocument();
  expect(within(preview).getByTestId('prewarehouse-outbound-import-confirm-button')).toBeDisabled();
  expect(postCalls).toHaveLength(0);
});

test('F175 确认前弹确认框可取消；201 只 POST confirm 一次、锁重并刷新列表后 GET 新单详情', async () => {
  server.uploadHandler = () => okJson(PARSED_IMPORT, 201);
  await renderPageAndWait();
  const panel = await openImports();
  selectFile(panel, xlsxFile());
  fireEvent.click(within(panel).getByTestId('prewarehouse-outbound-import-upload-button'));
  const preview = await within(panel).findByTestId('prewarehouse-outbound-import-preview');
  expect(within(preview).getByTestId('prewarehouse-outbound-import-confirm-button')).toBeEnabled();

  fireEvent.click(within(preview).getByTestId('prewarehouse-outbound-import-confirm-button'));
  let confirmDialog = await screen.findByRole('dialog', { name: '确认导入' });
  expect(confirmDialog).toHaveTextContent('DOC-175');
  expect(confirmDialog).toHaveTextContent('将生成出库行数2');
  expect(confirmDialog).toHaveTextContent('待出库单（PENDING）');
  expect(postCalls).toHaveLength(0);
  fireEvent.click(within(confirmDialog).getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '确认导入' })).toBeNull());
  expect(postCalls).toHaveLength(0);
  expect(within(panel).getByTestId('prewarehouse-outbound-import-preview')).toBeInTheDocument();

  fireEvent.click(within(preview).getByTestId('prewarehouse-outbound-import-confirm-button'));
  confirmDialog = await screen.findByRole('dialog', { name: '确认导入' });
  const gate = deferred();
  let confirmPayload;
  let confirmImportId;
  server.confirmHandler = (importId, payload) => {
    confirmImportId = importId;
    confirmPayload = payload;
    return gate.promise;
  };
  const historyBefore = historyCalls().length;
  const ordersBefore = listCalls().length;
  fireEvent.click(within(confirmDialog).getByRole('button', { name: '确认导入' }));
  await waitFor(() => expect(postCalls).toHaveLength(1));
  const confirmingButton = within(confirmDialog).getByRole('button', { name: '正在确认…' });
  expect(confirmingButton).toBeDisabled();
  fireEvent.click(confirmingButton);
  expect(postCalls).toHaveLength(1);
  expect(confirmImportId).toBe(IMPORT_PARSED_ID);
  expect(confirmPayload).toBeUndefined();
  expect(postCalls[0].path).toBe(`${IMPORTS_PATH}/${IMPORT_PARSED_ID}/confirm`);
  expect(urlParts(postCalls[0].path).search).toBe('');

  server.orders = [CREATED_ORDER];
  server.imports = server.imports.map((item) => (
    item.import_id === IMPORT_PARSED_ID
      ? { ...item, status: 'CONFIRMED', can_confirm: false, created_order_id: CREATED_ORDER_ID }
      : item
  ));
  await act(async () => {
    gate.resolve(okJson({ import: CONFIRMED_AFTER, order: CREATED_ORDER }, 201));
  });

  const orderDialog = await screen.findByRole('dialog', { name: '出库单详情' });
  await within(orderDialog).findByText('出库单概况');
  expect(screen.queryByRole('dialog', { name: '确认导入' })).toBeNull();
  const lines = within(orderDialog).getAllByTestId('prewarehouse-outbound-line');
  expect(lines).toHaveLength(2);
  expect(lines[0]).toHaveTextContent('H-175');
  expect(lines[0]).toHaveTextContent('规格甲');
  expect(lines[0]).toHaveTextContent('12.5');
  expect(lines[0]).toHaveTextContent('待出库');
  expect(lines[1]).toHaveTextContent('规格乙');
  expect(lines[1]).toHaveTextContent('3');
  expect(within(orderDialog).getByText('需求合计').parentElement).toHaveTextContent('15.5');
  expect(orderDetailCalls(CREATED_ORDER_ID)).toHaveLength(1);
  expect(postCalls).toHaveLength(1);
  expect(postCalls.every(({ path }) => urlParts(path).pathname.endsWith('/confirm'))).toBe(true);
  expect(postCalls.some(({ path }) => urlParts(path).pathname === ORDERS_PATH)).toBe(false);
  await waitFor(() => expect(listCalls().length).toBeGreaterThan(ordersBefore));
  await waitFor(() => expect(historyCalls().length).toBeGreaterThan(historyBefore));
  await waitFor(() => {
    expect(within(panel).getByTestId('prewarehouse-outbound-import-preview')).toHaveTextContent('已确认');
  });
  expect(within(panel).getByTestId('prewarehouse-outbound-import-preview'))
    .toHaveTextContent(CREATED_ORDER_ID);
  expect(within(panel).getByText(`导入已确认，已生成待出库单 ${CREATED_ORDER_ID}。`))
    .toBeInTheDocument();
  await waitFor(() => {
    expect(historyRow(panel, 'outbound-good.xlsx')).toHaveTextContent('已确认');
  });
  expect(window.localStorage.length).toBe(0);
});

test('F175 重复确认返回 200 也提示成功、刷新并打开同一出库单，不用手工建单绕过', async () => {
  server.confirmHandler = () => okJson({ import: CONFIRMED_AFTER, order: CREATED_ORDER }, 200);
  await renderPageAndWait();
  const panel = await openImports();
  fireEvent.click(within(historyRow(panel, 'outbound-good.xlsx')).getByRole('button', {
    name: '查看预览',
  }));
  const preview = await within(panel).findByTestId('prewarehouse-outbound-import-preview');
  fireEvent.click(within(preview).getByTestId('prewarehouse-outbound-import-confirm-button'));
  const confirmDialog = await screen.findByRole('dialog', { name: '确认导入' });
  fireEvent.click(within(confirmDialog).getByRole('button', { name: '确认导入' }));

  const orderDialog = await screen.findByRole('dialog', { name: '出库单详情' });
  await within(orderDialog).findByText('出库单概况');
  expect(within(panel).getByText(`该导入此前已确认，已打开对应待出库单 ${CREATED_ORDER_ID}。`))
    .toBeInTheDocument();
  expect(within(orderDialog).getAllByTestId('prewarehouse-outbound-line')).toHaveLength(2);
  expect(postCalls).toHaveLength(1);
  expect(postCalls[0].payload).toBeUndefined();
  expect(postCalls[0].path).toBe(`${IMPORTS_PATH}/${IMPORT_PARSED_ID}/confirm`);
  expect(orderDetailCalls(CREATED_ORDER_ID)).toHaveLength(1);
  expect(postCalls.some(({ path }) => urlParts(path).pathname === ORDERS_PATH)).toBe(false);
});

test('F175 确认 409/422/网络失败保留预览与原因，重试仍用同一 import 的 confirm', async () => {
  const blockers = [
    () => errorJson({
      error: 'prewarehouse_outbound_import_conflict',
      reason: 'IMPORT_STATUS_INVALID',
      message: '导入已被其他管理员确认',
      field: 'status',
    }, 409),
    () => errorJson({
      error: 'prewarehouse_outbound_import_invalid',
      message: '确认数量校验失败',
      field: 'rows[1].requested_quantity',
      errors: [{ row_no: 9, field: 'requested_quantity', message: '数量必须大于 0' }],
    }, 422),
    () => Promise.reject(new Error('network down')),
    () => okJson({ import: CONFIRMED_AFTER, order: CREATED_ORDER }, 201),
  ];
  server.confirmHandler = () => blockers.shift()();
  await renderPageAndWait();
  const panel = await openImports();
  fireEvent.click(within(historyRow(panel, 'outbound-good.xlsx')).getByRole('button', {
    name: '查看预览',
  }));
  const preview = await within(panel).findByTestId('prewarehouse-outbound-import-preview');
  fireEvent.click(within(preview).getByTestId('prewarehouse-outbound-import-confirm-button'));
  const confirmDialog = await screen.findByRole('dialog', { name: '确认导入' });

  fireEvent.click(within(confirmDialog).getByRole('button', { name: '确认导入' }));
  let confirmError = await within(confirmDialog).findByTestId('prewarehouse-outbound-import-confirm-error');
  expect(confirmError).toHaveTextContent('导入已被其他管理员确认');
  expect(confirmError).toHaveTextContent('字段：status');
  expect(within(panel).getByTestId('prewarehouse-outbound-import-preview')).toHaveTextContent('DOC-175');
  expect(orderDetailCalls(CREATED_ORDER_ID)).toHaveLength(0);

  let retryButton = within(confirmDialog).getByRole('button', { name: '确认导入' });
  await waitFor(() => expect(retryButton).toBeEnabled());
  fireEvent.click(retryButton);
  await waitFor(() => {
    expect(within(confirmDialog).getByTestId('prewarehouse-outbound-import-confirm-error'))
      .toHaveTextContent('确认数量校验失败');
  });
  confirmError = within(confirmDialog).getByTestId('prewarehouse-outbound-import-confirm-error');
  expect(confirmError).toHaveTextContent('字段：rows[1].requested_quantity');
  expect(confirmError).toHaveTextContent('第 9 行');
  expect(confirmError).toHaveTextContent('数量必须大于 0');
  expect(within(panel).getByTestId('prewarehouse-outbound-import-preview')).toBeInTheDocument();
  expect(orderDetailCalls(CREATED_ORDER_ID)).toHaveLength(0);

  retryButton = within(confirmDialog).getByRole('button', { name: '确认导入' });
  await waitFor(() => expect(retryButton).toBeEnabled());
  fireEvent.click(retryButton);
  await waitFor(() => {
    expect(within(confirmDialog).getByTestId('prewarehouse-outbound-import-confirm-error'))
      .toHaveTextContent('网络异常，无法确定确认结果 → 请重试同一批次确认；不会改用手工建单。');
  });
  expect(within(panel).getByTestId('prewarehouse-outbound-import-preview')).toBeInTheDocument();
  expect(orderDetailCalls(CREATED_ORDER_ID)).toHaveLength(0);
  expect(postCalls).toHaveLength(3);
  expect(postCalls.every(({ path }) => (
    path === `${IMPORTS_PATH}/${IMPORT_PARSED_ID}/confirm`
  ))).toBe(true);
  expect(postCalls.every(({ payload }) => payload === undefined)).toBe(true);

  retryButton = within(confirmDialog).getByRole('button', { name: '确认导入' });
  await waitFor(() => expect(retryButton).toBeEnabled());
  fireEvent.click(retryButton);
  const orderDialog = await screen.findByRole('dialog', { name: '出库单详情' });
  await within(orderDialog).findByText('出库单概况');
  expect(postCalls).toHaveLength(4);
  expect(orderDetailCalls(CREATED_ORDER_ID)).toHaveLength(1);
  expect(screen.queryByRole('dialog', { name: '确认导入' })).toBeNull();
});

test('F175 VIEWER 点击下载才鉴权 GET 原件 Blob，下载后用 ObjectURL 并 revoke，失败可重试', async () => {
  authState.user = { role: 'VIEWER' };
  const clickedLinks = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function recordClick() {
    clickedLinks.push(this);
  });
  await renderPageAndWait();
  const panel = await openImports();
  expect(fileCalls()).toHaveLength(0);
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  expect(URL.revokeObjectURL).not.toHaveBeenCalled();

  const row = historyRow(panel, 'outbound-good.xlsx');
  server.fileFailures = 1;
  fireEvent.click(within(row).getByRole('button', { name: '下载原件' }));
  await within(panel).findByText('原件下载失败 → 请重试；不会改用公开链接。');
  expect(clickedLinks).toHaveLength(0);
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  expect(within(row).getByRole('button', { name: '下载原件' })).toBeEnabled();

  fireEvent.click(within(row).getByRole('button', { name: '下载原件' }));
  await waitFor(() => expect(clickedLinks).toHaveLength(1));
  expect(fileCalls()).toHaveLength(2);
  for (const call of fileCalls()) {
    expect(urlParts(call.path).pathname).toBe(`${IMPORTS_PATH}/${IMPORT_PARSED_ID}/file`);
    expect(urlParts(call.path).search).toBe('');
  }
  expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  expect(URL.createObjectURL.mock.calls[0][0]).toBeInstanceOf(Blob);
  expect(clickedLinks[0].getAttribute('href')).toBe('blob:outbound-import-original');
  expect(clickedLinks[0].download).toBe('outbound-good.xlsx');
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:outbound-import-original');
  expect(window.localStorage.length).toBe(0);
  expect(postCalls).toHaveLength(0);
  expect(postFormCalls).toHaveLength(0);
});

test('F175 切仓清空旧导入状态并忽略迟到的历史响应', async () => {
  const oldGate = deferred();
  server.imports = [PARSED_SUMMARY, WAREHOUSE_TWO_SUMMARY];
  server.historyHandler = (url) => {
    if (url.searchParams.get('warehouse_id') === '1') return oldGate.promise;
    return undefined;
  };
  const view = await renderPageAndWait();
  fireEvent.click(screen.getByTestId('prewarehouse-outbound-imports-toggle'));
  expect(screen.getByTestId('prewarehouse-outbound-imports')).toBeInTheDocument();
  await waitFor(() => expect(historyCalls()).toHaveLength(1));
  const oldCall = historyCalls()[0];
  expect(urlParts(oldCall.path).searchParams.get('warehouse_id')).toBe('1');
  expect(oldCall.options.signal).toBeInstanceOf(AbortSignal);
  expect(oldCall.options.signal.aborted).toBe(false);

  warehouseState.warehouseId = 2;
  view.rerender(routerTree());
  await screen.findByText('当前仓库暂无出库单。');
  expect(screen.queryByTestId('prewarehouse-outbound-imports')).toBeNull();
  expect(oldCall.options.signal.aborted).toBe(true);

  const panel = await openImports('warehouse-2.xlsx');
  expect(within(panel).queryByText('outbound-good.xlsx')).toBeNull();
  expect(within(panel).getByText('warehouse-2.xlsx')).toBeInTheDocument();
  await waitFor(() => {
    const latest = historyCalls().at(-1);
    expect(urlParts(latest.path).searchParams.get('warehouse_id')).toBe('2');
  });

  await act(async () => {
    oldGate.resolve(okJson({
      warehouse_id: 1,
      imports: [PARSED_SUMMARY],
      total: 1,
      limit: 50,
      offset: 0,
    }));
  });
  expect(within(panel).queryByText('outbound-good.xlsx')).toBeNull();
  expect(within(panel).getByText('warehouse-2.xlsx')).toBeInTheDocument();
});

test('F175 切仓中止旧仓预览请求，迟到详情不覆盖新仓预览', async () => {
  const oldDetailGate = deferred();
  server.imports = [PARSED_SUMMARY, WAREHOUSE_TWO_SUMMARY];
  server.detailHandler = (importId) => (
    importId === IMPORT_PARSED_ID ? oldDetailGate.promise : undefined
  );
  const view = await renderPageAndWait();
  const oldPanel = await openImports();
  fireEvent.click(within(historyRow(oldPanel, 'outbound-good.xlsx')).getByRole('button', {
    name: '查看预览',
  }));
  let oldDetailCall;
  await waitFor(() => {
    oldDetailCall = getCalls.find(({ path }) => (
      urlParts(path).pathname === `${IMPORTS_PATH}/${IMPORT_PARSED_ID}`
    ));
    expect(oldDetailCall).toBeDefined();
  });
  expect(oldDetailCall).toBeDefined();
  expect(oldDetailCall.options.signal.aborted).toBe(false);

  warehouseState.warehouseId = 2;
  view.rerender(routerTree());
  await screen.findByText('当前仓库暂无出库单。');
  expect(oldDetailCall.options.signal.aborted).toBe(true);
  expect(screen.queryByTestId('prewarehouse-outbound-imports')).toBeNull();

  const newPanel = await openImports('warehouse-2.xlsx');
  fireEvent.click(within(historyRow(newPanel, 'warehouse-2.xlsx')).getByRole('button', {
    name: '查看预览',
  }));
  const newPreview = await within(newPanel).findByTestId('prewarehouse-outbound-import-preview');
  await waitFor(() => expect(newPreview).toHaveTextContent('warehouse-2.xlsx'));
  expect(metaValue(newPreview, '来源单据号')).toContain('DOC-W2');

  await act(async () => {
    oldDetailGate.resolve(okJson(PARSED_IMPORT, 200));
  });
  expect(within(newPanel).getByTestId('prewarehouse-outbound-import-preview'))
    .toHaveTextContent('warehouse-2.xlsx');
  expect(within(newPanel).queryByText('DOC-175')).toBeNull();
  expect(within(newPanel).queryByText('outbound-good.xlsx')).toBeNull();
});

test('F176 A 已加载并打开确认框时切到 B 预览失败：清除旧批与确认框，错误归 B 且重试后确认 B', async () => {
  const bSummary = summary({
    import_id: IMPORT_CONFIRMED_ID,
    source_document_no: 'DOC-B',
    file_name: 'outbound-b.xlsx',
    file_sha256: 'b'.repeat(64),
  });
  const bDetail = {
    ...bSummary,
    rows: PARSED_ROWS.map((row) => ({ ...row, import_id: IMPORT_CONFIRMED_ID })),
    row_errors: [],
  };
  server.imports = [PARSED_SUMMARY, bSummary];
  server.details[IMPORT_CONFIRMED_ID] = bDetail;
  let bAttempts = 0;
  server.detailHandler = (importId) => {
    if (importId !== IMPORT_CONFIRMED_ID) return undefined;
    bAttempts += 1;
    if (bAttempts === 1) {
      return errorJson({
        error: 'prewarehouse_outbound_import_not_found',
        message: '批次 B 暂时无法读取',
      }, 503);
    }
    return okJson(bDetail, 200);
  };

  await renderPageAndWait();
  const panel = await openImports();
  fireEvent.click(within(historyRow(panel, 'outbound-good.xlsx')).getByRole('button', {
    name: '查看预览',
  }));
  const aPreview = await within(panel).findByTestId('prewarehouse-outbound-import-preview');
  expect(metaValue(aPreview, '导入批次号')).toContain(IMPORT_PARSED_ID);
  expect(within(aPreview).getByTestId('prewarehouse-outbound-import-confirm-button'))
    .toBeEnabled();
  fireEvent.click(within(aPreview).getByTestId('prewarehouse-outbound-import-confirm-button'));
  expect(await screen.findByRole('dialog', { name: '确认导入' })).toBeInTheDocument();
  expect(postCalls).toHaveLength(0);

  fireEvent.click(within(historyRow(panel, 'outbound-b.xlsx')).getByRole('button', {
    name: '查看预览',
  }));
  expect(screen.queryByRole('dialog', { name: '确认导入' })).toBeNull();
  expect(within(panel).queryByTestId('prewarehouse-outbound-import-preview')).toBeNull();
  expect(within(panel).queryByTestId('prewarehouse-outbound-import-confirm-button')).toBeNull();
  expect(within(panel).getByTestId('prewarehouse-outbound-import-preview-placeholder'))
    .toHaveTextContent('加载预览中…');
  expect(postCalls).toHaveLength(0);

  const previewError = await within(panel).findByTestId(
    'prewarehouse-outbound-import-preview-error',
  );
  expect(previewError).toHaveTextContent('导入批次号');
  expect(previewError).toHaveTextContent(IMPORT_CONFIRMED_ID);
  expect(previewError).toHaveTextContent('批次 B 暂时无法读取');
  expect(previewError).not.toHaveTextContent(IMPORT_PARSED_ID);
  expect(previewError).not.toHaveTextContent('DOC-175');
  expect(within(panel).queryByTestId('prewarehouse-outbound-import-preview')).toBeNull();
  expect(within(panel).queryByTestId('prewarehouse-outbound-import-confirm-button')).toBeNull();
  expect(postCalls).toHaveLength(0);
  expect(bAttempts).toBe(1);

  fireEvent.click(within(previewError).getByRole('button', { name: '重试' }));
  const bPreview = await within(panel).findByTestId('prewarehouse-outbound-import-preview');
  await waitFor(() => expect(bPreview).toHaveTextContent('outbound-b.xlsx'));
  expect(metaValue(bPreview, '导入批次号')).toContain(IMPORT_CONFIRMED_ID);
  expect(bPreview).not.toHaveTextContent(IMPORT_PARSED_ID);
  expect(within(panel).queryByTestId('prewarehouse-outbound-import-preview-error')).toBeNull();
  expect(bAttempts).toBe(2);
  const bConfirmButton = within(bPreview).getByTestId(
    'prewarehouse-outbound-import-confirm-button',
  );
  expect(bConfirmButton).toBeEnabled();

  const confirmedIds = [];
  server.confirmHandler = (importId) => {
    confirmedIds.push(importId);
    return okJson({
      import: {
        ...bDetail,
        status: 'CONFIRMED',
        can_confirm: false,
        created_order_id: CREATED_ORDER_ID,
      },
      order: CREATED_ORDER,
    }, 201);
  };
  fireEvent.click(bConfirmButton);
  const bConfirmDialog = await screen.findByRole('dialog', { name: '确认导入' });
  expect(bConfirmDialog).toHaveTextContent('DOC-B');
  expect(bConfirmDialog).not.toHaveTextContent('DOC-175');
  fireEvent.click(within(bConfirmDialog).getByRole('button', { name: '确认导入' }));
  await waitFor(() => expect(postCalls).toHaveLength(1));
  expect(postCalls[0].path).toBe(`${IMPORTS_PATH}/${IMPORT_CONFIRMED_ID}/confirm`);
  expect(postCalls[0].payload).toBeUndefined();
  expect(confirmedIds).toEqual([IMPORT_CONFIRMED_ID]);
  await screen.findByRole('dialog', { name: '出库单详情' });
});

test('F176 同仓快速切 A/B 时迟到的 A 详情不覆盖已展示的 B 预览', async () => {
  const gateA = deferred();
  const gateB = deferred();
  server.detailHandler = (importId) => {
    if (importId === IMPORT_PARSED_ID) return gateA.promise;
    if (importId === IMPORT_CONFIRMED_ID) return gateB.promise;
    return undefined;
  };
  await renderPageAndWait();
  const panel = await openImports();
  fireEvent.click(within(historyRow(panel, 'outbound-good.xlsx')).getByRole('button', {
    name: '查看预览',
  }));
  await waitFor(() => expect(importDetailCalls(IMPORT_PARSED_ID)).toHaveLength(1));
  fireEvent.click(within(historyRow(panel, 'outbound-confirmed.xlsx')).getByRole('button', {
    name: '查看预览',
  }));
  await waitFor(() => expect(importDetailCalls(IMPORT_CONFIRMED_ID)).toHaveLength(1));
  expect(importDetailCalls(IMPORT_PARSED_ID)[0].options.signal.aborted).toBe(true);

  await act(async () => {
    gateB.resolve(okJson(CONFIRMED_IMPORT, 200));
  });
  let preview = await within(panel).findByTestId('prewarehouse-outbound-import-preview');
  expect(metaValue(preview, '导入批次号')).toContain(IMPORT_CONFIRMED_ID);
  expect(preview).toHaveTextContent('outbound-confirmed.xlsx');

  await act(async () => {
    gateA.resolve(okJson(PARSED_IMPORT, 200));
  });
  preview = within(panel).getByTestId('prewarehouse-outbound-import-preview');
  expect(metaValue(preview, '导入批次号')).toContain(IMPORT_CONFIRMED_ID);
  expect(preview).toHaveTextContent('outbound-confirmed.xlsx');
  expect(preview).not.toHaveTextContent('outbound-good.xlsx');
  expect(postCalls).toHaveLength(0);
});

test('F176 上传 422 把冲突列、多表头行、候选/可见工作表转成可读诊断并忽略未知字段', async () => {
  server.uploadHandler = () => errorJson({
    error: 'prewarehouse_outbound_import_invalid',
    reason: 'HEADER_CONFLICT',
    message: '工作表表头存在重复映射列，无法唯一确定字段',
    field: 'sheet',
    conflicts: {
      ship_no: ['B', 'C'],
      material_spec: ['E', 'F'],
      ignored_conflict: { raw: 'SHOULD_NOT_RENDER' },
    },
    header_rows: [1, 4],
    candidate_sheets: ['汇总表', '交货明细'],
    visible_sheets: ['汇总表', '交货明细', '签字页'],
    row_no: 12,
    error_count: 3,
    row_errors: [{
      row_no: 7,
      field: 'requested_quantity',
      column: 'F',
      message: '数量必须大于 0',
    }],
    unknown_payload: { raw: 'SHOULD_NOT_RENDER' },
  }, 422);
  await renderPageAndWait();
  const panel = await openImports();
  selectFile(panel, xlsxFile('diagnostic.xlsx'));
  fireEvent.click(within(panel).getByTestId('prewarehouse-outbound-import-upload-button'));
  const uploadError = await within(panel).findByTestId(
    'prewarehouse-outbound-import-upload-error',
  );

  expect(uploadError).toHaveTextContent('工作表表头存在重复映射列，无法唯一确定字段');
  expect(uploadError).toHaveTextContent('字段：sheet');
  expect(uploadError).toHaveTextContent('ship_no');
  expect(uploadError).toHaveTextContent('冲突列：B、C');
  expect(uploadError).toHaveTextContent('material_spec');
  expect(uploadError).toHaveTextContent('冲突列：E、F');
  expect(uploadError).toHaveTextContent('候选表头行：第 1 行、第 4 行');
  expect(uploadError).toHaveTextContent('候选工作表：汇总表、交货明细');
  expect(uploadError).toHaveTextContent('可见工作表：汇总表、交货明细、签字页');
  expect(uploadError).toHaveTextContent('第 12 行');
  expect(uploadError).toHaveTextContent('错误数：3');
  expect(uploadError).toHaveTextContent('第 7 行');
  expect(uploadError).toHaveTextContent('requested_quantity');
  expect(uploadError).toHaveTextContent('数量必须大于 0');
  expect(uploadError).not.toHaveTextContent('SHOULD_NOT_RENDER');
  expect(uploadError).not.toHaveTextContent('unknown_payload');
  expect(uploadError).not.toHaveTextContent('[object Object]');
  expect(within(panel).queryByTestId('prewarehouse-outbound-import-preview')).toBeNull();
  expect(postCalls).toHaveLength(0);
});

test('F176 确认 409 显示顶层 row_no/error_count 并保留当前预览', async () => {
  server.confirmHandler = () => errorJson({
    error: 'prewarehouse_outbound_import_conflict',
    reason: 'IMPORT_HAS_ERRORS',
    message: '导入存在错误行，整批不可确认；请修正后重新上传',
    import_id: IMPORT_PARSED_ID,
    row_no: 12,
    error_count: 3,
    conflicts: { material_spec: ['E', 'F'] },
  }, 409);
  await renderPageAndWait();
  const panel = await openImports();
  fireEvent.click(within(historyRow(panel, 'outbound-good.xlsx')).getByRole('button', {
    name: '查看预览',
  }));
  const preview = await within(panel).findByTestId('prewarehouse-outbound-import-preview');
  fireEvent.click(within(preview).getByTestId('prewarehouse-outbound-import-confirm-button'));
  const confirmDialog = await screen.findByRole('dialog', { name: '确认导入' });
  fireEvent.click(within(confirmDialog).getByRole('button', { name: '确认导入' }));

  const confirmError = await within(confirmDialog).findByTestId(
    'prewarehouse-outbound-import-confirm-error',
  );
  expect(confirmError).toHaveTextContent('导入存在错误行，整批不可确认；请修正后重新上传');
  expect(confirmError).toHaveTextContent('第 12 行');
  expect(confirmError).toHaveTextContent('错误数：3');
  expect(confirmError).toHaveTextContent('material_spec');
  expect(confirmError).toHaveTextContent('冲突列：E、F');
  expect(within(panel).getByTestId('prewarehouse-outbound-import-preview'))
    .toHaveTextContent(IMPORT_PARSED_ID);
  expect(postCalls).toHaveLength(1);
  expect(postCalls[0].path).toBe(`${IMPORTS_PATH}/${IMPORT_PARSED_ID}/confirm`);
  expect(orderDetailCalls(CREATED_ORDER_ID)).toHaveLength(0);
  await waitFor(() => {
    expect(within(confirmDialog).getByRole('button', { name: '确认导入' })).toBeEnabled();
  });
});

test('F175 英文界面同步显示导入入口、筛选、上传与空态文案', async () => {
  await i18n.changeLanguage('en');
  warehouseState.warehouseId = 1;
  render(routerTree());
  await screen.findByText('No outbound orders in this warehouse.');
  fireEvent.click(screen.getByRole('button', { name: 'Import outbound requirements Excel' }));
  const panel = screen.getByTestId('prewarehouse-outbound-imports');
  await within(panel).findByText('outbound-good.xlsx');
  expect(within(panel).getByRole('heading', { name: 'Outbound spreadsheet import' }))
    .toBeInTheDocument();
  expect(within(panel).getByLabelText('Filter by import status')).toBeInTheDocument();
  expect(within(panel).getByLabelText('Choose outbound .xlsx file')).toBeInTheDocument();
  expect(within(panel).getByRole('button', { name: 'Upload and preview' })).toBeDisabled();
  expect(within(panel).getAllByRole('button', { name: 'Download original' }).length)
    .toBeGreaterThan(0);
  fireEvent.change(within(panel).getByLabelText('Filter by import status'), {
    target: { value: 'CONFIRMED' },
  });
  await within(panel).findByText('outbound-confirmed.xlsx');
  expect(within(panel).getByText('2 rows / 0 errors')).toBeInTheDocument();
});

test('F232 出库以导入需求 Excel 为主入口，手工建单降为异常补录次级入口', async () => {
  await renderPageAndWait();
  const importButton = screen.getByTestId('prewarehouse-outbound-imports-toggle');
  expect(importButton).toHaveTextContent('导入出库需求 Excel');
  expect(importButton.className).toContain('btn-primary');
  expect(screen.getByTestId('prewarehouse-outbound-import-hint'))
    .toHaveTextContent('导入出库需求 Excel');
  const manualWrap = screen.getByTestId('prewarehouse-outbound-manual');
  expect(manualWrap).toHaveTextContent('异常补录');
  const manualButton = screen.getByTestId('prewarehouse-outbound-create-button');
  expect(manualButton.className).not.toContain('btn-primary');
  expect(importButton.compareDocumentPosition(manualButton) & Node.DOCUMENT_POSITION_FOLLOWING)
    .toBeTruthy();
  expect(screen.queryByTestId('prewarehouse-outbound-imports')).toBeNull();

  fireEvent.click(importButton);
  expect(screen.getByTestId('prewarehouse-outbound-imports')).toBeInTheDocument();
});
